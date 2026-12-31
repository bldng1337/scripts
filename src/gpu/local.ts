// The local GPU: plain processes, plain files, and a FIFO queue that lets several
// agents share it. `local` is the machine itself and always there. Every `local run`
// is also a session of its own, `local:<queue id>`, with its own page and progress.

import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";

import { db, getSession, savePage, saveSession, STATE_DIR } from "./db";
import { GpuError, usage } from "./errors";
import { capture, exitCodeOf, posixShell, run, RUN_CMD, shellCall, sq } from "./proc";
import { sha256File } from "./transfer";
import type { DetachedJob, GpuStat, Provider, Session } from "./types";

export const local: Provider = {
  exec(_s, cmd, o = {}) {
    const shell = posixShell();
    if (!shell) return run(["cmd.exe", "/d", "/s", "/c", cmd], o);
    // Git Bash children are invisible to Windows' process tree, so only its own
    // `timeout` can end all of them. run()'s timer stays as the backstop.
    if (process.platform === "win32" && o.timeoutSec) {
      const { argv, env } = shellCall(shell, cmd, `timeout -k 2 ${o.timeoutSec} ${RUN_CMD}`);
      return run(argv, { ...o, env, timeoutSec: o.timeoutSec + 5 });
    }
    const { argv, env } = shellCall(shell, cmd);
    return run(argv, { ...o, env });
  },

  async execDetached(_s, cmd): Promise<DetachedJob> {
    const dir = join(STATE_DIR, "jobs");
    mkdirSync(dir, { recursive: true });
    const job_id = crypto.randomUUID().slice(0, 8);
    const log = join(dir, `${job_id}.log`);
    const shell = posixShell();
    const exit = shell && join(dir, `${job_id}.exit`).replaceAll("\\", "/");
    const { argv, env } = shell
      ? shellCall(shell, cmd, `${RUN_CMD}; echo $? > ${sq(exit!)}`)
      : { argv: ["cmd.exe", "/d", "/s", "/c", cmd], env: {} };
    const fd = openSync(log, "w");
    const p = Bun.spawn(argv, {
      env: { ...process.env, ...env },
      stdio: ["ignore", fd, fd],
      detached: true,
      windowsHide: true,
    });
    p.unref();
    closeSync(fd);
    return { job_id, log, exit_file: exit };
  },

  async stat(_s, path) {
    if (!existsSync(path)) throw new GpuError("NOT_FOUND", `No such file: ${path}`);
    if (!statSync(path).isFile()) throw usage(`${path} is not a regular file; tar directories first.`);
    return { path: resolve(path), size: statSync(path).size, sha256: await sha256File(path) };
  },

  async *readRange(_s, path, offset, length) {
    yield* Bun.file(path).slice(offset, offset + length).stream();
  },

  async upload(_s, from, to, sha256) {
    const intoDir = /[\\/]$/.test(to) || (existsSync(to) && statSync(to).isDirectory());
    const target = resolve(intoDir ? join(to, basename(from)) : to);
    if (target === resolve(from)) return target;
    mkdirSync(dirname(target), { recursive: true });
    const part = `${target}.part`;
    copyFileSync(from, part);
    if ((await sha256File(part)) !== sha256) {
      rmSync(part, { force: true });
      throw new GpuError("TRANSFER", `Checksum mismatch copying ${from}`);
    }
    renameSync(part, target);
    return target;
  },

  async stop(s) {
    throw usage(s.id === "local" ? "`local` is built in and cannot be stopped." : `${s.id} ends with its command: interrupt that \`gpu local run\` instead.`);
  },
};

// ─── Telemetry ─────────────────────────────────────────────────────────────

const GPU_QUERY = [
  "nvidia-smi",
  "--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw",
  "--format=csv,noheader,nounits",
];

function parseGpus(csv: string): GpuStat[] {
  const num = (v?: string) => (v && Number.isFinite(Number(v)) ? Number(v) : null);
  return csv.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const [index, name, total, used, util, temp, power] = line.split(",").map((v) => v.trim());
    return {
      index: Number(index),
      name: name!,
      vram_total_mb: num(total),
      vram_used_mb: num(used),
      util_pct: num(util),
      temp_c: num(temp),
      power_w: num(power),
    };
  });
}

/** Empty when this machine has no NVIDIA driver, or GPU_CLI_NO_SMI asks for none. */
export async function localGpus(): Promise<GpuStat[]> {
  if (process.env.GPU_CLI_NO_SMI || !Bun.which("nvidia-smi")) return [];
  const r = await capture((io) => run(GPU_QUERY, { ...io, timeoutSec: 15 }));
  return r.exitCode === 0 ? parseGpus(r.stdout) : [];
}

/** GPU readings of any session; null when it has no nvidia-smi. */
export async function sessionGpus(p: Provider, s: Session, signal: AbortSignal): Promise<GpuStat[] | null> {
  if (s.provider === "local") return Bun.which("nvidia-smi") ? localGpus() : null;
  const r = await capture((io) => p.exec(s, GPU_QUERY.join(" "), io), { timeoutSec: 15, signal });
  if (r.exitCode === 127) return null;
  if (r.exitCode !== 0) throw new Error(`nvidia-smi exited ${r.exitCode}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
  return parseGpus(r.stdout);
}

// ─── FIFO queue ────────────────────────────────────────────────────────────

export interface QueueEntry {
  id: number;
  pid: number;
  label: string;
  created_at: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM: it exists but belongs to someone else.
    return e.code === "EPERM";
  }
}

/** The live queue, head first. Rows whose wrapper crashed are evicted. */
export function localQueue(): QueueEntry[] {
  const rows = db().query<QueueEntry, []>("SELECT * FROM local_queue ORDER BY id").all();
  return rows.filter((r) => {
    if (alive(r.pid)) return true;
    db().query("DELETE FROM local_queue WHERE id = ? AND pid = ?").run(r.id, r.pid);
    return false;
  });
}

/** What to show as the local GPU's status: the session itself is always `running`. */
export function localState(): string {
  const head = localQueue()[0];
  return head ? `busy: ${head.label}` : "idle";
}

const runId = (queueId: number) => `local:${queueId}`;
export const isRunId = (id: string) => /^local:\d+$/.test(id);

/** The runs that wait or work now, oldest first. Those whose wrapper crashed are marked as gone. */
export function localRuns(): Session[] {
  // Read before the queue: a run that starts in between must not look crashed.
  const open = db()
    .query<{ id: string }, []>("SELECT id FROM sessions WHERE provider = 'local' AND id <> 'local' AND stopped_at IS NULL ORDER BY CAST(substr(id, 7) AS INTEGER)")
    .all();
  const queued = new Set(localQueue().map((q) => runId(q.id)));
  return open.flatMap(({ id }) => {
    // The condition keeps the real outcome of one that ended in between.
    if (!queued.has(id)) db().query("UPDATE sessions SET status = 'gone', stopped_at = ? WHERE id = ? AND stopped_at IS NULL").run(Date.now(), id);
    const s = getSession(id);
    return s && !s.stopped_at ? [s] : [];
  });
}

/** What plain `local` means to a watch: the only live run, or with `repeat` whatever was watched last. */
export function localWatchTarget(repeat: boolean): Session {
  const runs = localRuns();
  if (runs.length > 1) throw usage(`Several local runs are live, so name yours: ${runs.map((r) => `${r.id} (${r.label})`).join(", ")}`);
  const last = repeat
    ? db().query<{ session_id: string }, []>("SELECT session_id FROM watch_configs WHERE session_id = 'local' OR session_id LIKE 'local:%' ORDER BY updated_at DESC LIMIT 1").get()
    : null;
  return (last && getSession(last.session_id)) ?? runs[0] ?? getSession("local")!;
}

/** Waits for the turn, runs `argv` on inherited stdio, and returns its exit code. */
export async function queuedRun(label: string, argv: string[], page?: string): Promise<number> {
  const bin = Bun.which(argv[0]!);
  if (!bin) {
    console.error(`gpu: command not found: ${argv[0]}`);
    return 127;
  }
  let child: Bun.Subprocess | undefined;
  let received: NodeJS.Signals | undefined;
  const onSignal = (sig: NodeJS.Signals) => {
    received = sig;
    // On Windows the console already delivered Ctrl+C to the child, and kill()
    // would be a hard stop that denies it a clean shutdown.
    if (process.platform !== "win32" || sig !== "SIGINT") child?.kill(sig);
  };
  const signals = ["SIGINT", "SIGTERM"] as const;
  for (const s of signals) process.on(s, onSignal);

  const session: Session = { id: "", provider: "local", label, status: "queued", conn: {}, meta: {}, created_at: Date.now(), stopped_at: null };
  const id = db()
    .transaction(() => {
      const { lastInsertRowid } = db()
        .query("INSERT INTO local_queue (pid, label, created_at) VALUES (?, ?, ?)")
        .run(process.pid, label, session.created_at);
      session.id = runId(Number(lastInsertRowid));
      saveSession(session);
      if (page) savePage(session.id, page);
      return Number(lastInsertRowid);
    })
    .immediate();
  console.error(`gpu: this run is session ${session.id}`);
  let code: number | undefined;
  try {
    let announced = 0;
    while (!received) {
      const head = localQueue()[0];
      if (!head || head.id === id) break;
      if (head.id !== announced) console.error(`gpu: waiting for local GPU, held by "${head.label}" (pid ${head.pid})`);
      announced = head.id;
      await Bun.sleep(400);
    }
    if (received) return received === "SIGINT" ? 130 : 143;
    child = Bun.spawn([bin, ...argv.slice(1)], { stdio: ["inherit", "inherit", "inherit"] });
    // From here on it counts as runtime. What came before was waiting.
    saveSession(Object.assign(session, { status: "running", created_at: Date.now() }));
    if (received) child.kill(received);
    await child.exited;
    return (code = exitCodeOf(child));
  } finally {
    if (child) {
      const status = received || code === 0 ? "stopped" : "failed";
      saveSession({ ...session, status, meta: { exit_code: code ?? null }, stopped_at: Date.now() });
    } else {
      // Interrupted in the queue: it never ran, so there is nothing to remember.
      for (const sql of ["DELETE FROM sessions WHERE id = ?", "DELETE FROM artifacts WHERE session_id = ?"]) db().query(sql).run(session.id);
    }
    // Last, because a live session without a place in the queue counts as crashed.
    db().query("DELETE FROM local_queue WHERE id = ?").run(id);
    for (const s of signals) process.off(s, onSignal);
  }
}
