// Google Colab: the public v1beta REST API for the lifecycle, and a stateless
// file channel on the runtime for commands.
//
// A tiny runner on the VM watches a folder; `exec` uploads `<id>.sh`, then reads
// `<id>.out` / `.err` / `.exit` over plain HTTP. A dropped connection therefore
// cannot lose a job.
//
// Colab reclaims a runtime it thinks is idle after about 22 minutes. GPU load and
// calls to its HTTP API do not count, and on the Pro plan neither does a busy kernel
// that nobody is connected to: only Pro+ has background execution. What kept a
// runtime alive in tests is a busy kernel plus an open connection to it. So the
// runner is a cell in a notebook kernel, and `gpu watch`, long commands and long
// transfers stay connected to that kernel. The cell ends once the runtime has been
// unused for a while.

import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";

import { getSession, saveSession } from "./db";
import { GpuError, message } from "./errors";
import { backoff, request, sleep, type RequestOptions } from "./http";
import { capture, run, sq } from "./proc";
import type { AcquireOptions, ColabConn, DetachedJob, ExecOptions, Provider, Session } from "./types";
import { parseStat, promoteCommand, statCommand, uploadPrepCommand } from "./vast";

const API = () => (process.env.COLAB_API_URL || "https://colaboratory.googleapis.com/v1beta").replace(/\/+$/, "");
const TOKEN_URL = () => process.env.COLAB_TOKEN_URL || "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/colaboratory";
/** Google asks for under 50 MB per request. */
export const CHUNK = 32 * 1024 * 1024;
/**
 * Bump the version whenever `runnerScript` or the job file format changes: a runner left
 * on a live VM by an older gpu-cli then keeps to its own folder.
 */
const DIR = "/content/gpu-cli/v3";
/** How long the runner, and with it our kernel, stays busy without a job. */
const IDLE_SEC = 20 * 60;

// ─── Auth ──────────────────────────────────────────────────────────────────

interface Auth {
  token: string;
  quotaProject?: string;
  /** Epoch ms from which on to ask for a new token. */
  renew_at: number;
}
let auth: { ready: Promise<Auth>; renew_at: number } | undefined;

/** The current login. A token lasts about an hour, but a watch runs for many. */
function login(): Promise<Auth> {
  if (auth && Date.now() < auth.renew_at) return auth.ready;
  // Parallel callers share a request that is still under way.
  const next = { ready: authenticate(), renew_at: Infinity };
  auth = next;
  next.ready.then(
    (a) => (next.renew_at = a.renew_at),
    () => forget(next.ready), // a failure must not stick either
  );
  return next.ready;
}

/** Makes the next `login` ask for a new token, unless someone else already did. */
function forget(used: Promise<Auth>) {
  if (auth?.ready === used) auth = undefined;
}

function adcPath(): string {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const base = process.platform === "win32" ? process.env.APPDATA || "" : join(homedir(), ".config");
  return join(base, "gcloud", "application_default_credentials.json");
}

async function authenticate(): Promise<Auth> {
  const quotaProject = process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
  if (process.env.COLAB_ACCESS_TOKEN) return { token: process.env.COLAB_ACCESS_TOKEN, quotaProject, renew_at: Infinity };

  const path = adcPath();
  if (!existsSync(path)) {
    throw new GpuError(
      "AUTH",
      "No Colab credentials. Set COLAB_ACCESS_TOKEN, or have a human run once: gcloud auth application-default login " +
        `--scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,${SCOPE}`,
    );
  }
  const c = JSON.parse(readFileSync(path, "utf8"));
  if (c.type !== "authorized_user") {
    throw new GpuError("AUTH", `Colab runtimes belong to a user; ${path} holds "${c.type}" credentials instead.`);
  }
  const res = await request(TOKEN_URL(), {
    method: "POST",
    json: { grant_type: "refresh_token", client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token },
  });
  const body: any = await res.json().catch(() => ({}));
  if (!body.access_token) {
    throw new GpuError("AUTH", `Google refused the saved login: ${body.error_description || body.error || res.status}`);
  }
  const lifetimeMs = (Number(body.expires_in) || 3600) * 1000;
  return { token: body.access_token, quotaProject: quotaProject ?? c.quota_project_id, renew_at: Date.now() + lifetimeMs - 5 * 60_000 };
}

async function api<T = any>(path: string, o: RequestOptions = {}): Promise<T> {
  const send = (a: Auth) =>
    request(API() + path, {
      ...o,
      headers: { authorization: `Bearer ${a.token}`, ...(a.quotaProject && { "x-goog-user-project": a.quotaProject }) },
    });
  const used = login();
  let res = await send(await used);
  // Google can end a token early. One that was handed to us cannot be renewed.
  if (res.status === 401 && !process.env.COLAB_ACCESS_TOKEN) {
    await res.body?.cancel();
    forget(used);
    res = await send(await login());
  }
  const body: any = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const e = statusError(body.error ?? { message: `HTTP ${res.status}` }, res.status);
  e.details.http = res.status;
  const after = Number(res.headers.get("retry-after"));
  if (after > 0) e.details.retry_after_sec = after;
  throw e;
}

/** google.rpc.Status (from HTTP or from a finished operation) as a GpuError. */
function statusError(e: any, http?: number): GpuError {
  const reason = e.details?.find((d: any) => d.reason)?.reason;
  const rpc: string = typeof e.status === "string" ? e.status : (RPC[e.code as number] ?? "");
  const code =
    http === 401 || http === 403 || rpc === "UNAUTHENTICATED" || rpc === "PERMISSION_DENIED" ? "AUTH"
    : http === 404 || rpc === "NOT_FOUND" ? "NOT_FOUND"
    : rpc === "FAILED_PRECONDITION" || rpc === "RESOURCE_EXHAUSTED" || rpc === "UNAVAILABLE" ? "UNAVAILABLE"
    : rpc === "DEADLINE_EXCEEDED" ? "TIMEOUT"
    : "PROVIDER";
  return new GpuError(code, `Colab: ${e.message ?? "unknown error"}${reason ? ` (${reason})` : ""}`, { rpc, ...(reason && { reason }) });
}

const RPC: Record<number, string> = {
  4: "DEADLINE_EXCEEDED", 5: "NOT_FOUND", 6: "ALREADY_EXISTS", 7: "PERMISSION_DENIED",
  8: "RESOURCE_EXHAUSTED", 9: "FAILED_PRECONDITION", 14: "UNAVAILABLE", 16: "UNAUTHENTICATED",
};

// ─── Specs, prices and funds ───────────────────────────────────────────────

interface SpecKey {
  variant: string;
  accelerator: string;
  shape: string;
}
interface Runtime {
  name: string;
  runtimeSpec: SpecKey;
  connectionInfo?: { url: string; token: string; expireTime: string };
}

const short = (enumValue: string) => enumValue.replace(/^(VARIANT|SHAPE)_/, "").toLowerCase();
export const specId = (k: SpecKey) => `${short(k.variant)}-${k.accelerator.toLowerCase()}-${short(k.shape)}`;

function parseSpecId(id: string): SpecKey {
  const m = /^(cpu|gpu|tpu)-([a-z0-9]+)-(standard|highmem)$/.exec(id);
  if (!m) throw new GpuError("USAGE", `Bad Colab spec "colab:${id}"; expected e.g. colab:gpu-t4-standard`);
  return { variant: `VARIANT_${m[1]!.toUpperCase()}`, accelerator: m[2]!.toUpperCase(), shape: `SHAPE_${m[3]!.toUpperCase()}` };
}

/** What 100 pay-as-you-go compute units cost, per unit. */
export const USD_PER_UNIT = 9.99 / 100;

/**
 * Google publishes neither VRAM nor hourly rates through the API. The rates are
 * the highest ones reported for each card, so runway errs on the short side.
 */
const HARDWARE: Record<string, { vram: number; units: number | null }> = {
  "t4": { vram: 16, units: 1.2 },
  "l4": { vram: 24, units: 2.73 },
  "a100": { vram: 40, units: 5.4 },
  "a100-highmem": { vram: 80, units: 7.52 },
  "h100": { vram: 80, units: null },
  "g4": { vram: 96, units: 10.05 },
};

export function hardware(k: SpecKey) {
  const acc = k.accelerator.toLowerCase();
  return HARDWARE[`${acc}-${short(k.shape)}`] ?? HARDWARE[acc] ?? null;
}

export async function colabSpecs(): Promise<{ key: SpecKey; eligible?: boolean }[]> {
  return (await api("/runtimespecs")).runtimeSpecs ?? [];
}

export async function colabTier(): Promise<string> {
  return String((await api("/subscription")).tier ?? "").replace("SUBSCRIPTION_TIER_", "").toLowerCase();
}

export async function colabRuntimes(): Promise<Runtime[]> {
  return (await api("/runtimes")).runtimes ?? [];
}

/**
 * Compute units left and burning now. The public API has no balance, so this asks
 * Google's own `colab` CLI when it is installed; null when that is not possible.
 */
export async function colabUnits(): Promise<{ balance: number; burn: number } | null> {
  const bin = process.env.COLAB_CLI_BIN ?? Bun.which("colab");
  if (!bin) return null;
  const r = await capture((io) => run([bin, "usage"], { ...io, timeoutSec: 20 })).catch(() => null);
  const balance = r?.stdout.match(/balance:\s*([\d.]+)/i)?.[1];
  const burn = r?.stdout.match(/usage rate:\s*([\d.]+)/i)?.[1];
  return balance ? { balance: Number(balance), burn: Number(burn ?? 0) } : null;
}

// ─── Lifecycle ─────────────────────────────────────────────────────────────

function connOf(r: Runtime): ColabConn {
  const c = r.connectionInfo;
  if (!c?.url || !c.token) throw new GpuError("PROVIDER", `Colab: ${r.name} has no connection info yet.`);
  return { url: c.url.replace(/\/+$/, ""), token: c.token, expires_at: Date.parse(c.expireTime) || Date.now() + 30 * 60_000 };
}

export function colabSession(r: Runtime): Session {
  const hw = hardware(r.runtimeSpec);
  return {
    id: `colab:${r.name.replace(/^runtimes\//, "")}`,
    provider: "colab",
    label: null,
    status: "running",
    conn: r.connectionInfo ? connOf(r) : {},
    meta: {
      gpu: r.runtimeSpec.accelerator,
      vram_gb: hw?.vram ?? null,
      spec: specId(r.runtimeSpec),
      units_per_hour: hw?.units ?? null,
      dph_total: hw?.units != null ? hw.units * USD_PER_UNIT : null,
      preemptible: true,
    },
    created_at: Date.now(),
    stopped_at: null,
  };
}

export async function colabLookup(id: string): Promise<Session | null> {
  try {
    return colabSession(await api<Runtime>(`/runtimes/${id}`));
  } catch (e) {
    if (e instanceof GpuError && e.code === "NOT_FOUND") return null;
    throw e;
  }
}

export async function colabAcquire(spec: string, o: AcquireOptions): Promise<Session> {
  const key = parseSpecId(spec);
  // Resolve the login first, so a missing one is not recorded as a session.
  await login();
  // The same two IDs for every attempt: that is what makes a repeat rejoin
  // Google's queue instead of asking for a second runtime.
  const requestId = crypto.randomUUID();
  const runtimeId = `gpu-${crypto.randomUUID()}`;
  const draft = colabSession({ name: `runtimes/${runtimeId}`, runtimeSpec: key });
  const base: Session = { ...draft, label: o.name, status: "provisioning", meta: { ...draft.meta, offer: `colab:${spec}`, request_id: requestId } };
  o.onCreated(base);

  const runtime = await createRuntime(key, runtimeId, requestId, o);
  const s: Session = { ...base, conn: connOf(runtime) };
  saveSession(s);
  o.log(`${s.id} assigned, starting command channel`);
  const limit = AbortSignal.any([o.signal, AbortSignal.timeout(Math.max(1000, o.deadline - Date.now()))]);
  let failure: unknown = "no answer";
  for (let attempt = 1; ; attempt++) {
    try {
      await ensureRunner(s, limit);
      return { ...s, status: "running" };
    } catch (e) {
      o.signal.throwIfAborted();
      if (!limit.aborted) failure = e;
      await sleep(backoff(attempt), limit).catch(() => {});
      o.signal.throwIfAborted();
      if (limit.aborted) throw new GpuError("TIMEOUT", `${s.id} was assigned but not reachable: ${message(failure)}`);
    }
  }
}

/**
 * Wait before asking for a runtime again: about 5 s, doubling up to 2 minutes.
 * Slow on purpose: Google blocks accounts that repeat this request quickly.
 */
export const createDelay = (attempt: number) => Math.min(backoff(attempt, 5000, Infinity), 120_000);
/** Tries when Google's side is failing, as opposed to full. After that the next offer is the better bet. */
const MAX_FAILING_TRIES = 3;

async function createRuntime(key: SpecKey, runtimeId: string, requestId: string, o: AcquireOptions): Promise<Runtime> {
  const get = () => api<Runtime>(`/runtimes/${runtimeId}`, { signal: o.signal });
  for (let attempt = 1; Date.now() < o.deadline; attempt++) {
    const left = () => o.deadline - Date.now();
    try {
      let op: any = await api(`/runtimes?runtimeId=${runtimeId}&requestId=${requestId}`, {
        method: "POST",
        json: { runtimeSpec: key },
        signal: o.signal,
        timeoutMs: Math.max(1000, Math.min(left(), 120_000)),
        // Only the slow loop here may repeat it.
        attempts: 1,
      });
      while (!op.done) {
        if (left() <= 0) throw new GpuError("TIMEOUT", "still queued");
        const started = Date.now();
        const wait = Math.max(1, Math.min(Math.floor(left() / 1000), 60));
        op = await api(`/${op.name}:wait?timeout=${wait}s`, { signal: o.signal, timeoutMs: (wait + 15) * 1000 });
        // The server may answer early; do not turn that into a busy loop.
        if (!op.done) await sleep(Math.min(2000 - (Date.now() - started), left()), o.signal);
      }
      if (op.error) throw statusError(op.error);
      return op.response?.connectionInfo ? op.response : await get();
    } catch (e) {
      o.signal.throwIfAborted();
      if (!(e instanceof GpuError)) throw e;
      // An earlier attempt already finished; the ID is ours.
      if (e.details.rpc === "ALREADY_EXISTS") return get();
      const { rpc, http } = e.details as { rpc?: string; http?: number };
      const full = e.code === "TIMEOUT" || rpc === "RESOURCE_EXHAUSTED" || http === 429;
      // No status at all means that there was no answer.
      const failing = rpc === "UNAVAILABLE" || (http ?? 0) >= 500 || (e.code === "PROVIDER" && rpc === undefined);
      if (!full && !(failing && attempt < MAX_FAILING_TRIES)) throw e;
      const delay = Math.max(createDelay(attempt), ((e.details.retry_after_sec as number) ?? 0) * 1000);
      // Another try would come too late, so leave the time to the next offer.
      if (delay >= left()) {
        if (e.code === "TIMEOUT") break;
        throw e;
      }
      o.log(`colab:${runtimeId} ${e.message}; repeating the same request in ${Math.round(delay / 1000)} s to keep our place`);
      await sleep(delay, o.signal);
    }
  }
  throw new GpuError("TIMEOUT", `Colab had no ${key.accelerator} for us within the wait time.`);
}

// ─── Runtime HTTP ──────────────────────────────────────────────────────────

/** A missing or expired token answers 404, so it is renewed well before it runs out. */
async function fresh(s: Session): Promise<ColabConn> {
  const c = s.conn as ColabConn;
  if (c.token && c.expires_at - Date.now() > 5 * 60_000) return c;
  const now = await colabLookup(s.id.slice(6));
  if (!now) throw new GpuError("NOT_FOUND", `${s.id} no longer exists; Colab reclaimed it.`);
  s.conn = now.conn;
  if (getSession(s.id)) saveSession(s);
  return s.conn;
}

async function runtimeFetch(s: Session, path: string, o: RequestOptions = {}): Promise<Response> {
  const c = await fresh(s);
  return request(c.url + path, {
    attempts: 6,
    timeoutMs: 120_000,
    ...o,
    headers: { ...o.headers, "x-colab-runtime-proxy-token": c.token },
  });
}

/** Runtime paths are absolute without the leading slash. */
const urlPath = (abs: string) => abs.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");

async function putFile(s: Session, path: string, bytes: Uint8Array, signal?: AbortSignal) {
  await contents(s, path, { method: "PUT", signal, json: { type: "file", format: "base64", content: Buffer.from(bytes).toString("base64") } });
}

async function contents(s: Session, path: string, o: RequestOptions) {
  const res = await runtimeFetch(s, `/api/contents/${urlPath(path)}`, o);
  if (!res.ok) throw new GpuError("TRANSFER", `Colab: ${o.method} ${path} answered HTTP ${res.status}`);
  await res.body?.cancel();
}

/** Bytes from `offset` on, or null when the file does not exist. */
async function readFrom(s: Session, path: string, offset: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  const res = await runtimeFetch(s, `/files/${urlPath(path)}`, { headers: { range: `bytes=${offset}-` }, signal });
  if (res.status === 404) return null;
  if (res.status === 416) return new Uint8Array();
  if (!res.ok) throw new GpuError("PROVIDER", `Colab: reading ${path} answered HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return res.status === 206 ? bytes : bytes.subarray(offset);
}

// ─── Command channel ───────────────────────────────────────────────────────

/** Last line of every uploaded script: without it the runner sees a half-written file. */
const END = "#gpu-cli:end";

/**
 * `flock` makes starting it twice harmless; `beat` shows that it is alive. A
 * script is new while it has no `.out`. The runner never deletes an uploaded
 * file: Jupyter answers 404 when one vanishes while it is still being saved.
 *
 * It ends after `idleSec` without a job. It takes `beat` away before its last look
 * for scripts, and `submit` looks for `beat` after uploading one, so a script that
 * arrives at that moment is seen by one of the two.
 */
export const runnerScript = (dir: string, idleSec: number) => `cd ${dir} || exit 1
exec 9>lock; flock -w 5 9 || exit 0
start_new() {
  found=1
  for f in job-*.sh; do
    id="\${f%.sh}"
    [ -e "$f" ] && [ ! -e "$id.out" ] && [ "$(tail -n 1 "$f")" = "${END}" ] || continue
    : > "$id.out"
    found=0
    (
      cd /content
      setsid bash "${dir}/$id.sh" > "${dir}/$id.out" 2> "${dir}/$id.err" < /dev/null
      echo $? > "${dir}/$id.exit.tmp"; mv -f "${dir}/$id.exit.tmp" "${dir}/$id.exit"
    ) 9>&- &
  done
  return $found
}
i=0
used=$(date +%s)
while :; do
  if [ $((i % 8)) = 0 ]; then
    now=$(date +%s)
    echo $now > beat.tmp && mv -f beat.tmp beat
    [ -z "$(jobs -rp)" ] || used=$now
    if [ $((now - used)) -ge ${idleSec} ]; then
      rm -f beat
      start_new || exit 0
      used=$now
    fi
  fi
  i=$((i + 1))
  start_new && used=$(date +%s)
  sleep 0.25
done
`;

async function ensureRunner(s: Session, signal?: AbortSignal) {
  if (await runnerAlive(s, signal)) return;
  // Raises NOT_FOUND here when the VM is gone, instead of failing obscurely below.
  if (getSession(s.id)?.status === "running" && !(await colabLookup(s.id.slice(6)))) {
    throw new GpuError("NOT_FOUND", `${s.id} no longer exists; Colab reclaimed it.`);
  }
  // The cell waits for the runner, which keeps the kernel busy (see the top). The
  // runner has a session of its own, so a kernel restart does not kill the jobs.
  await startCell(
    s,
    `import os, subprocess
os.makedirs(${JSON.stringify(DIR)}, exist_ok=True)
open(${JSON.stringify(`${DIR}/runner.sh`)}, "w").write(${JSON.stringify(runnerScript(DIR, IDLE_SEC))})
subprocess.run(["bash", ${JSON.stringify(`${DIR}/runner.sh`)}], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)`,
    signal,
  );
  for (let i = 0; i < 40; i++) {
    if (await runnerAlive(s, signal)) return;
    await sleep(500, signal);
  }
  throw new GpuError("PROVIDER", `${s.id}: the command runner did not start.`);
}

async function runnerAlive(s: Session, signal?: AbortSignal): Promise<boolean> {
  const res = await runtimeFetch(s, `/files/${urlPath(`${DIR}/beat`)}`, { signal });
  if (!res.ok) return false;
  const beat = Number(await res.text());
  // Compare against the server's own clock: ours may be off by minutes.
  const now = Date.parse(res.headers.get("date") ?? "") || Date.now();
  return beat > 0 && Math.abs(now / 1000 - beat) < 20;
}

/**
 * Connects to our own kernel, which the Jupyter session's fixed path finds again.
 * The user's kernels stay untouched.
 */
async function openKernel(s: Session, signal?: AbortSignal): Promise<WebSocket> {
  const c = await fresh(s);
  const res = await runtimeFetch(s, "/api/sessions", {
    method: "POST",
    json: { path: "gpu-cli", name: "gpu-cli", type: "notebook", kernel: { name: "python3" } },
    signal,
    attempts: 2,
  });
  if (!res.ok) throw new GpuError("PROVIDER", `Colab: starting a kernel answered HTTP ${res.status}`);
  const { id } = ((await res.json()) as { kernel: { id: string } }).kernel;
  const url = `${c.url.replace(/^http/, "ws")}/api/kernels/${id}/channels?session_id=${crypto.randomUUID()}&colab-runtime-proxy-token=${encodeURIComponent(c.token)}`;
  return new WebSocket(url, { headers: { "x-colab-runtime-proxy-token": c.token } } as any);
}

/** Starts Python in our kernel and returns once it runs, without waiting for it to end. */
async function startCell(s: Session, code: string, signal?: AbortSignal) {
  const ws = await openKernel(s, signal);
  await new Promise<void>((resolve, reject) => {
    const msg_id = crypto.randomUUID();
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      ws.close();
      error ? reject(error) : resolve();
    };
    const onAbort = () => finish(signal!.reason);
    const timer = setTimeout(() => finish(new GpuError("TIMEOUT", "Colab: kernel did not answer within 60s.")), 60_000);
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          channel: "shell",
          header: { msg_id, session: msg_id, username: "gpu-cli", date: new Date().toISOString(), msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code, silent: false, store_history: false, user_expressions: {}, allow_stdin: false, stop_on_error: true },
          buffers: [],
        }),
      );
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      const m = JSON.parse(ev.data);
      if (m.parent_header?.msg_id !== msg_id) return;
      if (m.header?.msg_type === "status" && m.content.execution_state === "busy") finish();
    };
    ws.onerror = () => finish(new GpuError("PROVIDER", "Colab: kernel connection failed."));
    ws.onclose = () => finish(new GpuError("PROVIDER", "Colab: kernel connection closed early."));
  });
}

/** Holds a kernel connection open until `signal` aborts, like a notebook left open in a browser tab. */
async function stayConnected(s: Session, signal: AbortSignal, log: (m: string) => void) {
  while (!signal.aborted) {
    try {
      const ws = await openKernel(s, signal);
      await new Promise<void>((done) => {
        // Notices a dead line, and keeps routers from dropping a silent one.
        const ping = setInterval(() => ws.readyState === WebSocket.OPEN && (ws as any).ping(), 30_000);
        const close = () => ws.close();
        signal.addEventListener("abort", close, { once: true });
        ws.onerror = close;
        ws.onclose = () => {
          clearInterval(ping);
          signal.removeEventListener("abort", close);
          done();
        };
        if (signal.aborted) close();
      });
      if (!signal.aborted) log("Colab connection dropped, reconnecting");
    } catch (e) {
      if (signal.aborted) return;
      log(`Colab connection failed: ${message(e)}`);
      if (e instanceof GpuError && e.code === "NOT_FOUND") return;
    }
    // Slow on purpose: Google blocks accounts that reconnect in a tight loop.
    await sleep(30_000, signal).catch(() => {});
  }
}

/** Most commands and transfers are over long before Colab's limit and need no connection. */
const CONNECT_AFTER_MS = 5 * 60_000;
const holds = new Map<string, { users: number; end: () => void }>();

/** Stays connected while something slow runs, and returns the function that ends it. Parallel users share one connection. */
function hold(s: Session): () => void {
  let h = holds.get(s.id);
  if (!h) {
    const over = new AbortController();
    const timer = setTimeout(() => void stayConnected(s, over.signal, () => {}), CONNECT_AFTER_MS);
    h = { users: 0, end: () => (clearTimeout(timer), over.abort()) };
    holds.set(s.id, h);
  }
  h.users++;
  return () => {
    if (--h.users > 0) return;
    h.end();
    holds.delete(s.id);
  };
}

async function submit(s: Session, script: string, signal?: AbortSignal): Promise<string> {
  await ensureRunner(s, signal);
  const id = `job-${crypto.randomUUID().slice(0, 8)}`;
  await putFile(s, `${DIR}/${id}.sh`, Buffer.from(`${script}\n${END}\n`), signal);
  // The runner may have ended for lack of work just before the upload.
  await ensureRunner(s, signal);
  lastUse.set(s.id, Date.now());
  return id;
}

const lastUse = new Map<string, number>();
/** Keeps the runner from ending during a long transfer, which it cannot see. */
async function keepInUse(s: Session) {
  if (Date.now() - (lastUse.get(s.id) ?? 0) < 5 * 60_000) return;
  lastUse.set(s.id, Date.now());
  await exec(s, ":").catch(() => {});
}

async function exec(s: Session, cmd: string, o: ExecOptions = {}): Promise<number> {
  const release = hold(s);
  try {
    return await execAndWait(s, cmd, o);
  } finally {
    release();
  }
}

async function execAndWait(s: Session, cmd: string, o: ExecOptions): Promise<number> {
  const id = await submit(s, o.timeoutSec ? `timeout -k 2 ${o.timeoutSec} bash -c ${sq(cmd)}` : cmd, o.signal);
  const base = `${DIR}/${id}`;
  const streams = [
    { path: `${base}.out`, offset: 0, sink: o.onStdout },
    { path: `${base}.err`, offset: 0, sink: o.onStderr },
  ];
  let delay = 250;
  for (let polls = 0; ; polls++) {
    // The exit code is read first: once it exists the output files are complete.
    const exit = await readFrom(s, `${base}.exit`, 0, o.signal);
    let quiet = true;
    for (const st of streams) {
      const bytes = await readFrom(s, st.path, st.offset, o.signal);
      if (!bytes?.length) continue;
      st.offset += bytes.length;
      st.sink?.(bytes);
      quiet = false;
    }
    if (exit?.length) {
      const remove = (ext: string) => contents(s, `${base}.${ext}`, { method: "DELETE", attempts: 1 });
      // Script first: one left behind without its .out would be run again.
      await remove("sh").then(() => Promise.all(["out", "err", "exit"].map(remove))).catch(() => {});
      return Number(Buffer.from(exit).toString().trim());
    }
    // A long silence can also mean that the VM or its runner died.
    if (polls % 30 === 29 && !(await runnerAlive(s, o.signal))) {
      await ensureRunner(s, o.signal);
      if (!(await readFrom(s, `${base}.sh`, 0, o.signal))) throw new GpuError("PROVIDER", `${s.id} was reset; the command is lost.`);
    }
    delay = quiet ? Math.min(delay * 1.4, 2000) : 250;
    await sleep(delay, o.signal);
  }
}

// ─── Provider ──────────────────────────────────────────────────────────────

const execOk = async (s: Session, cmd: string) => {
  const r = await capture((io) => exec(s, cmd, io));
  if (r.exitCode !== 0) throw new GpuError("TRANSFER", r.stderr.trim() || `Remote command exited ${r.exitCode}`);
  return r.stdout;
};

async function* readChunks(s: Session, path: string, offset: number, length: number): AsyncGenerator<Uint8Array> {
  for (let done = 0; done < length; ) {
    await keepInUse(s);
    const from = offset + done;
    const n = Math.min(CHUNK, length - done);
    const res = await runtimeFetch(s, `/files/${urlPath(path)}`, { headers: { range: `bytes=${from}-${from + n - 1}` }, timeoutMs: 600_000 });
    if (res.status !== 206 && !(res.status === 200 && from === 0)) {
      throw new GpuError("TRANSFER", `Colab: reading ${path} answered HTTP ${res.status}`);
    }
    // Passed on as it arrives, so an interrupted download keeps what it got.
    let got = 0;
    for await (const chunk of res.body ?? []) {
      const bytes = chunk.subarray(0, n - got);
      got += bytes.length;
      yield bytes;
      if (got === n) break;
    }
    if (!got) throw new GpuError("TRANSFER", `Colab: ${path} ended early`);
    done += got;
  }
}

async function uploadParts(s: Session, local: string, remote: string, sha256: string): Promise<string> {
  const file = Bun.file(local);
  // Named after the content, so a repeated upload finds the parts already there.
  const staging = `${DIR}/up-${sha256.slice(0, 24)}`;
  const count = Math.max(1, Math.ceil(file.size / CHUNK));
  const partName = (i: number) => `p${String(i).padStart(6, "0")}`;
  let failure: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const out = await execOk(s, `${uploadPrepCommand(remote, basename(local))}; mkdir -p ${staging}; cd ${staging}; stat -c '%n %s' p* 2>/dev/null || true`);
      const [target = "", , ...have] = out.trimEnd().split("\n");
      for (let i = 0; i < count; i++) {
        const bytes = await file.slice(i * CHUNK, (i + 1) * CHUNK).bytes();
        if (have.includes(`${partName(i)} ${bytes.length}`)) continue;
        await keepInUse(s);
        await contents(s, `${staging}/${partName(i)}`, {
          method: "PUT",
          timeoutMs: 600_000,
          json: { type: "file", format: "base64", content: Buffer.from(bytes).toString("base64") },
        });
      }
      await execOk(s, `cat ${staging}/p* > ${sq(`${target}.part`)}; rm -rf ${staging}; ${promoteCommand(`${target}.part`, target, sha256)}`);
      return target;
    } catch (e) {
      failure = e;
      if (e instanceof GpuError && (e.code === "AUTH" || e.code === "NOT_FOUND")) throw e;
      await Bun.sleep(1000 * attempt);
    }
  }
  throw new GpuError("TRANSFER", `Upload to ${s.id} failed: ${message(failure)}`);
}

export const colab: Provider = {
  exec,
  stayConnected,

  async execDetached(s, cmd): Promise<DetachedJob> {
    const job_id = await submit(s, `exec 2>&1\n${cmd}`);
    return { job_id, log: `${DIR}/${job_id}.out`, exit_file: `${DIR}/${job_id}.exit` };
  },

  stat: async (s, remote) => parseStat(remote, await capture((io) => exec(s, statCommand(remote), io))),

  async *readRange(s, path, offset, length) {
    const release = hold(s);
    try {
      yield* readChunks(s, path, offset, length);
    } finally {
      release();
    }
  },

  async upload(s, local, remote, sha256) {
    const release = hold(s);
    try {
      return await uploadParts(s, local, remote, sha256);
    } finally {
      release();
    }
  },

  async stop(s) {
    await api(`/runtimes/${s.id.slice(6)}?allowMissing=true`, { method: "DELETE" });
  },
};
