// Downloads for every provider: resumable `.part` files, parallel segments,
// SHA-256 verification, and an atomic rename at the end.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { open } from "fs/promises";
import { dirname, join, posix, resolve } from "path";

import { GpuError, message } from "./errors";
import { backoff } from "./http";
import type { Provider, RemoteFile, Session } from "./types";

export async function sha256File(path: string): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) h.update(chunk);
  return h.digest("hex");
}

const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0);

export async function download(p: Provider, s: Session, remote: string, localPath: string, parallel: number) {
  const src = await p.stat(s, remote);
  const intoDir = /[\\/]$/.test(localPath) || (existsSync(localPath) && statSync(localPath).isDirectory());
  const dest = resolve(intoDir ? join(localPath, posix.basename(src.path.replaceAll("\\", "/"))) : localPath);
  mkdirSync(dirname(dest), { recursive: true });

  let resumed = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    // Small files are not worth several connections.
    const n = src.size < 8 * 1024 * 1024 ? 1 : parallel;
    const got = await fetchParts(p, s, src, dest, n);
    if (attempt === 1) resumed = got.resumed;
    if ((await sha256File(`${dest}.part`)) === src.sha256) {
      renameSync(`${dest}.part`, dest);
      rmSync(`${dest}.part.json`, { force: true });
      return { path: dest, remote: src.path, bytes: src.size, sha256: src.sha256, resumed_bytes: resumed };
    }
    discard(dest);
  }
  throw new GpuError("TRANSFER", `${remote}: SHA-256 still differs after a clean retry. Is the file being written to?`);
}

function discard(dest: string) {
  for (let i = 0; i < 64; i++) rmSync(`${dest}.part.${i}`, { force: true });
  rmSync(`${dest}.part`, { force: true });
  rmSync(`${dest}.part.json`, { force: true });
}

/** Leaves the complete, unverified content in `<dest>.part`. */
async function fetchParts(p: Provider, s: Session, src: RemoteFile, dest: string, n: number) {
  // Partial data is only reusable for the very same content and split.
  const plan = JSON.stringify({ sha256: src.sha256, size: src.size, segments: n });
  const planFile = `${dest}.part.json`;
  if (!existsSync(planFile) || readFileSync(planFile, "utf8") !== plan) {
    discard(dest);
    writeFileSync(planFile, plan);
  }
  const step = Math.ceil(src.size / n) || 1;
  const segments = Array.from({ length: n }, (_, i) => ({
    file: n === 1 ? `${dest}.part` : `${dest}.part.${i}`,
    offset: i * step,
    length: Math.max(0, Math.min(step, src.size - i * step)),
  }));
  const resumed = segments.reduce((sum, g) => sum + sizeOf(g.file), 0);

  if (n === 1 && resumed === 0 && src.size > 0 && p.fetchWhole) {
    // If this breaks off, the ranged loop below continues from what arrived.
    await p.fetchWhole(s, src.path, `${dest}.part`).catch(() => {});
  }
  const results = await Promise.allSettled(segments.map((g) => fetchSegment(p, s, src.path, g)));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;

  if (n > 1) {
    const whole = `${dest}.part`;
    rmSync(whole, { force: true });
    writeFileSync(whole, "");
    const out = await open(whole, "a");
    try {
      for (const g of segments) for await (const chunk of Bun.file(g.file).stream()) await out.write(chunk);
    } finally {
      await out.close();
    }
    for (const g of segments) rmSync(g.file, { force: true });
  }
  return { resumed };
}

async function fetchSegment(p: Provider, s: Session, path: string, g: { file: string; offset: number; length: number }) {
  if (sizeOf(g.file) > g.length) rmSync(g.file);
  appendFileSync(g.file, "");
  for (let stalls = 0; ; ) {
    const have = sizeOf(g.file);
    if (have === g.length) return;
    let failure: unknown = "connection closed early";
    const out = await open(g.file, "a");
    try {
      let left = g.length - have;
      for await (const chunk of p.readRange(s, path, g.offset + have, left)) {
        const useful = chunk.subarray(0, left);
        await out.write(useful);
        left -= useful.length;
      }
    } catch (e) {
      failure = e;
    } finally {
      await out.close();
    }
    if (sizeOf(g.file) === g.length) return;
    stalls = sizeOf(g.file) > have ? 0 : stalls + 1;
    if (stalls >= 5) {
      throw new GpuError("TRANSFER", `Download stalled: ${message(failure)}. Run the same command again to resume.`);
    }
    await Bun.sleep(backoff(stalls + 1));
  }
}
