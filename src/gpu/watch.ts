// `gpu watch`: blocks until the user's script calls alert(), then hands control
// back to the agent. Scripts run confined in psychoscript and can only reach the
// host functions defined here.

import { Host, Runtime } from "psychoscript";

import { clearMemory, clearProgress, db, getMemory, lastAlerts, setLoad, setMemory, setProgress, type Alert } from "./db";
import { asGpuError, GpuError, message, usage } from "./errors";
import { sleep } from "./http";
import { providers, publicSession, quota } from "./lifecycle";
import { sessionGpus } from "./local";
import { capture } from "./proc";
import type { GpuStat, Session } from "./types";
import { watchFiles } from "./watch-files";

const SCRIPT_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_SEC = 60;
const QUOTA_TTL_MS = 60_000;
/** One bad tick is noise; this many in a row means the watch is blind. */
const MAX_FAILED_TICKS = 3;

export interface WatchOptions {
  intervalMs?: number;
  probe?: string;
  script?: string;
  /** Force GPU readings on (--gpu) or off (--no-gpu). */
  gpu?: boolean;
  noGpu?: boolean;
  repeat: boolean;
}

interface WatchConfig {
  interval_ms: number;
  probe_cmd: string | null;
  script_source: string;
}

function resolveConfig(sessionId: string, o: WatchOptions): WatchConfig {
  const saved = o.repeat
    ? db()
        .query<WatchConfig, [string]>("SELECT interval_ms, probe_cmd, script_source FROM watch_configs WHERE session_id = ?")
        .get(sessionId)
    : null;
  if (o.repeat && !saved) throw new GpuError("NOT_FOUND", `No saved watch for ${sessionId}; start one with --script or --code.`);
  const script = o.script ?? saved?.script_source;
  if (!script?.trim()) throw usage("watch needs --script <file>, --code \"<js>\" or --repeat.");
  return {
    interval_ms: o.intervalMs ?? saved?.interval_ms ?? 60_000,
    probe_cmd: o.probe ?? saved?.probe_cmd ?? null,
    script_source: script,
  };
}

export async function watch(s: Session, o: WatchOptions, signal: AbortSignal, log: (m: string) => void) {
  const over = new AbortController();
  try {
    return await watchLoop(s, o, signal, log, () => void providers[s.provider].stayConnected?.(s, AbortSignal.any([signal, over.signal]), log));
  } finally {
    over.abort();
  }
}

async function watchLoop(s: Session, o: WatchOptions, signal: AbortSignal, log: (m: string) => void, connect: () => void) {
  const config = resolveConfig(s.id, o);
  const compiled = Runtime.make({}).compile(config.script_source);
  if (!compiled.ok) throw usage(`Watch script does not compile: ${compiled.error.message}`);
  db()
    .query("INSERT OR REPLACE INTO watch_configs VALUES (?, ?, ?, ?, ?)")
    .run(s.id, config.interval_ms, config.probe_cmd, config.script_source, Date.now());

  // A new watch is about a new job, so nothing of the last one may linger.
  if (!o.repeat) {
    clearProgress(s.id);
    clearMemory(s.id);
  }

  connect();
  const files = watchFiles(s, signal, log);
  const startedAt = Date.now();
  let funds: { at: number; value: unknown } | undefined;
  let hasSmi = true;
  let smiError = "";
  let failures = 0;

  // Polling nvidia-smi beside a busy job can crash it on Windows WDDM with a raw
  // cudaErrorMemoryAllocation far below VRAM capacity, so on Windows a local
  // session only gets readings with an explicit --gpu. Remote ones are unaffected.
  const pollGpus = o.noGpu ? false : o.gpu || !(s.provider === "local" && process.platform === "win32");
  if (!pollGpus) log("GPU telemetry off: gpus stays empty (pass --gpu to poll nvidia-smi)");

  /** Never fails the tick: the readings are a bonus the script did not ask for. */
  const readGpus = async (): Promise<GpuStat[]> => {
    if (!pollGpus || !hasSmi) return [];
    try {
      const gpus = await sessionGpus(providers[s.provider], s, signal);
      if (!gpus) {
        hasSmi = false;
        log("no nvidia-smi on this session, so `gpus` stays empty");
        return [];
      }
      setLoad(s.id, gpus);
      // A run's readings are also those of the machine it runs on.
      if (s.provider === "local") setLoad("local", gpus);
      smiError = "";
      return gpus;
    } catch (e) {
      signal.throwIfAborted();
      if (message(e) !== smiError) log(`GPU readings failed: ${(smiError = message(e))}`);
      return [];
    }
  };

  for (;;) {
    const tickAt = Date.now();
    try {
      if (!funds || tickAt - funds.at > QUOTA_TTL_MS) funds = { at: tickAt, value: await quota() };
      const [state, gpus] = await Promise.all([config.probe_cmd ? probe(s, config.probe_cmd, signal) : null, readGpus()]);
      const now = Date.now();
      const ctx = {
        now,
        elapsedSec: Math.round((now - startedAt) / 1000),
        session: publicSession(s),
        quota: funds.value,
        lastAlerts: lastAlerts(s.id),
        memory: getMemory(s.id),
      };
      const alert = await tick(s, config.script_source, { state, gpus, ctx }, files, signal, log);
      if (alert) {
        const downloads = await files.settle();
        return { session: s.id, message: alert.message, data: alert.data, ts: alert.ts, ...(downloads.length && { downloads }) };
      }
      failures = 0;
    } catch (e) {
      signal.throwIfAborted();
      failures++;
      log(`tick failed (${failures}/${MAX_FAILED_TICKS}): ${message(e)}`);
      if (asGpuError(e).code === "NOT_FOUND") throw e;
      if (failures >= MAX_FAILED_TICKS) {
        throw new GpuError("WATCH", `Watch gave up after ${failures} failed ticks in a row: ${message(e)}`, { session: s.id });
      }
    }
    await sleep(tickAt + config.interval_ms - Date.now(), signal);
  }
}

async function probe(s: Session, cmd: string, signal: AbortSignal): Promise<unknown> {
  const r = await capture((io) => providers[s.provider].exec(s, cmd, io), { timeoutSec: PROBE_TIMEOUT_SEC, signal });
  if (r.exitCode !== 0) throw new Error(`probe exited ${r.exitCode}: ${r.stderr.trim().slice(-500)}`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`probe did not print JSON: ${r.stdout.trim().slice(0, 200) || "(empty)"}`);
  }
}

/** Accepts "420" from a parsed log line, but not null or "", which Number() makes 0. */
const amount = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);

/** Runs the script once. Resolves with the alert it raised, if any. */
async function tick(
  s: Session,
  script: string,
  values: { state: unknown; gpus: GpuStat[]; ctx: unknown },
  files: ReturnType<typeof watchFiles>,
  signal: AbortSignal,
  log: (m: string) => void,
): Promise<Alert | undefined> {
  let raised: Alert | undefined;
  const stop = new AbortController();
  const deadline = Date.now() + SCRIPT_TIMEOUT_MS;
  const runtime = Runtime.make({
    limits: { timeoutMs: SCRIPT_TIMEOUT_MS },
    globals: () => ({
      ...(values as any),
      exec: Host.fn(
        ([cmd], call) =>
          capture((io) => providers[s.provider].exec(s, String(cmd), io), {
            // Ends just before the script's own limit, so the command is stopped
            // where it runs and the script still sees exit code 124.
            timeoutSec: Math.max(1, Math.floor((deadline - Date.now()) / 1000) - 1),
            signal: call.signal,
          }),
        { type: "async" },
      ),
      publish: Host.fn(([payload]) => {
        if (raised) return;
        db()
          .query("INSERT INTO snapshots (session_id, ts, payload_json) VALUES (?, ?, ?)")
          .run(s.id, Date.now(), JSON.stringify(payload ?? null));
      }),
      progress: Host.fn(([done, total, status]) => {
        if (raised) return;
        const [d, t] = [amount(done), amount(total)];
        if (!(d >= 0 && t > 0)) throw new Error(`progress(done, total, status?) needs numbers, got ${JSON.stringify([done, total])}`);
        setProgress(s.id, { done: Math.min(d, t), total: t, ...(status != null && { status: String(status) }) });
      }),
      status: Host.fn(([text]) => {
        if (!raised) setProgress(s.id, { status: String(text ?? "") });
      }),
      remember: Host.fn(([value]) => {
        if (!raised) setMemory(s.id, value);
      }),
      download: Host.fn(([remote, local]) => {
        if (raised) return;
        if (typeof remote !== "string" || typeof local !== "string" || !remote || !local) throw new Error("download(remote, local) needs two paths");
        files.download(remote, local);
      }),
      // Gives up just before the script's own limit, so a slow file costs no tick.
      media: Host.fn(([remote]) => files.media(String(remote), deadline - 2000), { type: "async" }),
      alert: Host.fn(([msg, data]) => {
        if (raised) return;
        raised = { ts: Date.now(), message: String(msg), data: data ?? null };
        db()
          .query("INSERT INTO alerts (session_id, ts, message, data_json) VALUES (?, ?, ?, ?)")
          .run(s.id, raised.ts, raised.message, JSON.stringify(raised.data));
        // The watch is over. The script may still run a few steps before this
        // takes hold, which is why the other functions check `raised`.
        stop.abort();
      }),
    }),
  });
  try {
    const r = await runtime.execute(script, { signal: AbortSignal.any([signal, stop.signal]) });
    for (const line of r.logs ?? []) log(`script: ${line}`);
    if (!raised && !r.ok) throw new Error(r.error.message);
  } catch (e) {
    if (!raised) throw e;
  }
  return raised;
}
