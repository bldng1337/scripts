// File access for watch scripts: download() keeps local copies up to date in the
// background, media() stores images and such for the web UI.

import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "fs";
import { extname, isAbsolute, join, relative, resolve } from "path";

import { db, STATE_DIR } from "./db";
import { asGpuError, message } from "./errors";
import { sleep } from "./http";
import { providers } from "./lifecycle";
import { capture, shPath } from "./proc";
import { download as fetchFile } from "./transfer";
import type { Session } from "./types";

export const MEDIA_DIR = join(STATE_DIR, "media");
/** Only types a browser shows without running anything: the files come from rented machines. */
export const MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
};
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;

type Copy = { remote: string; path: string; bytes: number } | { remote: string; error: string };

/** Changes whenever the file does, without reading all of it. Null when there is no such file. */
async function versionOf(s: Session, remote: string, signal: AbortSignal): Promise<string | null> {
  if (s.provider === "local") {
    const st = statSync(remote, { throwIfNoEntry: false });
    return st ? `${st.size} ${Math.floor(st.mtimeMs)}` : null;
  }
  const r = await capture((io) => providers[s.provider].exec(s, `f=${shPath(remote)}; [ -e "$f" ] || exit 44; stat -L -c '%s %Y' "$f"`, io), { timeoutSec: 30, signal });
  if (r.exitCode === 44) return null;
  if (r.exitCode !== 0) throw new Error(`could not check ${remote}: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  return r.stdout.trim();
}

export function watchFiles(s: Session, signal: AbortSignal, log: (m: string) => void) {
  const copies = new Map<string, Copy>();
  const waiting = new Set<string>();
  let queue = Promise.resolve();

  async function copy(remote: string, local: string): Promise<Copy> {
    const version = await versionOf(s, remote, signal);
    if (version === null) return { remote, error: "no such file" };
    const last = db()
      .query<{ path: string; version: string }, [string, string, string]>("SELECT path, version FROM downloads WHERE session_id = ? AND remote = ? AND local = ?")
      .get(s.id, remote, local);
    if (last?.version === version && existsSync(last.path)) return { remote, path: last.path, bytes: statSync(last.path).size };
    const r = await fetchFile(providers[s.provider], s, remote, local, 4);
    db().query("INSERT OR REPLACE INTO downloads VALUES (?, ?, ?, ?, ?)").run(s.id, remote, local, r.path, version);
    log(`downloaded ${remote} to ${r.path}`);
    return { remote, path: r.path, bytes: r.bytes };
  }

  function download(remote: string, to: string) {
    const cwd = process.cwd();
    // Names may come from the rented machine, which must not pick where we write.
    const inside = relative(cwd, resolve(cwd, to));
    if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`download() writes only below the folder of the watch, not to ${to}`);
    const local = resolve(cwd, to) + (/[\\/]$/.test(to) ? "/" : "");
    const key = `${remote}\n${local}`;
    // One that is still waiting will see the newest version anyway.
    if (waiting.has(key)) return;
    waiting.add(key);
    queue = queue.then(async () => {
      waiting.delete(key);
      const result = await copy(remote, local).catch((e): Copy => ({ remote, error: message(e) }));
      const before = copies.get(key);
      copies.set(key, result);
      if ("error" in result && !(before && "error" in before && before.error === result.error)) log(`download ${remote}: ${result.error}`);
    });
  }

  /** Waits for every download and reports the latest state of each. */
  async function settle(): Promise<Copy[]> {
    if (waiting.size) log("waiting for downloads");
    const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    await Promise.race([queue, aborted]);
    return [...copies.values()];
  }

  const loading = new Map<string, Promise<string | null>>();

  async function store(remote: string, ext: string): Promise<string | null> {
    const p = providers[s.provider];
    const src = await p.stat(s, remote);
    if (src.size > MEDIA_MAX_BYTES) throw new Error(`larger than ${MEDIA_MAX_BYTES / 1024 / 1024} MB`);
    const name = `${src.sha256}.${ext}`;
    if (!existsSync(join(MEDIA_DIR, name))) {
      mkdirSync(MEDIA_DIR, { recursive: true });
      const part = join(MEDIA_DIR, `tmp-${crypto.randomUUID()}`);
      const got = await fetchFile(p, s, remote, part, 1);
      // Replaced on the machine in between: the next tick picks up the new one.
      if (got.sha256 !== src.sha256) return rmSync(part, { force: true }), null;
      renameSync(part, join(MEDIA_DIR, name));
    }
    return `/media/${name}`;
  }

  /** Null when the file is missing or not here by `deadline`; a slow one is ready a tick later. */
  async function media(remote: string, deadline: number): Promise<string | null> {
    const ext = extname(remote).slice(1).toLowerCase();
    if (!Object.hasOwn(MEDIA_TYPES, ext)) throw new Error(`media() takes ${Object.keys(MEDIA_TYPES).join(", ")} files, not ${remote}`);
    let job = loading.get(remote);
    if (!job) {
      job = store(remote, ext)
        .catch((e) => {
          if (asGpuError(e).code !== "NOT_FOUND") log(`media ${remote}: ${message(e)}`);
          return null;
        })
        .finally(() => loading.delete(remote));
      loading.set(remote, job);
    }
    return Promise.race([job, sleep(Math.max(0, deadline - Date.now()), signal).then(() => null)]);
  }

  return { download, media, settle };
}
