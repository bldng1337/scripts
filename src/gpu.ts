#!/usr/bin/env bun
// gpu — provision, use and monitor GPUs on Vast.ai, Google Colab and this machine.
// Built for AI agents: never prompts, prints data on stdout and everything else on
// stderr, and exits with a code that says what went wrong (see `gpu --help`).

import { appendFileSync, existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { parseArgs, type ParseArgsConfig } from "util";
import { Runtime } from "psychoscript";

import { db, type getLoad, type getProgress, savePage, STATE_DIR } from "./gpu/db";
import { asGpuError, EXIT, GpuError, usage } from "./gpu/errors";
import { acquire, findOffers, OFFER_PROVIDERS, providers, quota, requireSession, sessions, stopSession, TIER_NAMES, type Tier } from "./gpu/lifecycle";
import { localRuns, localState, localWatchTarget, queuedRun } from "./gpu/local";
import { capture, gitRoot } from "./gpu/proc";
import { download, sha256File } from "./gpu/transfer";
import type { Offer, Session } from "./gpu/types";
import { watch } from "./gpu/watch";
import { serve } from "./gpu/webui";
import { c } from "./utils";

// ─── Output ────────────────────────────────────────────────────────────────

const log = (msg: string) => console.error(`${c.dim("gpu:")} ${msg}`);
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

/** JSON when asked for, otherwise a short text form. */
function emit(json: boolean | undefined, value: unknown, text: () => string) {
  if (json) print(value);
  else console.log(text());
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}
const usd = (v: unknown) => (typeof v === "number" ? `$${v.toFixed(3)}` : "?");
const hrs = (v: unknown) => (typeof v === "number" ? `${v.toFixed(1)}h` : "?");

/** Readings older than this say nothing about now. */
const LOAD_FRESH_MS = 10 * 60_000;

function loadText(l: ReturnType<typeof getLoad>): string {
  if (!l?.gpus.length || Date.now() - l.ts > LOAD_FRESH_MS) return "-";
  return l.gpus.map((g) => `${g.util_pct ?? "?"}%`).join(" ");
}

function progressText(p: ReturnType<typeof getProgress>): string {
  if (!p) return "-";
  const pct = p.total === null ? null : `${Math.floor((p.done! / p.total) * 100)}%`;
  const eta = p.eta_sec === null ? null : `${p.eta_sec < 5400 ? `${Math.ceil(p.eta_sec / 60)}m` : hrs(p.eta_sec / 3600)} left`;
  return [pct, p.status, eta].filter(Boolean).join(", ") || "-";
}

// ─── Input ─────────────────────────────────────────────────────────────────

type Options = NonNullable<ParseArgsConfig["options"]>;
type Values = Record<string, any>;

function number(v: Values, name: string, o: { min?: number; int?: boolean } = {}): number | undefined {
  if (v[name] === undefined) return undefined;
  const n = Number(v[name]);
  if (v[name].trim() === "" || !Number.isFinite(n) || n < (o.min ?? 0) || (o.int && !Number.isInteger(n))) {
    throw usage(`--${name} must be ${o.int ? "a whole number" : "a number"} >= ${o.min ?? 0}, got "${v[name]}".`);
  }
  return n;
}

function duration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text);
  const ms = m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3600_000 }[(m[2] ?? "s") as "s"] : 0;
  if (ms < 1000) throw usage(`Bad duration "${text}"; use e.g. 30s, 5m, 1h (at least 1s).`);
  return ms;
}

/**
 * Git Bash rewrites /workspace/x into C:/Program Files/Git/workspace/x before we
 * see it. Undo that, and refuse any other Windows path as a remote path.
 */
function remotePath(s: Session, path: string): string {
  if (s.provider === "local" || !/^[A-Za-z]:[\\/]/.test(path)) return path;
  const root = gitRoot()?.replaceAll("\\", "/");
  const p = path.replaceAll("\\", "/");
  if (root && p.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return p.slice(root.length);
  throw usage(`"${path}" is a Windows path, but ${s.id} runs Linux. Quote a leading ~, and in Git Bash set MSYS_NO_PATHCONV=1.`);
}

async function text(file: string | undefined, stdin: boolean, what: string): Promise<string> {
  if (stdin) {
    if (process.stdin.isTTY) throw usage(`--stdin needs ${what} piped in.`);
    return Bun.stdin.text();
  }
  if (!file || !existsSync(file)) throw new GpuError("NOT_FOUND", `No such file: ${file}`);
  return readFileSync(file, "utf8");
}

async function html(file: string | undefined, stdin: boolean): Promise<string> {
  const page = await text(file, stdin, "HTML");
  if (!page.trim()) throw usage("The HTML is empty.");
  return page;
}

// ─── Commands ──────────────────────────────────────────────────────────────

interface Command {
  usage: string;
  about: string;
  /** Extra lines for `gpu <command> --help`. */
  more?: string;
  options?: Options;
  /** Added to usage errors, for a mistake that is easy to make and hard to see. */
  hint?: string;
  /** Accepted number of positional arguments. */
  args: [min: number, max: number];
  run: (args: string[], v: Values, signal: AbortSignal) => Promise<number | void>;
}

const str = { type: "string" } as const;
const flag = { type: "boolean" } as const;

/** Windows allows 32 K characters per command line, and quoting for ssh makes scripts longer. */
const SCRIPT_MAX_BYTES = 16 * 1024;

/** The shell code for `exec`. Files written on Windows may have a BOM and CRLF, which bash chokes on. */
async function shellCode(v: Values): Promise<string> {
  if ((v.cmd === undefined) === (v.script === undefined)) throw usage('exec needs either --cmd "<shell>" or --script <file>.');
  if (v.script === undefined) {
    if (!v.cmd) throw usage("--cmd is empty.");
    return v.cmd;
  }
  const code = (await text(v.script, false, "a script")).replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (!code.trim()) throw usage(`${v.script} is empty.`);
  if (Buffer.byteLength(code) > SCRIPT_MAX_BYTES) {
    throw usage(`${v.script} is over ${SCRIPT_MAX_BYTES / 1024} KB. Send it with \`gpu upload\` and run it with --cmd "bash <path>".`);
  }
  return code;
}

const COMMANDS: Record<string, Command> = {
  offers: {
    usage: "offers [--provider vast|colab] [--vram <gb>] [--tier budget|balanced|fast] [--disk <gb>] [--min-down <mbps>] [--max-dph <usd>] [--estimated-hours <h>] [--limit <n>] [--json]",
    about: "Rank rentable single-GPU offers, cheapest expected cost first",
    more: `Tiers by VRAM: budget 12-16 GB, balanced 24 GB, fast 40-80+ GB. --vram is a minimum.
rank_score is the hourly price raised by the risk of losing the machine; with
--estimated-hours that risk grows (Colab is preemptible) and offers your funds
cannot cover sort last. --limit (default 25) never hides a provider's best three. Pass the next ids to \`gpu acquire --fallback\`.`,
    options: { provider: str, vram: str, tier: str, disk: str, "min-down": str, "max-dph": str, "estimated-hours": str, limit: str },
    args: [0, 0],
    async run(_, v) {
      if (v.tier && !TIER_NAMES.includes(v.tier)) throw usage(`--tier must be one of ${TIER_NAMES.join(", ")}.`);
      if (v.provider !== undefined && !OFFER_PROVIDERS.includes(v.provider)) throw usage(`--provider must be one of ${OFFER_PROVIDERS.join(", ")}.`);
      const { offers, errors } = await findOffers({
        provider: v.provider,
        vram: number(v, "vram"),
        tier: v.tier as Tier | undefined,
        disk: number(v, "disk", { min: 1 }) ?? 40,
        minDown: number(v, "min-down"),
        maxDph: number(v, "max-dph"),
        hours: number(v, "estimated-hours"),
      });
      const keep = new Set(offers.slice(0, number(v, "limit", { min: 1, int: true }) ?? 25));
      // Vast alone can fill any list, so each provider's best few always show.
      for (const p of OFFER_PROVIDERS) for (const o of offers.filter((o) => o.provider === p).slice(0, 3)) keep.add(o);
      const shown = offers.filter((o) => keep.has(o));
      for (const e of errors) log(`${e.provider} skipped: ${e.message}`);
      emit(v.json, { offers: shown, total: offers.length, errors }, () => (shown.length ? offerTable(shown) : "No matching offers."));
    },
  },

  acquire: {
    usage: "acquire <offer-id> --name <label> [--disk <gb>] [--image <img_tag>] [--fallback <id2,id3>] [--wait <sec>] [--json]",
    about: "Rent an offer, wait until it is reachable, record the session",
    more: `--wait (default 600) applies to each offer in turn. An offer that fails or runs out
of time is destroyed before the next --fallback is tried. --disk (default 40) and
--image apply to Vast only. Billing starts here and runs until \`gpu stop\`.`,
    options: { name: str, disk: str, image: str, fallback: str, wait: str },
    args: [1, 1],
    async run([offer], v, signal) {
      if (!v.name) throw usage("acquire needs --name <label>.");
      const fallback = (v.fallback ?? "").split(",").map((id: string) => id.trim()).filter(Boolean);
      const result = await acquire({
        offers: [offer!, ...fallback],
        name: v.name,
        disk: number(v, "disk", { min: 1 }) ?? 40,
        image: v.image,
        waitSec: number(v, "wait", { min: 1 }) ?? 600,
        signal,
        log,
      });
      for (const w of result.warnings) log(w);
      emit(v.json, result, () => result.session.id);
    },
  },

  upload: {
    usage: "upload <session> <local> <remote> [--json]",
    about: "Copy one file to a session, verified by SHA-256",
    more: "A remote path that is a directory or ends in / keeps the file name. Tar directories first.",
    args: [3, 3],
    async run([id, from, to], v) {
      if (!existsSync(from!)) throw new GpuError("NOT_FOUND", `No such file: ${from}`);
      if (!statSync(from!).isFile()) throw usage(`${from} is not a regular file; tar directories first.`);
      const s = await requireSession(id!);
      const sha256 = await sha256File(from!);
      const path = await providers[s.provider].upload(s, from!, remotePath(s, to!), sha256);
      emit(v.json, { session: s.id, path, bytes: statSync(from!).size, sha256 }, () => path);
    },
  },

  download: {
    usage: "download <session> <remote> <local> [--parallel <n>] [--json]",
    about: "Copy one file from a session, resumable and verified by SHA-256",
    more: "Data collects in <local>.part*; after an interruption, repeat the command to resume.",
    options: { parallel: str },
    args: [3, 3],
    async run([id, from, to], v) {
      const parallel = Math.min(number(v, "parallel", { min: 1, int: true }) ?? 1, 16);
      const s = await requireSession(id!);
      const result = await download(providers[s.provider], s, remotePath(s, from!), to!, parallel);
      emit(v.json, { session: s.id, ...result }, () => result.path);
    },
  },

  exec: {
    usage: 'exec <session> --cmd "<shell>" | --script <file> [--detach] [--json]',
    about: "Run a shell command, or a local shell script, on a session and exit with its exit code",
    more: `--script sends a shell script from this machine (16 KB at most) and runs it without
leaving a copy. No local shell sees its text, so prefer it whenever the command has
quotes in it: Windows PowerShell breaks those apart, even inside '...'.
stdin is empty. Streams output live, or with --json returns {exit_code, stdout, stderr}
at the end. --detach returns {job_id, log, exit_file} at once; exit_file appears when
the job ends and holds its exit code. On Vast, 255 means that ssh itself failed.`,
    options: { cmd: str, script: str, detach: flag },
    hint: "If the command was one quoted string, your shell split it at its inner quotes. Put it in a file and use --script <file>.",
    args: [1, 1],
    async run([id], v, signal) {
      const cmd = await shellCode(v);
      const s = await requireSession(id!);
      const p = providers[s.provider];
      if (v.detach) {
        const job = { session: s.id, ...(await p.execDetached(s, cmd)) };
        return emit(v.json, job, () => `job ${job.job_id}\nlog ${job.log}\nexit_file ${job.exit_file ?? "-"}`);
      }
      if (v.json) {
        const r = await capture((io) => p.exec(s, cmd, io), { signal });
        print({ session: s.id, exit_code: r.exitCode, stdout: r.stdout, stderr: r.stderr });
        return r.exitCode;
      }
      return p.exec(s, cmd, {
        signal,
        onStdout: (chunk) => void process.stdout.write(chunk),
        onStderr: (chunk) => void process.stderr.write(chunk),
      });
    },
  },

  sessions: {
    usage: "sessions [--json]",
    about: "List live sessions, checked against the providers",
    more: "tracked=false: a runtime of yours that was created outside this CLI. It is usable by id.",
    args: [0, 0],
    async run(_, v) {
      const r = await sessions();
      for (const e of r.errors) log(`${e.provider}: ${e.message}`);
      emit(v.json, r, () =>
        table([
          ["ID", "LABEL", "STATUS", "GPU", "$/H", "COST", "LOAD", "PROGRESS"],
          ...r.sessions.map((s) => [s.id, s.label ?? "-", s.id === "local" ? localState() : s.status, String(s.meta.gpu ?? "-"), s.provider === "local" ? "$0" : usd(s.meta.dph_total), usd(s.cost_usd), loadText(s.load), progressText(s.progress)]),
        ]),
      );
    },
  },

  stop: {
    usage: "stop <session> [--json]",
    about: "Destroy a remote runtime and everything on it",
    args: [1, 1],
    async run([id], v) {
      await stopSession(id!);
      emit(v.json, { session: id, stopped: true }, () => `stopped ${id}`);
    },
  },

  quota: {
    usage: "quota [--json]",
    about: "Show funds, current burn and runway per provider, and local GPU load",
    more: "While a local job runs, its GPU readings are skipped on Windows: polling\nnvidia-smi next to a WDDM job can crash it.",
    args: [0, 0],
    async run(_, v) {
      const q: any = await quota();
      emit(v.json, q, () => {
        const rows = [
          ["vast", q.vast.error?.message ?? `${usd(q.vast.credit_usd)} credit, burning ${usd(q.vast.burn_usd_per_hour)}/h${q.vast.runway_hours === null ? "" : `, runway ${hrs(q.vast.runway_hours)}`}`],
          ["colab", q.colab.compute_units === null ? "balance unknown" : `${q.colab.compute_units} compute units, burning ${q.colab.burn_units_per_hour}/h${q.colab.runway_hours === null ? "" : `, runway ${hrs(q.colab.runway_hours)}`}`],
          ...(q.colab.error ? [["", q.colab.error.message]] : [["", `plan ${q.colab.tier}, ${q.colab.runtimes} active`]]),
          ...(q.local.gpus ?? []).map((g: any) => ["local", `${g.name}: ${g.vram_used_mb}/${g.vram_total_mb} MB, ${g.util_pct}% busy, ${g.temp_c}°C`]),
          ...(q.local.gpus_skipped ? [["local", `GPU readings skipped: ${q.local.gpus_skipped}`]] : []),
        ];
        return table(rows);
      });
    },
  },

  "local run": {
    usage: 'local run --label "<name>" [--ui <page.html>] -- <cmd...>',
    about: "Run a command on the local GPU once everyone ahead in the queue is done",
    more: `stdio, Ctrl+C / SIGTERM and the exit code pass straight through. The command is run directly, not by a shell.
Each run is a session of its own. Its id, such as local:12, is printed on stderr at the start
and listed by \`gpu sessions\`. Use it with \`gpu watch\` and \`gpu ui set\`. --ui stores a page for
the run from the start, like \`gpu ui set\`. The web UI keeps ended runs that have a page.`,
    options: { label: str, ui: str },
    args: [1, Infinity],
    async run(argv, v) {
      const page = v.ui === undefined ? undefined : await html(v.ui, false);
      return queuedRun(v.label ?? argv.join(" ").slice(0, 80), argv, page);
    },
  },

  watch: {
    usage: 'watch <session> [--interval 60s] [--probe "<cmd>"] [--script <file> | --code "<js>"] [--gpu | --no-gpu] [--repeat]',
    about: "Block until a script calls alert(), then print the alert as JSON",
    more: `Each tick runs the script in a sandbox (15 s limit) with these globals:
  state               JSON printed by --probe, or null without one
  gpus                read before every tick, [] without nvidia-smi: [{ index, name,
                      util_pct, vram_used_mb, vram_total_mb, temp_c, power_w }]
                      Off by default for \`local\` on Windows: polling nvidia-smi there can
                      crash a running WDDM job. --gpu reads it anyway, --no-gpu never does.
  ctx                 { now, elapsedSec, session, quota, lastAlerts, memory }
                      (newest alert first)
  await exec(cmd)     { exitCode, stdout, stderr } from the session
  progress(done, total, status?)
                      progress bar with ETA in the web UI and \`gpu sessions\`
  status(text)        just the status line, e.g. "downloading dataset"
  remember(json)      keep a value for the next ticks, also after --repeat. It is in
                      ctx.memory, which is {} at first. Each call replaces it
  publish(json)       store a snapshot for a page made with \`gpu ui set\`
  download(remote, local)
                      keep a local copy up to date. Runs in the background, skips
                      unchanged files, writes only below the current folder
  await media(remote) store an image, audio or video file (10 MB at most) and get
                      its URL to publish() for a page, or null if it is not there yet
  alert(msg, data?)   end the watch: waits for the downloads, prints
                      { session, message, data, ts, downloads? } and exits 0
console.log goes to stderr. --repeat resumes the session's last watch; other flags
override what was saved. Three failed ticks in a row (probe not exiting 0 with JSON,
script error) end the watch with exit code 9. ctx.session.progress is what earlier
ticks reported; its changed_at is when done last moved, which reveals a stall:
  if (ctx.now - ctx.session.progress?.changed_at > 10 * 60e3) alert("stalled")
ctx.session.cost_usd is the rent so far (null if unknown), for budgets:
  if (ctx.session.cost_usd > 5) alert("over budget")
For a local run pass its id, such as local:12. Plain \`local\` means the only live run, and
with --repeat the last local watch.
On Colab the watch also stays connected to the runtime. Without that, Colab deletes
it after about 22 minutes, even while a detached job runs.
Example:
  gpu watch vast:1 --probe "tail -n1 log.jsonl" --code 'progress(state.step, 1000, "loss " + state.loss); if (state.step >= 1000) alert("done", state)'`,
    options: { interval: str, probe: str, script: str, code: str, gpu: flag, "no-gpu": flag, repeat: flag },
    args: [1, 1],
    async run([id], v, signal) {
      if (v.script && v.code) throw usage("Use --script or --code, not both.");
      if (v.gpu && v["no-gpu"]) throw usage("Use --gpu or --no-gpu, not both.");
      const s = id === "local" ? localWatchTarget(!!v.repeat) : await requireSession(id!);
      if (s.id !== id) log(`watching ${s.id} (${s.label})`);
      const alert = await watch(
        s,
        {
          intervalMs: v.interval && duration(v.interval),
          probe: v.probe,
          script: v.script ? await text(v.script, false, "a script") : v.code,
          gpu: !!v.gpu,
          noGpu: !!v["no-gpu"],
          repeat: !!v.repeat,
        },
        signal,
        log,
      );
      console.log(JSON.stringify(alert));
    },
  },

  "ui set": {
    usage: "ui set <session> <file.html | --stdin>",
    about: "Store the HTML page the web UI shows for a session",
    more: `Optional: progress, status, GPU load, cost and alerts are already shown above the page, so make one
only for more than that, such as charts. Libraries load from a CDN, for example
https://cdn.jsdelivr.net/npm/uplot@1.6.32/dist/uPlot.iife.min.js (and uPlot.min.css).
The page runs in a sandboxed iframe and receives, on load and after each publish():
  addEventListener("message", (e) => { if (e.data.type === "snapshot") draw(e.data.latest, e.data.history) })
latest and the history items (oldest first, up to 500) are { ts, payload }; latest is null at first.
URLs from media() work as they are: <img src="/media/...">.
Local pages belong to one run: use its id, such as local:12, or \`gpu local run --ui\`.`,
    options: { stdin: flag },
    args: [1, 2],
    async run([id, file], v) {
      if (!!file === !!v.stdin) throw usage("Pass either <file.html> or --stdin.");
      if (id === "local") {
        const live = localRuns().map((r) => `${r.id} (${r.label})`).join(", ") || "none";
        throw usage(`A local page belongs to one run. Pass it to \`gpu local run --ui <page.html>\`, or use the id of a run instead of "local". Live now: ${live}.`);
      }
      const s = await requireSession(id!);
      const page = await html(file, !!v.stdin);
      savePage(s.id, page);
      emit(v.json, { session: s.id, bytes: Buffer.byteLength(page) }, () => `saved for ${s.id}`);
    },
  },

  webui: {
    usage: "webui [--port 7842]",
    about: "Serve the dashboard on 127.0.0.1 until interrupted",
    options: { port: str },
    args: [0, 0],
    async run(_, v, signal) {
      const port = number(v, "port", { int: true }) ?? 7842;
      let server: ReturnType<typeof serve>;
      try {
        server = serve(port);
      } catch (e: any) {
        if (e.code !== "EADDRINUSE") throw e;
        // Often a webui left running in a forgotten terminal, so say where to look.
        const url = `http://127.0.0.1:${port}/`;
        throw new GpuError("UNAVAILABLE", `Port ${port} is in use. If that is a webui you already started, open ${url}\nOtherwise pick another port with --port.`, { url });
      }
      emit(v.json, { url: server.url.href }, () => server.url.href);
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      await server.stop(true);
      return EXIT.OK;
    },
  },

  feedback: {
    usage: 'feedback --kind <bug|workaround|missing> [--session <id>] [--cmd "<cmd>"] --msg "<text>"',
    about: "Record a problem with this tool, or how you got around one",
    options: { kind: str, session: str, cmd: str, msg: str },
    args: [0, 0],
    async run(_, v) {
      if (!["bug", "workaround", "missing"].includes(v.kind)) throw usage("--kind must be bug, workaround or missing.");
      if (!v.msg) throw usage('feedback needs --msg "<text>".');
      const row = { ts: Date.now(), kind: v.kind, session_id: v.session ?? null, cmd: v.cmd ?? null, message: v.msg };
      const { lastInsertRowid } = db()
        .query("INSERT INTO feedback (ts, kind, session_id, cmd, message) VALUES ($ts, $kind, $session_id, $cmd, $message)")
        .run(row);
      appendFileSync(join(STATE_DIR, "feedback.jsonl"), `${JSON.stringify(row)}\n`);
      emit(v.json, { id: Number(lastInsertRowid), ...row }, () => "recorded");
    },
  },
};

function offerTable(offers: Offer[]): string {
  return table([
    ["ID", "GPU", "VRAM", "$/H", "FUNDS LAST", "RELIABLE", "DOWN", "WHERE"],
    ...offers.map((o) => [
      o.id,
      o.gpu,
      `${o.vram_gb}GB`,
      `${o.burn.estimated ? "~" : ""}${usd(o.dph_total)}`,
      hrs(o.est_hours),
      o.preemptible ? "preemptible" : o.reliability ? `${(o.reliability * 100).toFixed(1)}%` : "?",
      o.inet_down_mbps ? `${o.inet_down_mbps}Mbps` : "?",
      o.location ?? "-",
    ]),
  ]);
}

// ─── Entry point ───────────────────────────────────────────────────────────

const HELP = `${c.bold("gpu")} — provision, use and monitor GPUs on Vast.ai, Google Colab and this machine

${Object.values(COMMANDS).map((cmd) => `  gpu ${cmd.usage}\n      ${c.dim(cmd.about)}`).join("\n")}

${c.bold("Ids")}         offers: vast:<offer_id>, colab:<spec_id>   sessions: vast:<id>, colab:<id>, local, local:<run>
${c.bold("Output")}      data on stdout, progress on stderr. With --json, errors are {"error":{code,message,…}} on stderr.
${c.bold("Exit codes")}  ${Object.entries(EXIT).map(([name, code]) => `${code} ${name.toLowerCase()}`).join(", ")}, 130 interrupted
            exec and local run exit with the command's own code.
${c.bold("Login")}       Vast: VAST_API_KEY, or the vastai CLI's saved key.
            Colab: COLAB_ACCESS_TOKEN, or gcloud application-default credentials with the colaboratory scope.
${c.bold("State")}       ${STATE_DIR}

Run \`gpu <command> --help\` for details. Hit a snag? Log it with \`gpu feedback\`.`;

async function main(argv: string[]): Promise<number> {
  const head = argv[0];
  if (!head || head === "--help" || head === "-h" || head === "help") {
    console.log(HELP);
    return head ? EXIT.OK : EXIT.USAGE;
  }
  const nested = `${head} ${argv[1]}`;
  const name = nested in COMMANDS ? nested : head;
  const cmd = Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined;
  if (!cmd) throw usage(`Unknown command "${name}". Run \`gpu --help\`.`);
  const rest = argv.slice(name.split(" ").length);

  const hint = cmd.hint ? `\n${cmd.hint}` : "";
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: rest, options: { ...cmd.options, json: flag, help: { type: "boolean", short: "h" } }, allowPositionals: true });
  } catch (e) {
    throw usage(`${(e as Error).message}\nUsage: gpu ${cmd.usage}${hint}`);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(`gpu ${cmd.usage}\n\n${cmd.about}.${cmd.more ? `\n\n${cmd.more}` : ""}`);
    return EXIT.OK;
  }
  if (positionals.length < cmd.args[0] || positionals.length > cmd.args[1]) throw usage(`Usage: gpu ${cmd.usage}${positionals.length > cmd.args[1] ? hint : ""}`);

  // `local run` forwards signals to its child instead.
  const interrupt = new AbortController();
  if (name !== "local run") {
    const onSignal = () => (interrupt.signal.aborted ? process.exit(130) : interrupt.abort());
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
  await Runtime.warmup();
  try {
    return (await cmd.run(positionals, values, interrupt.signal)) ?? EXIT.OK;
  } catch (e) {
    if (interrupt.signal.aborted) {
      report(e instanceof GpuError ? e : new GpuError("FAILED", "Interrupted."), argv);
      return 130;
    }
    throw e;
  }
}

function report(error: GpuError, argv: string[]) {
  const own = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if (own.includes("--json")) console.error(JSON.stringify({ error }));
  else console.error(`${c.red("✖")} ${error.message}`);
}

const args = Bun.argv.slice(2);
const code = await main(args).catch((e) => {
  const error = asGpuError(e);
  report(error, args);
  return EXIT[error.code];
});
// Let piped output drain before leaving; stray handles must not keep us alive.
await Promise.all([process.stdout, process.stderr].map((s) => new Promise((done) => s.write("", done))));
process.exit(code);
