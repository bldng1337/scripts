import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { findProfileDirs, pruneIncremental, targetDirsOf } from "./sweep";

const root = mkdtempSync(join(tmpdir(), "dev-sweep-test-"));
const target = join(root, "app", "target");
const debug = join(target, "debug");
const android = join(target, "x86_64-linux-android", "debug");
const options = { days: 14, incrementalDays: 3, dryRun: false };

function profile(dir: string) {
  for (const name of [".fingerprint", "deps", "incremental"]) {
    mkdirSync(join(dir, name), { recursive: true });
  }
}

function cache(profileDir: string, name: string, ageInDays: number) {
  const dir = join(profileDir, "incremental", name);
  mkdirSync(dir);
  writeFileSync(join(dir, "data.bin"), "x".repeat(100));
  const time = new Date(Date.now() - ageInDays * 24 * 60 * 60 * 1000);
  utimesSync(dir, time, time);
  return dir;
}

beforeAll(() => {
  profile(debug);
  profile(android);
  profile(join(root, "app", "node_modules", "dep", "target", "debug"));
  mkdirSync(join(root, "app", "src", "deps"), { recursive: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("finds profile folders and their outermost target folder", async () => {
  const profiles = await findProfileDirs(root);
  expect(profiles.sort()).toEqual([debug, android].sort());
  expect(targetDirsOf(profiles)).toEqual([target]);
});

test("prunes caches older than the last build, and keeps the rest", async () => {
  const current = cache(debug, "app-current", 5);
  const recent = cache(debug, "app-recent", 7);
  const stale = cache(debug, "app-stale", 9);

  expect(await pruneIncremental(debug, { ...options, dryRun: true })).toBe(100);
  expect(existsSync(stale)).toBe(true);

  expect(await pruneIncremental(debug, options)).toBe(100);
  expect([current, recent, stale].map(existsSync)).toEqual([true, true, false]);
});

test("prunes every cache of a project that is no longer built", async () => {
  const abandoned = cache(android, "app-abandoned", 20);
  expect(await pruneIncremental(android, options)).toBe(100);
  expect(existsSync(abandoned)).toBe(false);
});
