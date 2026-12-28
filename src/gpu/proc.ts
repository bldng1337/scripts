// Child process helpers. stdin is never inherited, so nothing can block on a prompt.

import { existsSync } from "fs";
import { constants } from "os";
import { dirname, join } from "path";

import type { ExecOptions } from "./types";

/** Quotes a string as one POSIX shell word. */
export const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Quotes a remote path but still lets a leading ~ mean the home directory. */
export const shPath = (p: string) =>
  p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME"/${sq(p.slice(2))}` : sq(p);

export async function pump(
  stream: ReadableStream<Uint8Array>,
  sink?: (chunk: Uint8Array) => void,
): Promise<void> {
  for await (const chunk of stream) sink?.(chunk);
}

/** Runs to completion and returns the exit code (128+n for signals, like a shell). */
export async function run(
  argv: string[],
  opts: ExecOptions & { cwd?: string; env?: Record<string, string>; stdin?: AsyncIterable<Uint8Array> } = {},
): Promise<number> {
  opts.signal?.throwIfAborted();
  const p = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env && { ...process.env, ...opts.env },
    stdin: opts.stdin ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    // Own process group, so a timeout can take the shell's children with it.
    detached: process.platform !== "win32",
  });
  let timedOut = false;
  const stop = () => killTree(p.pid);
  const timer = opts.timeoutSec
    ? setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutSec * 1000)
    : undefined;
  opts.signal?.addEventListener("abort", stop, { once: true });
  if (opts.stdin) feed(p.stdin as Bun.FileSink, opts.stdin).catch(() => {}); // it exited; its code says why
  try {
    // A backgrounded grandchild can hold the pipes open for ever, so stop
    // reading shortly after the process itself has gone.
    const drained = Promise.all([pump(p.stdout, opts.onStdout), pump(p.stderr, opts.onStderr)]);
    drained.catch(() => {});
    await p.exited;
    await Promise.race([drained, Bun.sleep(1000)]);
    opts.signal?.throwIfAborted();
    return timedOut ? 124 : exitCodeOf(p);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", stop);
  }
}

async function feed(sink: Bun.FileSink, source: AsyncIterable<Uint8Array>) {
  for await (const chunk of source) {
    sink.write(chunk);
    await sink.flush();
  }
  await sink.end();
}

export function exitCodeOf(p: { exitCode: number | null; signalCode: string | number | null }): number {
  if (p.exitCode !== null) return p.exitCode;
  const signals: Record<string, number> = constants.signals;
  return 128 + (typeof p.signalCode === "number" ? p.signalCode : (signals[p.signalCode ?? ""] ?? 0));
}

function killTree(pid: number) {
  // Killing only the shell on Windows would leave its children running.
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/pid", String(pid), "/t", "/f"], { stdout: "ignore", stderr: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}

export interface Captured {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Adapts anything exec-shaped into captured text. */
export async function capture(fn: (o: ExecOptions) => Promise<number>, opts: ExecOptions = {}): Promise<Captured> {
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  const exitCode = await fn({ ...opts, onStdout: (c) => out.push(c), onStderr: (c) => err.push(c) });
  const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString("utf8");
  return { exitCode, stdout: text(out), stderr: text(err) };
}

/** Git for Windows' install folder, or null. */
export function gitRoot(): string | null {
  const git = Bun.which("git");
  if (process.platform !== "win32" || !git) return null;
  for (let d = dirname(git); d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, "bin", "bash.exe")) && existsSync(join(d, "usr"))) return d;
  }
  return null;
}

/**
 * This machine's POSIX shell, so that the same --cmd works on `local` and on
 * remote sessions; null means only cmd.exe is there. On Windows a bare `bash`
 * may be the WSL launcher, so only Git Bash is accepted.
 */
export function posixShell(): string | null {
  if (process.env.GPU_SHELL) return process.env.GPU_SHELL;
  if (process.platform !== "win32") return Bun.which("bash") ?? "/bin/sh";
  const root = gitRoot();
  return root && join(root, "bin", "bash.exe");
}

// $BASH, not the path we started: Git's bin/bash.exe is a native launcher too.
export const RUN_CMD = '"${BASH:-sh}" -c "$c"';

/**
 * How to run `cmd` in `shell`, optionally with a wrapper script around RUN_CMD.
 * The command travels in the environment because Git's bash.exe turns `\\` into
 * `\` in arguments it gets from native programs.
 */
export const shellCall = (shell: string, cmd: string, wrapper = `exec ${RUN_CMD}`) => ({
  argv: [shell, "-c", `c=$GPU_CMD; unset GPU_CMD; ${wrapper}`],
  env: { GPU_CMD: cmd },
});
