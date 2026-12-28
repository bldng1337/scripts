// Vast.ai: REST for the lifecycle, direct SSH for everything on the machine.

import { existsSync, mkdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join, resolve } from "path";

import { STATE_DIR } from "./db";
import { GpuError, message } from "./errors";
import { request, sleep, type RequestOptions } from "./http";
import { capture, run, shPath, sq } from "./proc";
import type { AcquireOptions, DetachedJob, ExecOptions, Provider, RemoteFile, Session, VastConn } from "./types";

const API = () => (process.env.VAST_API_URL || "https://console.vast.ai/api/v0").replace(/\/+$/, "");
const DEFAULT_IMAGE = "vastai/pytorch:@vastai-automatic-tag";
const JOBS = '"$HOME"/.gpu-cli/jobs';

export function vastKey(): string {
  const fromEnv = process.env.VAST_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  // The official vastai CLI's `set api-key` files.
  for (const p of [join(homedir(), ".config", "vastai", "vast_api_key"), join(homedir(), ".vast_api_key")]) {
    if (existsSync(p)) return readFileSync(p, "utf8").trim();
  }
  throw new GpuError("AUTH", "No Vast.ai key. Set VAST_API_KEY or run `vastai set api-key <key>`.");
}

async function api<T = any>(path: string, o: RequestOptions = {}): Promise<T> {
  const res = await request(API() + path, { ...o, headers: { authorization: `Bearer ${vastKey()}` } });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {}
  if (res.ok && body && body.success !== false) return body;
  const why = body?.msg || body?.error || text.slice(0, 300) || res.statusText;
  const code =
    res.status === 401 || res.status === 403 ? "AUTH"
    : /no_such_ask/.test(why) ? "UNAVAILABLE"
    : res.status === 404 || res.status === 410 ? "NOT_FOUND"
    : res.status === 429 ? "UNAVAILABLE"
    : "PROVIDER";
  throw new GpuError(code, `Vast.ai: ${why}`, { http_status: res.status });
}

// ─── Account and marketplace ───────────────────────────────────────────────

/** Spendable funds. `balance` is always 0 on renter accounts; `credit` is the real figure. */
export async function vastCredit(): Promise<number> {
  const user = await api<{ credit?: number }>("/users/current/");
  if (typeof user.credit !== "number") throw new GpuError("PROVIDER", "Vast.ai: account response has no `credit`.");
  return user.credit;
}

export interface VastInstance {
  id: number;
  label: string | null;
  actual_status: string | null;
  status_msg: string | null;
  gpu_name: string;
  gpu_ram: number;
  num_gpus: number;
  dph_total: number;
  start_date: number | null;
  public_ipaddr?: string | null;
  ssh_host?: string | null;
  ssh_port?: number | null;
  ports?: Record<string, { HostPort: string }[]> | null;
}

export async function vastInstances(): Promise<VastInstance[]> {
  return (await api<{ instances: VastInstance[] }>("/instances/?owner=me")).instances ?? [];
}

async function vastInstance(id: string): Promise<VastInstance | null> {
  return (await api<{ instances: VastInstance | null }>(`/instances/${id}/?owner=me`)).instances ?? null;
}

export interface VastOffer {
  id: number;
  gpu_name: string;
  gpu_ram: number;
  dph_total: number;
  reliability2: number;
  disk_space: number;
  inet_down: number;
  geolocation: string | null;
  duration: number | null;
}

export async function vastOffers(filters: Record<string, unknown>, diskGb: number): Promise<VastOffer[]> {
  const body = {
    verified: { eq: true },
    external: { eq: false },
    rentable: { eq: true },
    rented: { eq: false },
    num_gpus: { eq: 1 },
    direct_port_count: { gte: 1 },
    ...filters,
    disk_space: { gte: diskGb },
    // Makes dph_total include the disk that will be rented.
    allocated_storage: diskGb,
    order: [["dph_total", "asc"]],
    type: "on-demand",
    limit: 100,
  };
  return (await api<{ offers: VastOffer[] }>("/bundles/", { method: "POST", json: body })).offers ?? [];
}

// ─── SSH ───────────────────────────────────────────────────────────────────

function identity(): string[] {
  const key = process.env.GPU_SSH_KEY;
  return key ? ["-i", key, "-o", "IdentitiesOnly=yes"] : [];
}

function publicKey(): string | null {
  const explicit = process.env.GPU_SSH_KEY;
  const candidates = explicit
    ? [`${explicit}.pub`]
    : ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].map((n) => join(homedir(), ".ssh", n));
  const found = candidates.find((p) => existsSync(p));
  return found ? readFileSync(found, "utf8").trim() : null;
}

function sshOptions(s: Session): string[] {
  // Vast reuses ip:port pairs across machines, so host keys are kept per
  // instance and the user's own known_hosts stays clean.
  const dir = join(STATE_DIR, "known_hosts");
  mkdirSync(dir, { recursive: true });
  const hosts = join(dir, s.id.replace(":", "-")).replaceAll("\\", "/");
  return [
    "-o", "StrictHostKeyChecking=no",
    "-o", `UserKnownHostsFile="${hosts}"`,
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
    "-o", "LogLevel=ERROR",
    ...identity(),
  ];
}

/**
 * Git's ssh.exe turns `\\` into `\` in arguments from native programs, so on
 * Windows a command with backslashes is sent encoded.
 */
const sshCommand = (cmd: string) =>
  process.platform === "win32" && cmd.includes("\\") ? `eval "$(echo ${Buffer.from(cmd).toString("base64")} | base64 -d)"` : cmd;

function ssh(s: Session, cmd: string, o: Parameters<typeof run>[1] = {}): Promise<number> {
  const c = s.conn as VastConn;
  return run(["ssh", ...sshOptions(s), "-T", "-p", String(c.port), `root@${c.host}`, sshCommand(cmd)], o);
}

/** Runs a control command that must succeed and returns its stdout. */
async function sshOk(s: Session, cmd: string, o: Parameters<typeof run>[1] = {}): Promise<string> {
  const r = await capture((io) => ssh(s, cmd, { ...o, ...io }));
  if (r.exitCode === 0) return r.stdout;
  if (r.exitCode === 255) throw new GpuError("PROVIDER", `ssh to ${s.id} failed: ${r.stderr.trim()}`);
  throw new GpuError("FAILED", r.stderr.trim() || `Remote command exited ${r.exitCode}`, { exit_code: r.exitCode });
}

/** Runs scp from the local file's own folder: a `C:\…` argument would parse as host "C". */
async function scp(s: Session, cwd: string, from: string, to: string) {
  const c = s.conn as VastConn;
  const r = await capture((io) => run(["scp", "-q", ...sshOptions(s), "-P", String(c.port), from, to], { ...io, cwd }));
  if (r.exitCode !== 0) throw new GpuError("TRANSFER", `scp exited ${r.exitCode}: ${r.stderr.trim()}`);
}

const scpHost = (c: VastConn) => `root@${c.host.includes(":") ? `[${c.host}]` : c.host}`;

function directConn(i: VastInstance): VastConn | null {
  const port = i.ports?.["22/tcp"]?.[0]?.HostPort;
  return i.public_ipaddr && port ? { host: i.public_ipaddr.trim(), port: Number(port) } : null;
}

const proxyConn = (i: VastInstance): VastConn | null =>
  i.ssh_host && i.ssh_port ? { host: i.ssh_host, port: i.ssh_port } : null;

// ─── Lifecycle ─────────────────────────────────────────────────────────────

export function vastSession(i: VastInstance): Session {
  return {
    id: `vast:${i.id}`,
    provider: "vast",
    label: i.label,
    status: i.actual_status ?? "provisioning",
    conn: directConn(i) ?? proxyConn(i) ?? {},
    meta: { gpu: i.gpu_name, vram_gb: Math.round(i.gpu_ram / 1024), num_gpus: i.num_gpus, dph_total: i.dph_total },
    created_at: i.start_date ? Math.round(i.start_date * 1000) : Date.now(),
    stopped_at: null,
  };
}

export async function vastLookup(id: string): Promise<Session | null> {
  const i = await vastInstance(id);
  return i && vastSession(i);
}

async function createInstance(offerId: string, o: AcquireOptions): Promise<number> {
  const before = new Set((await vastInstances()).map((i) => i.id));
  try {
    const res = await api<{ new_contract: number }>(`/asks/${offerId}/`, {
      method: "PUT",
      // Not idempotent: a blind repeat could rent twice.
      attempts: 1,
      timeoutMs: 60_000,
      json: {
        client_id: "me",
        image: o.image ?? DEFAULT_IMAGE,
        disk: o.diskGb,
        label: o.name,
        env: {},
        runtype: "ssh_direc ssh_proxy",
        cancel_unavail: true,
      },
    });
    return res.new_contract;
  } catch (e) {
    // Vast answered and refused, so nothing was rented.
    if (e instanceof GpuError && Number(e.details.http_status) < 500) throw e;
    // No usable answer: look for an instance that appeared anyway and adopt it.
    await Bun.sleep(3000);
    const orphan = (await vastInstances()).find((i) => !before.has(i.id) && i.label === o.name);
    if (orphan) return orphan.id;
    throw e;
  }
}

export async function vastAcquire(offerId: string, o: AcquireOptions): Promise<Session> {
  const key = publicKey();
  if (!key) throw new GpuError("AUTH", "No SSH public key in ~/.ssh. Create one with `ssh-keygen -t ed25519`, or set GPU_SSH_KEY.");
  o.signal.throwIfAborted();
  const id = await createInstance(offerId, o);
  let s: Session = {
    id: `vast:${id}`,
    provider: "vast",
    label: o.name,
    status: "provisioning",
    conn: {},
    meta: { offer: `vast:${offerId}`, disk_gb: o.diskGb },
    created_at: Date.now(),
    stopped_at: null,
  };
  o.onCreated(s);

  let attached = false;
  let runningSince = 0;
  let last = "";
  let sshError = "";
  while (Date.now() < o.deadline) {
    o.signal.throwIfAborted();
    if (!attached) {
      // Works even when the key was never registered with the account.
      attached = await api(`/instances/${id}/ssh/`, { method: "POST", json: { ssh_key: key } }).then(
        () => true,
        (e) => /already|exist|associated/i.test(message(e)),
      );
    }
    const i = await vastInstance(String(id));
    if (!i) throw new GpuError("UNAVAILABLE", `Vast.ai instance ${id} disappeared while starting.`);
    // status_msg can be a whole build log; its last line is the news.
    const note = i.status_msg?.trim().split("\n").at(-1)?.slice(0, 200);
    const status = `${i.actual_status ?? "provisioning"}${note ? `: ${note}` : ""}`;
    if (status !== last) o.log(`vast:${id} ${(last = status)}`);
    if (i.actual_status === "exited" || i.actual_status === "offline") {
      throw new GpuError("UNAVAILABLE", `Vast.ai instance ${id} went ${status}`);
    }
    if (i.actual_status === "running") {
      runningSince ||= Date.now();
      // Vast's proxy is the fallback for a direct port that never opens.
      const conns = [directConn(i), Date.now() - runningSince > 45_000 ? proxyConn(i) : null];
      for (const conn of conns.filter((c) => c !== null)) {
        s = { ...s, conn, meta: { ...s.meta, ...vastSession(i).meta } };
        const probe = await capture((io) => ssh(s, "true", { ...io, timeoutSec: 25, signal: o.signal }));
        if (probe.exitCode === 0) return { ...s, status: "running" };
        const why = probe.stderr.trim();
        if (why !== sshError) o.log(`vast:${id} ssh not ready: ${(sshError = why)}`);
      }
    }
    await sleep(Math.min(5000, o.deadline - Date.now()), o.signal);
  }
  throw new GpuError("TIMEOUT", `vast:${id} not reachable in time (${last}${sshError ? `; ssh: ${sshError}` : ""}).`);
}

// ─── Provider ──────────────────────────────────────────────────────────────

export const vast: Provider = {
  async exec(s, cmd, o: ExecOptions = {}) {
    // `timeout` runs on the instance: killing the local ssh leaves the command going.
    const remote = o.timeoutSec ? `timeout -k 2 ${o.timeoutSec} bash -c ${sq(cmd)}` : cmd;
    return ssh(s, remote, { ...o, timeoutSec: o.timeoutSec && o.timeoutSec + 20 });
  },

  async execDetached(s, cmd): Promise<DetachedJob> {
    const job_id = crypto.randomUUID().slice(0, 8);
    const body = `bash -c ${sq(cmd)}; echo $? > "$0.exit"`;
    const out = await sshOk(
      s,
      `mkdir -p ${JOBS} && cd ${JOBS} && J="$PWD/${job_id}" && ` +
        `{ nohup setsid bash -c ${sq(`cd "$HOME"; ${body}`)} "$J" >"$J.log" 2>&1 </dev/null & } && echo "$J"`,
    );
    const base = out.trim();
    return { job_id, log: `${base}.log`, exit_file: `${base}.exit` };
  },

  async stat(s, remote): Promise<RemoteFile> {
    return parseStat(remote, await capture((io) => ssh(s, statCommand(remote), io)));
  },

  async *readRange(s, path, offset, length) {
    const c = s.conn as VastConn;
    const p = Bun.spawn(
      ["ssh", ...sshOptions(s), "-T", "-p", String(c.port), `root@${c.host}`, sshCommand(`tail -c +${offset + 1} ${sq(path)} | head -c ${length}`)],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true },
    );
    const err = new Response(p.stderr).text();
    try {
      yield* p.stdout;
      const code = await p.exited;
      if (code !== 0) throw new GpuError("TRANSFER", `ssh exited ${code}: ${(await err).trim()}`);
    } finally {
      p.kill();
    }
  },

  fetchWhole: (s, path, dest) =>
    scp(s, dirname(resolve(dest)), `${scpHost(s.conn)}:${path}`, `./${basename(dest)}`),

  async upload(s, local, remote, sha256) {
    const size = Bun.file(local).size;
    const prep = async () => {
      const out = await sshOk(s, uploadPrepCommand(remote, basename(local)));
      const [target, have] = out.trimEnd().split("\n");
      return { target: target!, part: `${target}.part`, have: Number(have) };
    };
    let failure: unknown;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const { target, part, have } = await prep();
        if (have > size) {
          await sshOk(s, `rm -f ${sq(part)}`);
          continue;
        }
        if (have === 0 && attempt === 1) {
          await scp(s, dirname(resolve(local)), `./${basename(local)}`, `${scpHost(s.conn)}:${part}`);
        } else if (have < size || size === 0) {
          // Picks up where an interrupted copy stopped; also covers images without an sftp server.
          // Streamed on purpose: Bun ignores the offset of a sliced file given directly as stdin.
          await sshOk(s, `cat >> ${sq(part)}`, { stdin: Bun.file(local).slice(have).stream() });
        }
        await sshOk(s, promoteCommand(part, target, sha256));
        return target;
      } catch (e) {
        failure = e;
        await Bun.sleep(1000 * attempt);
      }
    }
    throw new GpuError("TRANSFER", `Upload to ${s.id} failed: ${message(failure)}`);
  },

  async stop(s) {
    try {
      await api(`/instances/${s.id.slice(5)}/`, { method: "DELETE", json: {} });
    } catch (e) {
      const gone = e instanceof GpuError && (e.code === "NOT_FOUND" || /no.such|not.found/i.test(e.message));
      if (!gone) throw e;
    }
  },
};

// ─── Shell snippets shared with Colab ──────────────────────────────────────

/** Prints absolute path, size and SHA-256 of a regular file, one per line. */
export const statCommand = (remote: string) =>
  `f=${shPath(remote)}; [ -f "$f" ] || { echo "no such file: $f" >&2; exit 44; }; ` +
  `readlink -f "$f" && stat -L -c %s "$f" && sha256sum < "$f"`;

export function parseStat(remote: string, r: { exitCode: number; stdout: string; stderr: string }): RemoteFile {
  if (r.exitCode === 44) throw new GpuError("NOT_FOUND", `No such file on the session: ${remote} (directories: tar them first)`);
  const [path, size, sum] = r.stdout.trimEnd().split("\n");
  const sha256 = sum?.split(" ")[0];
  if (r.exitCode !== 0 || !path || !sha256) throw new GpuError("PROVIDER", `Could not stat ${remote}: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  return { path, size: Number(size), sha256 };
}

/** Resolves the upload target (a directory means "into it") and prints it with the size of any `.part`. */
export const uploadPrepCommand = (remote: string, name: string) =>
  `set -e; t=${shPath(remote)}; ` +
  (remote.endsWith("/") ? `mkdir -p "$t"; ` : "") +
  `if [ -d "$t" ]; then t="\${t%/}"/${sq(name)}; fi; ` +
  `mkdir -p "$(dirname "$t")"; t="$(cd "$(dirname "$t")" && pwd)/$(basename "$t")"; ` +
  `echo "$t"; stat -c %s "$t.part" 2>/dev/null || echo 0`;

/** Verifies the `.part` and moves it into place; drops it when it is corrupt. */
export const promoteCommand = (part: string, target: string, sha256: string) =>
  `h=$(sha256sum < ${sq(part)}); if [ "\${h%% *}" = ${sha256} ]; then mv -f ${sq(part)} ${sq(target)}; ` +
  `else rm -f ${sq(part)}; echo "checksum mismatch after upload" >&2; exit 1; fi`;
