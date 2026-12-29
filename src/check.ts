// Git health check for project folders: is it a repo, is the working tree clean,
// and is every local commit on a remote? Checking is read-only; pushProject is
// the only thing here that writes.

import { $ } from "bun";
import { existsSync, readdirSync, statSync } from "fs";
import { dirname, join } from "path";

export interface UnpushedRef {
  ref: string;
  label: string;
  count: number;
}

export interface ProjectReport {
  name: string;
  isRepo: boolean;
  /** Refs with commits that are on no remote. Empty if there is no remote. */
  unpushed: UnpushedRef[];
  /** Human-readable problems; empty means committed and pushed. */
  issues: string[];
}

async function git(dir: string, args: string[]): Promise<string> {
  const result = await $`git -C ${dir} ${args}`
    .env({
      ...process.env,
      // Never fall through to a repo that happens to contain the dev root.
      GIT_CEILING_DIRECTORIES: dirname(dir),
      // Don't let `git status` take locks in repos that may be in use.
      GIT_OPTIONAL_LOCKS: "0",
      // Fail instead of waiting on a login prompt nobody can see.
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    })
    .nothrow()
    .quiet();
  if (result.exitCode !== 0) {
    const stderr = lines(result.stderr.toString());
    // A failed push opens with progress output; prefer the line with the reason.
    const message =
      stderr.find((l) => /^\s*!/.test(l)) ??
      stderr.find((l) => /^(fatal|error):/.test(l)) ??
      stderr[0];
    throw new Error(message?.trim() || `git ${args[0]} exited with ${result.exitCode}`);
  }
  return result.stdout.toString();
}

const lines = (s: string) => s.split(/\r?\n/).filter(Boolean);
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const describeRefs = (refs: UnpushedRef[]) =>
  refs.map((r) => `${r.label} (${r.count})`).join(", ");

async function workingTreeIssues(dir: string): Promise<string[]> {
  const entries = lines(await git(dir, ["status", "--porcelain", "--untracked-files=normal"]));
  const untracked = entries.filter((e) => e.startsWith("??")).length;
  const changed = entries.length - untracked;
  const parts: string[] = [];
  if (changed) parts.push(`${changed} changed`);
  if (untracked) parts.push(`${untracked} untracked`);
  return parts.length ? [`uncommitted: ${parts.join(", ")}`] : [];
}

async function findUnpushed(dir: string): Promise<{ unpushed: UnpushedRef[]; issues: string[] }> {
  const refs = lines(await git(dir, ["for-each-ref", "--format=%(refname)", "refs/heads"])).map(
    (ref) => ({ ref, label: ref.replace("refs/heads/", "") }),
  );
  // `branch --show-current` is empty only when HEAD is detached.
  if (!(await git(dir, ["branch", "--show-current"])).trim()) {
    refs.push({ ref: "HEAD", label: "detached HEAD" });
  }
  if (!refs.length) return { unpushed: [], issues: ["no commits"] };
  if (!(await git(dir, ["remote"])).trim()) return { unpushed: [], issues: ["no remote"] };

  // Compare against every remote-tracking ref rather than the branch's own
  // upstream, so branches without an upstream are covered too.
  const counts = await Promise.all(
    refs.map(async ({ ref, label }) => ({
      ref,
      label,
      count: Number(await git(dir, ["rev-list", "--count", ref, "--not", "--remotes"])),
    })),
  );
  const unpushed = counts.filter((b) => b.count > 0);
  return {
    unpushed,
    issues: unpushed.length ? [`unpushed: ${describeRefs(unpushed)}`] : [],
  };
}

export async function checkProject(root: string, name: string): Promise<ProjectReport> {
  const dir = join(root, name);
  if (!existsSync(join(dir, ".git"))) {
    return { name, isRepo: false, unpushed: [], issues: ["not a git repo"] };
  }
  try {
    const [tree, push] = await Promise.all([workingTreeIssues(dir), findUnpushed(dir)]);
    return { name, isRepo: true, unpushed: push.unpushed, issues: [...tree, ...push.issues] };
  } catch (err) {
    return { name, isRepo: true, unpushed: [], issues: [`check failed: ${errorMessage(err)}`] };
  }
}

async function pushBranch(dir: string, ref: string) {
  if (ref === "HEAD") throw new Error("not on a branch");
  const format = "--format=%(push:remotename)%09%(upstream)";
  const [configured, upstream] = (await git(dir, ["for-each-ref", format, ref])).trimEnd().split("\t");
  const remotes = lines(await git(dir, ["remote"]));
  const remote = [configured, "origin"].find((r) => remotes.includes(r)) ??
    (remotes.length === 1 ? remotes[0] : undefined);
  if (!remote) throw new Error(`no push remote configured (have: ${remotes.join(", ")})`);

  // Always push to the branch of the same name, never to the upstream's name: a
  // branch made with `checkout -b feature origin/main` tracks main.
  const setUpstream = upstream ? [] : ["--set-upstream"];
  await git(dir, ["push", ...setUpstream, remote, `${ref}:${ref}`]);
}

export interface PushResult {
  pushed: UnpushedRef[];
  failed: { label: string; error: string }[];
}

/** Pushes every unpushed branch in `report`, without ever forcing. */
export async function pushProject(root: string, report: ProjectReport): Promise<PushResult> {
  const result: PushResult = { pushed: [], failed: [] };
  for (const branch of report.unpushed) {
    try {
      await pushBranch(join(root, report.name), branch.ref);
      result.pushed.push(branch);
    } catch (err) {
      result.failed.push({ label: branch.label, error: errorMessage(err) });
    }
  }
  return result;
}

/** Checks every direct subfolder of `root`, sorted by name. */
export async function checkProjects(root: string): Promise<ProjectReport[]> {
  const names = readdirSync(root)
    .filter((name) => statSync(join(root, name), { throwIfNoEntry: false })?.isDirectory())
    .sort((a, b) => a.localeCompare(b));
  return Promise.all(names.map((name) => checkProject(root, name)));
}
