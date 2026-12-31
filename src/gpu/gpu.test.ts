import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { colabTier, createDelay, runnerScript } from "./colab";

const home = mkdtempSync(join(tmpdir(), "gpu-cli-test-"));

// ─── Fake Vast.ai and Colab APIs ───────────────────────────────────────────

/** When Colab was asked for a T4, which it answers with 429. */
const t4Requests: number[] = [];
const calls: { method: string; path: string; body: any }[] = [];
const live = new Set<number>();
let creates = 0;

const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    const body: any = req.method === "GET" ? null : await req.json().catch(() => null);
    calls.push({ method: req.method, path: path + url.search, body });

    if (path === "/vast/users/current/") return Response.json({ credit: 10, balance: 0 });
    if (path === "/vast/bundles/") {
      const offer = { gpu_name: "RTX 3090", gpu_ram: 24576, reliability2: 0.99, disk_space: 100, inet_down: 500, geolocation: "X", duration: 1e6 };
      return Response.json({ offers: [{ ...offer, id: 1, dph_total: 0.5 }, { ...offer, id: 2, dph_total: 4 }] });
    }
    if (path === "/vast/instances/") return Response.json({ instances: [] });
    if (path.startsWith("/vast/asks/")) {
      live.add(77);
      return Response.json({ success: true, new_contract: 77 });
    }
    if (path === "/vast/instances/77/") {
      if (req.method === "DELETE") live.delete(77);
      return Response.json(req.method === "DELETE" ? { success: true } : { instances: { id: 77, actual_status: "exited" } });
    }
    if (path.endsWith("/ssh/")) return Response.json({ success: true });

    if (path === "/colab/subscription") return Response.json({ tier: "SUBSCRIPTION_TIER_PRO" });
    if (path === "/colab/runtimespecs") {
      const key = { variant: "VARIANT_GPU", accelerator: "L4", shape: "SHAPE_HIGHMEM" };
      return Response.json({ runtimeSpecs: [{ key, eligible: true }, { key: { ...key, accelerator: "H100" }, eligible: false }] });
    }
    if (path === "/colab/runtimes" && req.method === "POST") {
      if (body.runtimeSpec.accelerator === "T4") {
        t4Requests.push(Date.now());
        return Response.json({ error: { status: "RESOURCE_EXHAUSTED", message: "full" } }, { status: 429 });
      }
      const error = ++creates === 1 ? { code: 4, message: "deadline" } : { code: 9, message: "full", details: [{ reason: "NO_CAPACITY" }] };
      return Response.json({ name: "operations/1", done: true, error });
    }
    return Response.json({});
  },
});

const env = {
  ...process.env,
  GPU_CLI_HOME: home,
  // Tests never touch the real nvidia-smi: polling it beside a live local job
  // can crash the job on Windows WDDM.
  GPU_CLI_NO_SMI: "1",
  VAST_API_URL: `${api.url}vast`,
  VAST_API_KEY: "k",
  COLAB_API_URL: `${api.url}colab`,
  COLAB_ACCESS_TOKEN: "t",
  COLAB_CLI_BIN: "",
  GPU_SSH_KEY: join(home, "key"),
};

const gpu = (...args: string[]) => gpuIn(process.cwd(), ...args);
async function gpuIn(cwd: string, ...args: string[]) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "gpu.ts"), ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, json: () => JSON.parse(out) };
}

beforeAll(() => writeFileSync(join(home, "key.pub"), "ssh-ed25519 AAAA test"));
afterAll(() => {
  api.stop(true);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {} // Windows may still hold the database for a moment
});

// ─── Tests ─────────────────────────────────────────────────────────────────

test("offers merges and ranks providers, with runway from `credit`", async () => {
  const { json, code } = await gpu("offers", "--tier", "balanced", "--estimated-hours", "10", "--json");
  expect(code).toBe(0);
  const { offers, errors } = json();
  expect(errors).toEqual([]);
  // vast:2 costs $4/h, so $10 cannot cover 10 hours and it sorts last.
  expect(offers.map((o: any) => o.id).sort()).toEqual(["colab:gpu-l4-highmem", "vast:1", "vast:2"]);
  expect(offers.at(-1).id).toBe("vast:2");
  expect(offers.find((o: any) => o.id === "vast:1").est_hours).toBe(20);
  expect(offers.find((o: any) => o.provider === "colab")).toMatchObject({ preemptible: true, burn: { unit: "compute_units", estimated: true } });
  const query = calls.find((c) => c.path === "/vast/bundles/")!.body;
  expect(query).toMatchObject({ verified: { eq: true }, rentable: { eq: true }, direct_port_count: { gte: 1 } });
});

test("offers --provider asks only that provider", async () => {
  const from = calls.length;
  const { json, code } = await gpu("offers", "--provider", "colab", "--json");
  expect(code).toBe(0);
  expect(json().offers.map((o: any) => o.id)).toEqual(["colab:gpu-l4-highmem"]);
  expect(calls.slice(from).some((c) => c.path.startsWith("/vast/"))).toBe(false);
  expect((await gpu("offers", "--provider", "aws")).code).toBe(2);
});

test("preemptible offers rank worse the longer the job is", async () => {
  const { rankScore } = await import("./lifecycle");
  const colab = { dph_total: 0.3, preemptible: true, reliability: null, max_hours: 12 };
  const vast = { dph_total: 0.4, preemptible: false, reliability: 0.99, max_hours: null };
  expect(rankScore(colab, 1)!).toBeLessThan(rankScore(vast, 1)!);
  expect(rankScore(colab, 10)!).toBeGreaterThan(rankScore(vast, 10)!);
});

test("acquire falls back, destroys what failed, and repeats Colab's request unchanged", async () => {
  const r = await gpu("acquire", "vast:5", "--name", "x", "--fallback", "colab:gpu-l4-highmem", "--wait", "20", "--json");
  expect(r.code).toBe(5);
  const { error } = JSON.parse(r.err.trim().split("\n").at(-1)!);
  expect(error.attempts.map((a: any) => a.offer)).toEqual(["vast:5", "colab:gpu-l4-highmem"]);
  expect(error.attempts[1].message).toContain("NO_CAPACITY");
  expect(live.size).toBe(0);
  const posts = calls.filter((c) => c.method === "POST" && c.path.startsWith("/colab/runtimes?"));
  expect(posts.length).toBe(2);
  expect(posts[1]).toEqual(posts[0]!);
}, 30_000);

test("a full Colab is asked again slowly, with a ceiling", async () => {
  const delays = Array.from({ length: 12 }, (_, i) => createDelay(i + 1));
  expect(delays[0]).toBeLessThanOrEqual(6250);
  delays.forEach((d, i) => expect(d).toBeGreaterThanOrEqual(Math.min(5000 * 2 ** i * 0.75, 120_000)));
  expect(Math.max(...delays)).toBe(120_000);

  const r = await gpu("acquire", "colab:gpu-t4-standard", "--name", "x", "--wait", "9", "--json");
  expect(r.code).toBe(5);
  // One request per try: no quick repeats underneath. A third would come after the wait time.
  expect(t4Requests.length).toBe(2);
  expect(t4Requests[1]! - t4Requests[0]!).toBeGreaterThanOrEqual(3700);
}, 30_000);

test("the Colab login is renewed before it expires, after a 401 and after a failure", async () => {
  let [issued, valid, lifetime, down] = [0, "", 3600, false];
  const google = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname === "/token") {
        if (down) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: (valid = `t${++issued}`), expires_in: lifetime });
      }
      if (req.headers.get("authorization") !== `Bearer ${valid}`) return Response.json({ error: { status: "UNAUTHENTICATED", message: "expired" } }, { status: 401 });
      return Response.json({ tier: "SUBSCRIPTION_TIER_PRO" });
    },
  });
  const credentials = join(home, "adc.json");
  writeFileSync(credentials, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" }));
  const changed = { COLAB_API_URL: google.url.href, COLAB_TOKEN_URL: `${google.url}token`, GOOGLE_APPLICATION_CREDENTIALS: credentials, COLAB_ACCESS_TOKEN: undefined };
  const before = Object.fromEntries(Object.keys(changed).map((k) => [k, process.env[k]]));
  const setEnv = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  };
  setEnv(changed);
  try {
    // One token serves parallel and later calls.
    expect(await Promise.all([colabTier(), colabTier()])).toEqual(["pro", "pro"]);
    await colabTier();
    expect(issued).toBe(1);
    // Ended early by Google: parallel calls that all get a 401 renew it once.
    [valid, lifetime] = ["", 200];
    expect(await Promise.all([colabTier(), colabTier()])).toEqual(["pro", "pro"]);
    expect(issued).toBe(2);
    // That one lasts under five minutes, so it is replaced without waiting for a 401.
    down = true;
    await expect(colabTier()).rejects.toThrow("invalid_grant");
    [down, lifetime] = [false, 3600];
    expect(await colabTier()).toBe("pro");
    expect(issued).toBe(3);
  } finally {
    setEnv(before);
    google.stop(true);
  }
});

test("the Colab runner outlasts long jobs, ends when unused, and starts again", async () => {
  const dir = join(home, "runner").replaceAll("\\", "/");
  mkdirSync(dir);
  const has = (name: string) => existsSync(join(dir, name));
  const add = (id: string, script: string) => writeFileSync(join(dir, `${id}.sh`), `${script}\n#gpu-cli:end\n`);
  // Git Bash has neither tool; the runner only needs them to exist here.
  const stubs = 'flock() { :; }; setsid() { "$@"; }\n';
  const start = () => Bun.spawn([Bun.which("bash")!, "-c", stubs + runnerScript(dir, 2)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });

  add("job-long", "sleep 6; echo done; exit 3");
  let runner = start();
  await Bun.sleep(5000);
  expect(runner.exitCode).toBeNull();
  expect(has("beat")).toBe(true);
  expect(has("job-long.exit")).toBe(false);
  expect(await runner.exited).toBe(0);
  expect(readFileSync(join(dir, "job-long.exit"), "utf8").trim()).toBe("3");
  expect(readFileSync(join(dir, "job-long.out"), "utf8").trim()).toBe("done");
  expect(has("beat")).toBe(false);

  // One uploaded while no runner was there is picked up by the next.
  add("job-late", "echo late");
  runner = start();
  await runner.exited;
  expect(readFileSync(join(dir, "job-late.out"), "utf8").trim()).toBe("late");
}, 60_000);

test("errors map to exit codes and JSON on stderr", async () => {
  const [bad, missing] = await Promise.all([gpu("offers", "--tier", "huge", "--json"), gpu("exec", "vast:abc", "--cmd", "ls")]);
  expect(bad.code).toBe(2);
  expect(JSON.parse(bad.err).error.code).toBe("USAGE");
  expect(missing.code).toBe(2);
});

test("exec local passes output and the exit code through", async () => {
  const r = await gpu("exec", "local", "--cmd", "echo out; echo err >&2; exit 7");
  expect([r.code, r.out.trim(), r.err.trim()]).toEqual([7, "out", "err"]);
});

test("exec local does not alter escapes in the command", async () => {
  const r = await gpu("exec", "local", "--cmd", String.raw`printf '%s|' 'a\\b' 'c\d' "q\"r" \\ '*'`);
  expect(r.out).toBe(String.raw`a\\b|c\d|q"r|\|*|`);
});

test("exec --script runs a local file as it is, whatever Windows did to it", async () => {
  const file = join(home, "job.sh");
  writeFileSync(file, "\uFEFF" + String.raw`printf '%s|' --lr "a 'b' \"c\"" 'x\\y'
cat <<'END'
{"k": "$HOME"}
END
exit 7
`.replaceAll("\n", "\r\n"));
  const r = await gpu("exec", "local", "--script", file);
  expect([r.code, r.out]).toEqual([7, String.raw`--lr|a 'b' "c"|x\\y|{"k": "$HOME"}` + "\n"]);

  const job = (await gpu("exec", "local", "--script", file, "--detach", "--json")).json();
  for (let i = 0; i < 100 && !existsSync(job.exit_file); i++) await Bun.sleep(50);
  await Bun.sleep(100);
  expect([readFileSync(job.exit_file, "utf8").trim(), readFileSync(job.log, "utf8")]).toEqual(["7", r.out]);

  writeFileSync(join(home, "big.sh"), "#".repeat(17 * 1024));
  const [both, none, big, split] = await Promise.all([
    gpu("exec", "local", "--cmd", "ls", "--script", file),
    gpu("exec", "local"),
    gpu("exec", "local", "--script", join(home, "big.sh")),
    gpu("exec", "local", "--cmd", "python t.py --name a", "b --lr 1"), // what Windows PowerShell makes of "a b"
  ]);
  expect([both.code, none.code, big.code, split.code]).toEqual([2, 2, 2, 2]);
  expect(big.err).toContain("gpu upload");
  expect(split.err).toContain("--script");
}, 20_000);

test("local run is first come, first served and evicts crashed holders", async () => {
  const { Database } = await import("bun:sqlite");
  await gpu("sessions");
  const d = new Database(join(home, "state.db"));
  d.run("INSERT INTO local_queue (pid, label, created_at) VALUES (999999, 'crashed', 1)");
  const file = join(home, "order.txt").replaceAll("\\", "/");
  const job = (n: number) =>
    gpu("local", "run", "--label", `j${n}`, "--", process.execPath, "-e", `const f=require("fs");f.appendFileSync("${file}","<${n}");await Bun.sleep(300);f.appendFileSync("${file}","${n}>");process.exit(${n})`);
  const results = await Promise.all([job(3), job(4), job(5)]);
  expect(results.map((r) => r.code)).toEqual([3, 4, 5]);
  // Never two at once: every start is directly followed by its own end.
  expect(readFileSync(file, "utf8")).toMatch(/^(<(\d)\2>){3}$/);
  expect(d.query("SELECT * FROM local_queue").all()).toEqual([]);
  d.close();
}, 20_000);

/** Runs `f` with a function that asks a real `gpu webui` for its overview. */
async function withWebui(f: (overview: () => Promise<any>) => Promise<void>) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "gpu.ts"), "webui", "--port", "0", "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  try {
    let out = "";
    for await (const chunk of p.stdout) {
      out += Buffer.from(chunk).toString();
      if (out.includes("}")) break;
    }
    const { url } = JSON.parse(out);
    await f(async () => (await fetch(`${url}api/overview`)).json());
  } finally {
    p.kill();
    await p.exited;
  }
}

test("each local run is a session with its own page, and only those with a page are kept", async () => {
  const { Database } = await import("bun:sqlite");
  const page = join(home, "page.html");
  writeFileSync(page, "<p>one</p>");
  const go = join(home, "go");
  const waitFor = async <T>(f: () => Promise<T | undefined | false>): Promise<T> => {
    for (let i = 0; i < 100; i++) {
      const v = await f();
      if (v) return v;
      await Bun.sleep(100);
    }
    throw new Error("timed out");
  };
  const wait = `while (!require("fs").existsSync(${JSON.stringify(go)})) await Bun.sleep(50); process.exit(3)`;

  await withWebui(async (overview) => {
    const find = (list: any[], label: string) => list.find((s) => s.label === label);
    const first = gpu("local", "run", "--label", "with-page", "--ui", page, "--", process.execPath, "-e", wait);
    const one = await waitFor(async () => find((await overview()).active, "with-page")?.status === "running" && find((await overview()).active, "with-page"));
    expect(one.id).toMatch(/^local:\d+$/);
    expect(one.page_at).toBeGreaterThan(0);

    // Plain `local` is the only live run for a watch, but never a place for a page.
    const watched = await gpu("watch", "local", "--interval", "1s", "--code", `progress(1, 2); alert("seen")`);
    expect(watched.json()).toMatchObject({ session: one.id, message: "seen" });
    const refused = await gpu("ui", "set", "local", page);
    expect([refused.code, refused.err.includes(one.id)]).toEqual([2, true]);

    const second = gpu("local", "run", "--label", "no-page", "--", process.execPath, "-e", "");
    const two = await waitFor(async () => find((await overview()).active, "no-page"));
    expect(two).toMatchObject({ status: "queued", page_at: null, progress: null });
    expect((await overview()).local).toMatchObject({ running: "with-page", waiting: 1 });
    const unclear = await gpu("watch", "local", "--code", `alert("x")`);
    expect([unclear.code, unclear.err.includes(two.id)]).toEqual([2, true]);
    expect((await gpu("stop", one.id)).code).toBe(2);

    writeFileSync(go, "");
    expect((await first).code).toBe(3);
    expect((await second).code).toBe(0);
    const after = await overview();
    expect(after.local).toMatchObject({ running: null, waiting: 0 });
    expect(after.active.filter((s: any) => s.id.startsWith("local:"))).toEqual([]);
    expect(find(after.past, "with-page")).toMatchObject({ outcome: "failed", cost_usd: 0, at_most: false, alerts: [{ message: "seen" }] });
    expect(find(after.past, "no-page")).toBeUndefined();
    // The last local watch stays the one that --repeat means, also when its run is over.
    expect((await gpu("watch", "local", "--repeat")).json().session).toBe(one.id);

    // Its wrapper was killed, or it was started by a gpu-cli that kept no sessions.
    const d = new Database(join(home, "state.db"));
    d.run("INSERT INTO sessions VALUES ('local:9001', 'local', 'killed', 'running', '{}', '{}', ?, NULL)", [Date.now() - 1000]);
    d.run("INSERT INTO artifacts VALUES ('local:9001', 'x', 1)");
    d.run("INSERT INTO local_queue (id, pid, label, created_at) VALUES (9002, ?, 'older-cli', 1)", [process.pid]);
    const mixed = await overview();
    expect(find(mixed.past, "killed")).toMatchObject({ outcome: "gone", at_most: true });
    expect(mixed.active.map((s: any) => [s.id, s.label])).toEqual([["local", "older-cli"]]);
    d.run("DELETE FROM local_queue WHERE id = 9002");
    d.close();
  });
}, 40_000);

test("the web UI shows feedback, and what past sessions ran and cost", async () => {
  const { ended } = await import("./webui");
  const s: any = { id: "vast:1", provider: "vast", status: "stopped", meta: { dph_total: 0.5 }, created_at: 0, stopped_at: 2 * 3600_000 };
  expect(ended(s)).toEqual({ outcome: "stopped", runtime_sec: 7200, cost_usd: 1, at_most: false });
  expect(ended({ ...s, status: "gone" })).toEqual({ outcome: "gone", runtime_sec: 7200, cost_usd: 1, at_most: true });
  expect(ended({ ...s, status: "failed" }).outcome).toBe("never_started");
  expect(ended({ ...s, meta: { dph_total: 0.5, start_unknown: true } })).toMatchObject({ runtime_sec: null, cost_usd: null });

  await gpu("feedback", "--kind", "missing", "--session", "vast:1", "--cmd", "gpu x", "--msg", "<b>please</b>");
  await withWebui(async (overview) => {
    expect((await overview()).feedback[0]).toMatchObject({ kind: "missing", session_id: "vast:1", cmd: "gpu x", message: "<b>please</b>" });
  });
}, 20_000);

test("watch returns the first alert and --repeat resumes with history", async () => {
  const code = `publish({ n: state.n }); alert(ctx.lastAlerts.length ? "again" : "first", { n: state.n }); publish("late")`;
  const first = await gpu("watch", "local", "--interval", "1s", "--probe", `echo '{"n":3}'`, "--code", code);
  expect(first.code).toBe(0);
  expect(first.json()).toMatchObject({ session: "local", message: "first", data: { n: 3 } });
  const second = await gpu("watch", "local", "--repeat");
  expect(second.json().message).toBe("again");
  const { Database } = await import("bun:sqlite");
  const d = new Database(join(home, "state.db"), { readonly: true });
  expect(d.query("SELECT payload_json FROM snapshots").values()).toEqual([['{"n":3}'], ['{"n":3}']]);
  d.close();
}, 20_000);

test("watch progress shows up in sessions with an ETA, and a new watch clears it", async () => {
  const progress = async () => (await gpu("sessions", "--json")).json().sessions.find((s: any) => s.id === "local").progress;
  // Two ticks: the second sees the first one's progress, then alert() freezes it.
  const code = `const last = ctx.session.progress;
    progress(last ? "20" : 10, 100, last ? undefined : "warming up");
    if (last) { alert("moved", last); progress(99, 100); }`;
  const r = await gpu("watch", "local", "--interval", "1s", "--code", code);
  expect(r.json()).toMatchObject({ message: "moved", data: { done: 10, total: 100, eta_sec: null } });
  const p = await progress();
  expect(p).toMatchObject({ done: 20, total: 100, status: "warming up" });
  expect(p.eta_sec).toBeGreaterThan(0);

  await gpu("watch", "local", "--code", `status("no bar"); alert("x")`);
  expect(await progress()).toMatchObject({ done: null, total: null, status: "no bar", eta_sec: null });

  // A job that never gets to its first step must look stalled, not fresh.
  const stuck = await gpu("watch", "local", "--interval", "1s", "--code", `const p = ctx.session.progress; status("starting"); if (p && ctx.now - p.changed_at > 900) alert("stalled")`);
  expect(stuck.json().message).toBe("stalled");

  const bad = await gpu("watch", "local", "--interval", "1s", "--code", "progress(null, 10)");
  expect(bad.code).toBe(9);
  expect(bad.err).toContain("needs numbers, got [null,10]");
}, 20_000);

test("watch scripts remember values between ticks and across --repeat, but not into a new watch", async () => {
  const code = `const n = (ctx.memory.n ?? 0) + 1; remember({ n }); if (n % 2 === 0) { alert("n", n); remember({ n: 99 }); }`;
  expect((await gpu("watch", "local", "--interval", "1s", "--code", code)).json().data).toBe(2);
  expect((await gpu("watch", "local", "--repeat")).json().data).toBe(4);
  expect((await gpu("watch", "local", "--interval", "1s", "--code", code)).json().data).toBe(2);
}, 20_000);

// The skill's own watch script, on a simulated clock with one tick per minute.
const MINUTE = 60_000;
const BUSY = { index: 0, name: "X", util_pct: 90, vram_used_mb: 9000 };
const EMPTY = { ...BUSY, util_pct: 0, vram_used_mb: 3 };
type SimTick = { step: number | null; gpus?: object[]; exit?: number | null };

async function skillWatch(set: Record<string, number> = {}) {
  const { Host, Runtime } = await import("psychoscript");
  let source = readFileSync(join(import.meta.dir, "../../.agents/skills/gpu/assets/watch.js"), "utf8");
  for (const [name, value] of Object.entries(set)) {
    const changed = source.replace(new RegExp(`^const ${name} = [^;]+;`, "m"), `const ${name} = ${value};`);
    if (changed === source) throw new Error(`no constant ${name}`);
    source = changed;
  }
  let [now, started, memory, bar] = [1e12, 1e12, {} as any, null as any];
  const lastAlerts: { ts: number; message: string; data: any }[] = [];
  const nothing = Host.fn(() => {});
  return {
    /** Like `gpu watch --repeat` after nobody watched for a while. */
    repeat(minutes: number) {
      started = now += minutes * MINUTE;
    },
    /** One minute passes; returns the alert's message, if any. */
    async tick({ step, gpus = [BUSY], exit = null }: SimTick): Promise<string | undefined> {
      now += MINUTE;
      let raised: string | undefined;
      const runtime = Runtime.make({
        globals: () => ({
          state: { exit, last: step === null ? null : { step, loss: 0.5 } },
          gpus: gpus as any,
          ctx: { now, elapsedSec: (now - started) / 1000, session: { progress: bar, cost_usd: 0 }, lastAlerts: [...lastAlerts], memory },
          remember: Host.fn(([v]) => void (memory = raised ? memory : JSON.parse(JSON.stringify(v)))),
          progress: Host.fn(([done]) => {
            if (!raised) bar = { done, changed_at: bar?.done === done ? bar.changed_at : now };
          }),
          status: Host.fn(() => void (bar ??= { done: null, changed_at: now })),
          alert: Host.fn(([message, data]) => {
            if (raised) return;
            raised = String(message);
            lastAlerts.unshift({ ts: now, message: raised, data });
          }),
          publish: nothing,
          download: nothing,
          media: nothing,
        }),
      });
      const r = await runtime.execute(source);
      if (!r.ok) throw new Error(r.error.message);
      return raised;
    },
    /** Ticks until an alert, or the end of the list. */
    async run(ticks: SimTick[]) {
      for (const [i, t] of ticks.entries()) {
        const message = await this.tick(t);
        if (message) return { message, after: i + 1, data: lastAlerts[0]!.data };
      }
      return null;
    },
  };
}
/** `n` ticks that each move `by` steps on from `from`. */
const steps = (n: number, from: number, by: number, more: Partial<SimTick> = {}) => Array.from({ length: n }, (_, i) => ({ step: from + (i + 1) * by, ...more }));

test("skill watch: alerts once when every GPU sits empty while the job runs", async () => {
  const w = await skillWatch();
  // Installing, before the first metrics line, is not idling.
  expect(await w.run(Array(8).fill({ step: null, gpus: [EMPTY] }))).toBeNull();
  // Short gaps, one busy card of two, and held memory are all fine.
  expect(await w.run([...steps(4, 0, 10, { gpus: [EMPTY] }), ...steps(1, 40, 10), ...steps(4, 50, 10, { gpus: [EMPTY] })])).toBeNull();
  expect(await w.run(steps(8, 90, 10, { gpus: [EMPTY, BUSY] }))).toBeNull();
  expect(await w.run(steps(8, 170, 10, { gpus: [{ ...EMPTY, vram_used_mb: 9000 }] }))).toBeNull();
  // A tick without readings neither starts nor ends it.
  const idle = await w.run([...steps(2, 250, 10, { gpus: [EMPTY] }), ...steps(1, 270, 10, { gpus: [] }), ...steps(5, 280, 10, { gpus: [EMPTY] })]);
  expect(idle).toMatchObject({ message: "gpu idle", after: 5, data: { idle_min: 4 } });
  w.repeat(1);
  expect(await w.run(steps(8, 300, 10, { gpus: [EMPTY] }))).toBeNull();
  // Busy again, then idle again: a new incident. A finished job is not one.
  expect((await w.run([...steps(1, 380, 10), ...steps(8, 390, 10, { gpus: [EMPTY] })]))?.message).toBe("gpu idle");
  expect((await w.run([{ step: 480, gpus: [EMPTY], exit: 0 }]))?.message).toBe("finished");
});

test("skill watch: idle time that nobody watched does not count", async () => {
  const w = await skillWatch();
  await w.run(steps(2, 0, 10, { gpus: [EMPTY] }));
  w.repeat(60);
  expect(await w.run(steps(3, 20, 10, { gpus: [EMPTY] }))).toBeNull();
  expect((await w.run(steps(1, 50, 10, { gpus: [EMPTY] })))?.message).toBe("gpu idle");
});

test("skill watch: alerts once when steps get much slower, but not for one slow report", async () => {
  const w = await skillWatch({ TOTAL_STEPS: 10_000 });
  expect(await w.run(steps(10, 0, 100))).toBeNull(); // 0.6 s per step
  // An eval: ten minutes without a step, then normal again.
  expect(await w.run([...Array(10).fill({ step: 1000 }), ...steps(3, 1000, 100)])).toBeNull();
  expect(await w.run(steps(6, 1300, 40))).toBeNull(); // 2.5 times slower
  const slow = await w.run(steps(6, 1540, 10)); // 10 times slower
  expect(slow).toMatchObject({ message: "too slow", after: 3, data: { sec_per_step: 6, baseline: 0.6 } });
  expect(slow!.data.eta_hours).toBeCloseTo((8430 * 6) / 3600);
  w.repeat(5);
  expect(await w.run(steps(6, 1570, 10))).toBeNull();
  // Restarted from an earlier checkpoint, at the speed that is now normal.
  expect(await w.run(steps(10, 500, 10))).toBeNull();
});

test("skill watch: MAX_SEC_PER_STEP catches a job that is slow from the start", async () => {
  expect(await (await skillWatch()).run(steps(10, 0, 1))).toBeNull();
  expect(await (await skillWatch({ MAX_SEC_PER_STEP: 20 })).run(steps(10, 0, 1))).toMatchObject({ message: "too slow", after: 4, data: { baseline: null } });
});

test("skill watch: still reports stalls and failures", async () => {
  const w = await skillWatch();
  expect(await w.run([{ step: 10 }, ...Array(20).fill({ step: 10 })])).toMatchObject({ message: "stalled", after: 17 });
  expect((await w.tick({ step: 10, exit: 1 }))).toBe("failed with exit code 1");
});

test("watch GPU telemetry: local on Windows skips it by default, and the flags control it", async () => {
  // GPU_CLI_NO_SMI in the suite env stands in for a machine without a driver, so
  // none of these touch the real nvidia-smi; readings are [] in every branch.
  const code = `alert("x", gpus)`;
  const off = await gpu("watch", "local", "--no-gpu", "--code", code);
  expect(off.json().data).toEqual([]);
  expect(off.err).toContain("GPU telemetry off");

  if (process.platform === "win32") {
    const plain = await gpu("watch", "local", "--code", code);
    expect(plain.json().data).toEqual([]);
    expect(plain.err).toContain("GPU telemetry off");
  }

  const on = await gpu("watch", "local", "--gpu", "--code", code);
  expect(on.json().data).toEqual([]);
  expect(on.err).not.toContain("GPU telemetry off");

  expect((await gpu("watch", "local", "--gpu", "--no-gpu", "--code", code)).code).toBe(2);
}, 20_000);

test("quota skips local GPU readings while a local job holds the queue on Windows", async () => {
  const { Database } = await import("bun:sqlite");
  const d = new Database(join(home, "state.db"));
  const local = async () => (await gpu("quota", "--json")).json().local;
  expect(await local()).toMatchObject({ gpus: [], queue_length: 0 }); // [] also because GPU_CLI_NO_SMI fakes no driver

  d.run("INSERT INTO local_queue (pid, label, created_at) VALUES (?, 'quota-test', ?)", [process.pid, Date.now()]);
  const busy = await local();
  if (process.platform === "win32") expect(busy).toMatchObject({ gpus: [], queue_length: 1, gpus_skipped: "local job is running" });
  else expect(busy).toMatchObject({ queue_length: 1 });
  d.run("DELETE FROM local_queue WHERE label = 'quota-test'");
  d.close();
});

test("remote GPU readings: several cards, unsupported fields, no driver, broken driver", async () => {
  const { sessionGpus } = await import("./local");
  const read = (code: number, out: string) =>
    sessionGpus({ exec: async (_s: any, _c: string, io: any) => (io.onStdout(Buffer.from(out)), code) } as any, { id: "vast:1" } as any, new AbortController().signal);
  const two = await read(0, "0, RTX 3090, 24576, 1000, 87, 71, 300.5\n1, RTX 3090, 24576, 0, [N/A], 40, [Not Supported]\n");
  expect(two).toMatchObject([{ util_pct: 87, power_w: 300.5 }, { index: 1, util_pct: null, power_w: null }]);
  expect(await read(127, "")).toBeNull();
  expect(read(9, "driver mismatch")).rejects.toThrow("driver mismatch");
});

test("cost is price times lifetime, and unknown rather than wrong", async () => {
  const { costSoFar } = await import("./lifecycle");
  const s: any = { id: "vast:1", status: "running", meta: { dph_total: 0.5 }, created_at: 0, stopped_at: null };
  expect(costSoFar(s, 2 * 3600_000)).toBe(1);
  expect(costSoFar({ ...s, status: "stopped", stopped_at: 3600_000 }, 9e9)).toBe(0.5);
  expect(costSoFar({ ...s, status: "gone", stopped_at: 3600_000 })).toBeNull();
  expect(costSoFar({ ...s, meta: { dph_total: null } })).toBeNull();
  expect(costSoFar({ ...s, meta: { dph_total: 0.5, start_unknown: true } })).toBeNull();
});

test("watch scripts download files once per version and store media", async () => {
  const remote = join(home, "remote").replaceAll("\\", "/");
  const cwd = join(home, "work");
  for (const d of [remote, cwd]) mkdirSync(d);
  writeFileSync(`${remote}/last.pt`, "one");
  writeFileSync(`${remote}/a.png`, "pixels");
  const code = `download("${remote}/last.pt", "out/"); download("${remote}/none.pt", "out/");
    alert("x", [await media("${remote}/a.png"), await media("${remote}/none.png")]); download("${remote}/a.png", "late")`;
  const run = () => gpuIn(cwd, "watch", "local", "--code", code);

  const first = await run();
  const saved = join(cwd, "out", "last.pt");
  expect(first.json().downloads).toEqual([
    { remote: `${remote}/last.pt`, path: saved, bytes: 3 },
    { remote: `${remote}/none.pt`, error: "no such file" },
  ]);
  expect(first.json().data).toEqual([expect.stringMatching(/^\/media\/[0-9a-f]{64}\.png$/), null]);
  expect(readFileSync(join(home, first.json().data[0]), "utf8")).toBe("pixels");
  expect(first.err).toContain("downloaded");
  expect((await run()).err).not.toContain("downloaded");
  writeFileSync(`${remote}/last.pt`, "second");
  expect((await run()).err).toContain("downloaded");
  expect(readFileSync(saved, "utf8")).toBe("second");

  const outside = await gpuIn(cwd, "watch", "local", "--interval", "1s", "--code", `download("${remote}/last.pt", "../evil")`);
  expect(outside.code).toBe(9);
  expect(existsSync(join(home, "evil"))).toBe(false);
}, 30_000);

test("downloads resume after drops and never promote corrupt data", async () => {
  const { download } = await import("./transfer");
  const data = crypto.getRandomValues(new Uint8Array(60_000));
  const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const offsets: number[] = [];
  const provider = (sum: string): any => ({
    stat: async () => ({ path: "/r/file.bin", size: data.length, sha256: sum }),
    async *readRange(_s: unknown, _p: string, offset: number, length: number) {
      offsets.push(offset);
      yield data.subarray(offset, offset + Math.min(length, 25_000));
      if (length > 25_000) throw new Error("dropped");
    },
  });
  const dest = join(home, "file.bin");
  await download(provider(sha256), {} as any, "file.bin", dest, 1);
  expect(offsets).toEqual([0, 25_000, 50_000]);
  expect(Buffer.from(readFileSync(dest)).equals(Buffer.from(data))).toBe(true);
  expect(download(provider("0".repeat(64)), {} as any, "file.bin", join(home, "bad.bin"), 1)).rejects.toThrow("SHA-256");
  expect(await Bun.file(join(home, "bad.bin")).exists()).toBe(false);
}, 20_000);
