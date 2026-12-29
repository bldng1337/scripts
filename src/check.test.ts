import { afterAll, beforeAll, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { checkProject, checkProjects, pushProject } from "./check";

const tmp = mkdtempSync(join(tmpdir(), "dev-check-test-"));
const root = join(tmp, "root");
const issues: Record<string, string[]> = {};

async function commit(dir: string, file: string) {
  writeFileSync(join(dir, file), file);
  await $`git -C ${dir} add ${file}`.quiet();
  await $`git -C ${dir} -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -m ${file}`.quiet();
}

async function repo(name: string, { push = true } = {}) {
  const dir = join(root, name);
  await $`git init -b main ${dir}`.quiet();
  await commit(dir, "a.txt");
  if (push) {
    const remote = join(tmp, `${name}.git`);
    await $`git init --bare ${remote}`.quiet();
    await $`git -C ${dir} remote add origin ${remote}`.quiet();
    await $`git -C ${dir} push -u origin main`.quiet();
  }
  return dir;
}

beforeAll(async () => {
  // The root is itself a repo: plain folders inside must not inherit it.
  await $`git init ${root}`.quiet();
  mkdirSync(join(root, "plain"));
  mkdirSync(join(root, "broken", ".git"), { recursive: true });
  writeFileSync(join(root, "file.txt"), "ignored");
  await $`git init ${join(root, "empty")}`.quiet();

  await repo("clean");
  await repo("local", { push: false });

  const dirty = await repo("dirty");
  writeFileSync(join(dirty, "a.txt"), "changed");
  writeFileSync(join(dirty, "new.txt"), "new");

  const ahead = await repo("ahead");
  await commit(ahead, "b.txt");
  await $`git -C ${ahead} checkout -b no-upstream`.quiet();
  await commit(ahead, "c.txt");
  await $`git -C ${ahead} checkout main`.quiet();

  const detached = await repo("detached");
  await $`git -C ${detached} checkout --detach`.quiet();
  await commit(detached, "b.txt");

  for (const r of await checkProjects(root)) issues[r.name] = r.issues;
}, 60_000);

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("committed and pushed repo has no issues", () => {
  expect(issues.clean).toEqual([]);
});

test("folders that are not usable repos are reported", () => {
  expect(issues.plain).toEqual(["not a git repo"]);
  expect(issues.broken[0]).toStartWith("check failed: ");
  expect(issues.empty).toEqual(["no commits"]);
  expect(issues).not.toHaveProperty("file.txt");
});

test("uncommitted changes are counted", () => {
  expect(issues.dirty).toEqual(["uncommitted: 1 changed, 1 untracked"]);
});

test("unpushed commits are found on any branch and on a detached HEAD", () => {
  expect(issues.ahead).toEqual(["unpushed: main (1), no-upstream (2)"]);
  expect(issues.detached).toEqual(["unpushed: detached HEAD (1)"]);
  expect(issues.local).toEqual(["no remote"]);
});

async function push(name: string) {
  const result = await pushProject(root, await checkProject(root, name));
  return { result, issues: (await checkProject(root, name)).issues };
}

test.concurrent("push sends every branch and gives new ones an upstream", async () => {
  const dir = await repo("push-ok");
  await commit(dir, "b.txt");
  await $`git -C ${dir} checkout -b feature`.quiet();
  await commit(dir, "c.txt");

  const { result, issues } = await push("push-ok");
  expect(result.pushed.map((b) => b.label).sort()).toEqual(["feature", "main"]);
  expect(result.failed).toEqual([]);
  expect(issues).toEqual([]);
  const upstream = await $`git -C ${dir} rev-parse --abbrev-ref feature@{upstream}`.text();
  expect(upstream.trim()).toBe("origin/feature");
}, 30_000);

test.concurrent("push never writes a branch to a differently named upstream", async () => {
  const dir = await repo("push-tracking");
  await $`git -C ${dir} checkout -b feature --track origin/main`.quiet();
  await commit(dir, "b.txt");

  expect((await push("push-tracking")).issues).toEqual([]);
  const remote = join(tmp, "push-tracking.git");
  expect((await $`git -C ${remote} rev-list --count main`.text()).trim()).toBe("1");
  expect((await $`git -C ${remote} rev-list --count feature`.text()).trim()).toBe("2");
}, 30_000);

test.concurrent("push reports rejected branches instead of forcing", async () => {
  const dir = await repo("push-diverged");
  const other = join(tmp, "other-clone");
  await $`git clone -b main ${join(tmp, "push-diverged.git")} ${other}`.quiet();
  await commit(other, "theirs.txt");
  await $`git -C ${other} push`.quiet();
  await commit(dir, "ours.txt");

  const { result, issues } = await push("push-diverged");
  expect(result.pushed).toEqual([]);
  expect(result.failed[0].error).toContain("rejected");
  expect(issues).toEqual(["unpushed: main (1)"]);
}, 30_000);

test.concurrent("push skips a detached HEAD", async () => {
  const dir = await repo("push-detached");
  await $`git -C ${dir} checkout --detach`.quiet();
  await commit(dir, "b.txt");
  expect((await push("push-detached")).result.failed).toEqual([
    { label: "detached HEAD", error: "not on a branch" },
  ]);
}, 30_000);
