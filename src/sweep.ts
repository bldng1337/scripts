// Cleans stale Cargo build output under the dev root. cargo-sweep removes
// dependencies no build has used for a while, but skips incremental caches,
// which Cargo never cleans up either, so those are pruned here.

import { $ } from "bun";
import type { Dirent } from "fs";
import { mkdtempSync, rmSync } from "fs";
import { readdir, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, sep } from "path";

const DAY_MS = 24 * 60 * 60 * 1000;
const SKIPPED_DIRS = new Set([".git", "node_modules", ".venv"]);

export interface SweepOptions {
  /** Remove dependencies no build has used for this many days. */
  days: number;
  /** Remove incremental caches this many days older than the newest one. */
  incrementalDays: number;
  dryRun: boolean;
}

export interface SweepReport {
  targetDir: string;
  /** cargo-sweep's own summary line. */
  dependencies: string;
  incrementalBytes: number;
  errors: string[];
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function subdirectories(dir: string): Promise<Dirent[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && !e.isSymbolicLink());
}

/** Finds Cargo's profile folders (target/debug, target/<triple>/release, …). */
export async function findProfileDirs(root: string): Promise<string[]> {
  const dirs = await subdirectories(root);
  const names = new Set(dirs.map((d) => d.name));
  if (names.has(".fingerprint") && names.has("deps")) return [root];
  const nested = await Promise.all(
    dirs.filter((d) => !SKIPPED_DIRS.has(d.name)).map((d) => findProfileDirs(join(root, d.name))),
  );
  return nested.flat();
}

/** Parents of the profile folders, without those nested inside another one. */
export function targetDirsOf(profileDirs: string[]): string[] {
  const parents = [...new Set(profileDirs.map((d) => dirname(d)))];
  return parents.filter((p) => !parents.some((other) => p.startsWith(other + sep)));
}

async function sizeOf(dir: string): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true });
  const sizes = await Promise.all(
    entries.map((e) => {
      const path = join(dir, e.name);
      return e.isDirectory() ? sizeOf(path) : stat(path).then((s) => s.size);
    }),
  );
  return sizes.reduce((a, b) => a + b, 0);
}

/** Returns the number of bytes removed, or that would be on a dry run. */
export async function pruneIncremental(
  profileDir: string,
  { days, incrementalDays, dryRun }: SweepOptions,
): Promise<number> {
  const root = join(profileDir, "incremental");
  const caches = await Promise.all(
    (await subdirectories(root)).map(async (d) => {
      const path = join(root, d.name);
      return { path, usedAt: (await stat(path)).mtimeMs };
    }),
  );
  const newest = Math.max(0, ...caches.map((c) => c.usedAt));
  const cutoff = Math.max(newest - incrementalDays * DAY_MS, Date.now() - days * DAY_MS);

  let removed = 0;
  for (const { path, usedAt } of caches) {
    if (usedAt >= cutoff) continue;
    const size = await sizeOf(path);
    if (!dryRun) await rm(path, { recursive: true });
    removed += size;
  }
  return removed;
}

async function sweepDependencies(targetDir: string, anchor: string, options: SweepOptions) {
  const args = ["sweep", "--time", String(options.days), ...(options.dryRun ? ["--dry-run"] : [])];
  const result = await $`cargo ${args} ${anchor}`
    .env({ ...process.env, CARGO_TARGET_DIR: targetDir })
    .nothrow()
    .quiet();
  const output = (result.stdout.toString() + result.stderr.toString()).trim();
  if (result.exitCode !== 0) throw new Error(output || `cargo sweep exited with ${result.exitCode}`);
  const summary = output.split(/\r?\n/).findLast((l) => /clean/i.test(l)) ?? "";
  return summary.replace(/^\[INFO\]\s*/, "").replace(/\s*from ".*"$/, "");
}

/** True while any Cargo build runs; sweeping could delete files it needs. */
export async function isCargoRunning(): Promise<boolean> {
  const processes = await $`tasklist /FO CSV /NH`.quiet().text();
  return /^"(cargo|rustc)\.exe"/im.test(processes);
}

export async function sweepAll(root: string, options: SweepOptions): Promise<SweepReport[]> {
  const profileDirs = await findProfileDirs(root);

  // cargo-sweep only takes a project, not a target folder. An empty project
  // plus CARGO_TARGET_DIR also covers target folders that have no project next
  // to them, like the ones Flutter plugins build into.
  const anchor = mkdtempSync(join(tmpdir(), "dev-sweep-"));
  try {
    await Bun.write(
      join(anchor, "Cargo.toml"),
      '[package]\nname = "sweep-anchor"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n',
    );
    await Bun.write(join(anchor, "src", "lib.rs"), "");

    const reports: SweepReport[] = [];
    for (const targetDir of targetDirsOf(profileDirs)) {
      const report: SweepReport = { targetDir, dependencies: "", incrementalBytes: 0, errors: [] };
      try {
        report.dependencies = await sweepDependencies(targetDir, anchor, options);
      } catch (err) {
        report.errors.push(errorMessage(err));
      }
      for (const profileDir of profileDirs.filter((d) => d.startsWith(targetDir + sep))) {
        try {
          report.incrementalBytes += await pruneIncremental(profileDir, options);
        } catch (err) {
          report.errors.push(errorMessage(err));
        }
      }
      reports.push(report);
    }
    return reports;
  } finally {
    rmSync(anchor, { recursive: true, force: true });
  }
}
