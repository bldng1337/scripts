#!/usr/bin/env bun
// dev — lightweight project management tool (init / clone / fork / check / sweep under DEV_ROOT).

import { $ } from "bun";
import { existsSync } from "fs";
import { basename, join, relative } from "path";

import { checkProject, checkProjects, describeRefs, pushProject } from "./check";
import { config } from "./config";
import { resolveUser, withUser } from "./gh";
import { isCargoRunning, sweepAll } from "./sweep";
import { c, die, log, parseArgs, parseGithubSlug, success, warn } from "./utils";

const { dev_root: DEV_ROOT, default_user: DEFAULT_USER } = config;

function usage(): never {
  console.log(`
${c.bold("dev")} — lightweight project management tool

${c.bold("Usage:")}
  dev init <name> [--local] [--public] [--user <github-username>]
  dev clone <url> [--user <github-username>]
  dev fork <url|owner/repo> [--user <github-username>]
  dev check [--push]
  dev sweep [--dry-run] [--days <n>]

${c.bold("Commands:")}
  ${c.bold("init <name>")}     Initialise a new project under ${DEV_ROOT}\\<name>
    --local          Skip GitHub; create a local-only git repo
    --public         Create the GitHub repo as public (default: private)
    --user <name>    Use a specific gh-authenticated account (default: ${DEFAULT_USER})

  ${c.bold("clone <url>")}     Clone a repo into ${DEV_ROOT}\\<repo_name>
    --user <name>    Use a specific gh-authenticated account (default: ${DEFAULT_USER})

  ${c.bold("fork <url>")}      Fork a GitHub repo to your account and clone the fork
                   into ${DEV_ROOT}\\<repo_name>. Adds the original repo as "upstream".
                   If the fork already exists it is reused. Forks of public
                   repos are public automatically.
    --user <name>    Account to fork under (default: ${DEFAULT_USER})

  ${c.bold("check")}           Check every folder in ${DEV_ROOT}: is it a git repo, does it
                   have uncommitted changes, are all branches pushed?
                   Works offline, against the last known state of the remotes.
                   Exits with 1 if any folder needs attention.
    --push           Push all unpushed commits on every branch first (never
                     forces, never commits). Branches without an upstream get one.

  ${c.bold("sweep")}           Delete stale Cargo build output in every project in ${DEV_ROOT}:
                   dependencies no build has used lately, and old incremental
                   caches. Does nothing while a Cargo build is running.
    --dry-run        Only show what would be deleted
    --days <n>       Keep what was used in the last n days (default: 14)

${c.bold("Examples:")}
  dev init my-app
  dev init my-app --public --user workaccount
  dev init my-app --local
  dev clone https://github.com/user/repo.git
  dev clone https://github.com/user/repo.git --user workaccount
  dev fork https://github.com/danReynolds/tailscale_dart
  dev fork danReynolds/tailscale_dart --user workaccount
  dev check
  dev check --push
  dev sweep --dry-run
`);
  process.exit(0);
}

// ─── Commands ──────────────────────────────────────────────────────────────

async function cmdInit(raw: string[]) {
  const { positional, flags, options } = parseArgs(raw, {
    flags: ["--local", "--public"],
    options: ["--user"],
  });

  if (!positional[0])
    die(
      "Missing project name.\n  Usage: dev init <name> [--local] [--public] [--user <name>]",
    );

  const name = positional[0];
  const isLocal = flags.has("--local");
  const isPublic = flags.has("--public");
  const username = options.get("user") ?? DEFAULT_USER;
  const projectPath = join(DEV_ROOT, name);

  if (existsSync(projectPath)) die(`Directory already exists: ${projectPath}`);

  // Resolve user identity (validates against gh auth + fetches email)
  const { name: gitName, email: gitEmail } = await resolveUser(username);
  success(`Using account: ${c.bold(gitName)} <${gitEmail}>`);

  // 1. Create directory
  log(`Creating ${projectPath}…`);
  await $`mkdir -p ${projectPath}`;
  success(`Directory created.`);

  // 2. Init git + set per-repo identity
  log(`Initialising git repository…`);
  await $`git -C ${projectPath} init`;
  await $`git -C ${projectPath} config user.name ${gitName}`;
  await $`git -C ${projectPath} config user.email ${gitEmail}`;
  success(`Git repo initialised. Identity: ${gitName} <${gitEmail}>`);

  // 3. Initial commit
  await Bun.write(join(projectPath, "README.md"), `# ${name}\n`);
  await $`git -C ${projectPath} add README.md`;
  await $`git -C ${projectPath} commit -m "chore: initial commit"`;
  success(`Initial commit created.`);

  if (isLocal) {
    success(`Local-only project ready at: ${projectPath}`);
    return;
  }

  // 4. Create GitHub repo as the correct user, then restore
  const visibility = isPublic ? "--public" : "--private";
  log(
    `Creating GitHub repo "${name}" as ${c.bold(username)} (${isPublic ? "public" : "private"})…`,
  );

  await withUser(username, async () => {
    const result =
      await $`gh repo create ${name} ${visibility} --source ${projectPath} --remote origin --push`.nothrow();
    if (result.exitCode !== 0) {
      die(`gh repo create failed:\n  ${result.stderr.toString().trim()}`);
    }
  });

  success(`GitHub repo created and pushed.`);
  success(`Project ready at: ${projectPath}`);
}

async function cmdClone(raw: string[]) {
  const { positional, options } = parseArgs(raw, { options: ["--user"] });

  if (!positional[0])
    die("Missing URL.\n  Usage: dev clone <url> [--user <name>]");

  const url = positional[0];
  const username = options.get("user") ?? DEFAULT_USER;
  const rawName = basename(url).replace(/\.git$/, "");
  if (!rawName) die(`Could not derive repo name from URL: ${url}`);

  const targetPath = join(DEV_ROOT, rawName);
  if (existsSync(targetPath)) die(`Directory already exists: ${targetPath}`);

  // Resolve identity
  const { name: gitName, email: gitEmail } = await resolveUser(username);
  success(`Using account: ${c.bold(gitName)} <${gitEmail}>`);

  log(`Cloning ${url} → ${targetPath}…`);

  const result = await $`git clone ${url} ${targetPath}`.nothrow();
  if (result.exitCode !== 0) {
    die(`git clone failed:\n  ${result.stderr.toString().trim()}`);
  }

  // Apply per-repo identity so commits go out under the right account
  await $`git -C ${targetPath} config user.name ${gitName}`;
  await $`git -C ${targetPath} config user.email ${gitEmail}`;
  success(`Identity set: ${gitName} <${gitEmail}>`);

  success(`Repository cloned to: ${targetPath}`);
}

async function cmdFork(raw: string[]) {
  const { positional, options } = parseArgs(raw, { options: ["--user"] });

  if (!positional[0])
    die("Missing URL.\n  Usage: dev fork <url|owner/repo> [--user <name>]");

  const slug = parseGithubSlug(positional[0]);
  if (!slug)
    die(
      `Could not parse a GitHub repo out of: ${positional[0]}\n` +
        `  Expected e.g. https://github.com/<owner>/<repo> or <owner>/<repo>`,
    );

  const { owner, repo } = slug;
  const username = options.get("user") ?? DEFAULT_USER;
  const targetPath = join(DEV_ROOT, repo);
  if (existsSync(targetPath)) die(`Directory already exists: ${targetPath}`);

  // Resolve identity
  const { name: gitName, email: gitEmail } = await resolveUser(username);
  success(`Using account: ${c.bold(gitName)} <${gitEmail}>`);

  // 1. Fork the repo as the target user, grab the fork's clone URL
  log(`Forking ${c.bold(`${owner}/${repo}`)} to ${c.bold(username)}…`);

  const forkUrl = await withUser(username, async () => {
    const forkResult = await $`gh repo fork ${owner}/${repo} --clone=false`
      .nothrow()
      .quiet();
    if (forkResult.exitCode !== 0) {
      die(`gh repo fork failed:\n  ${forkResult.stderr.toString().trim()}`);
    }
    if (forkResult.stdout.toString().includes("already exists")) {
      warn(`Fork already exists — reusing ${c.bold(`${username}/${repo}`)}`);
    } else {
      success(`Fork created: ${username}/${repo}`);
    }

    const viewResult =
      await $`gh repo view ${username}/${repo} --json url,visibility`
        .nothrow()
        .quiet();
    if (viewResult.exitCode === 0) {
      try {
        const info = JSON.parse(viewResult.stdout.toString());
        success(`Fork visibility: ${c.bold(info.visibility)}`);
        return info.url as string;
      } catch {
        // fall through to constructed URL
      }
    }
    return `https://github.com/${username}/${repo}.git`;
  });

  // 2. Clone the fork
  log(`Cloning ${forkUrl} → ${targetPath}…`);
  const cloneResult = await $`git clone ${forkUrl} ${targetPath}`.nothrow();
  if (cloneResult.exitCode !== 0) {
    die(`git clone failed:\n  ${cloneResult.stderr.toString().trim()}`);
  }

  // Apply per-repo identity so commits go out under the right account
  await $`git -C ${targetPath} config user.name ${gitName}`;
  await $`git -C ${targetPath} config user.email ${gitEmail}`;
  success(`Identity set: ${gitName} <${gitEmail}>`);

  // 3. Point "upstream" at the original repo for easy syncing
  if (owner !== username) {
    await $`git -C ${targetPath} remote add upstream https://github.com/${owner}/${repo}.git`
      .nothrow()
      .quiet();
    success(`Upstream remote added: ${c.bold(`${owner}/${repo}`)}`);
  }

  success(`Fork ready at: ${targetPath}`);
}

async function cmdCheck(raw: string[]) {
  const { positional, flags } = parseArgs(raw, { flags: ["--push"] });
  if (positional.length) die("Unexpected argument.\n  Usage: dev check [--push]");
  if (!existsSync(DEV_ROOT)) die(`dev_root does not exist: ${DEV_ROOT}`);

  let reports = await checkProjects(DEV_ROOT);

  if (flags.has("--push")) {
    const pending = reports.filter((r) => r.unpushed.length).length;
    log(pending ? `Pushing ${pending} project(s)…` : "Nothing to push.");
    reports = await Promise.all(
      reports.map(async (report) => {
        if (!report.unpushed.length) return report;
        const { pushed, failed } = await pushProject(DEV_ROOT, report);
        if (pushed.length) success(`${c.bold(report.name)} pushed: ${describeRefs(pushed)}`);
        for (const f of failed) warn(`${c.bold(report.name)} ${f.label} not pushed: ${f.error}`);
        return checkProject(DEV_ROOT, report.name);
      }),
    );
    console.log();
  }

  const width = Math.max(0, ...reports.map((r) => r.name.length));

  for (const { name, isRepo, issues } of reports) {
    const mark = !issues.length ? c.green("✔") : isRepo ? c.yellow("⚠") : c.red("✖");
    const detail = issues.length ? issues.join(" · ") : c.dim("clean, pushed");
    console.log(`${mark} ${c.bold(name.padEnd(width))}  ${detail}`);
  }

  const flagged = reports.filter((r) => r.issues.length).length;
  console.log();
  if (flagged) {
    warn(`${flagged} of ${reports.length} folders need attention.`);
    process.exitCode = 1;
  } else {
    success(`All ${reports.length} folders are committed and pushed.`);
  }
}

async function cmdSweep(raw: string[]) {
  const { positional, flags, options } = parseArgs(raw, {
    flags: ["--dry-run"],
    options: ["--days"],
  });
  if (positional.length)
    die("Unexpected argument.\n  Usage: dev sweep [--dry-run] [--days <n>]");
  const days = Number(options.get("days") ?? 14);
  if (!Number.isInteger(days) || days < 1) die("--days must be a whole number of at least 1.");
  if (!existsSync(DEV_ROOT)) die(`dev_root does not exist: ${DEV_ROOT}`);

  const dryRun = flags.has("--dry-run");
  if (!dryRun && (await isCargoRunning())) {
    warn("A Cargo build is running, nothing was swept.");
    return;
  }

  const reports = await sweepAll(DEV_ROOT, { days, incrementalDays: 3, dryRun });
  for (const { targetDir, dependencies, incrementalBytes, errors } of reports) {
    const incremental = `${(incrementalBytes / 1024 ** 3).toFixed(2)} GiB incremental`;
    console.log(`${c.bold(relative(DEV_ROOT, targetDir))}  ${dependencies} · ${incremental}`);
    for (const error of errors) warn(error);
  }
  if (reports.some((r) => r.errors.length)) process.exitCode = 1;
  else success(`${dryRun ? "Checked" : "Swept"} ${reports.length} target folders.`);
}

// ─── Entry point ───────────────────────────────────────────────────────────

const [, , command, ...rest] = process.argv;

if (!command || command === "--help" || command === "-h") usage();

switch (command) {
  case "init":
    await cmdInit(rest);
    break;
  case "clone":
    await cmdClone(rest);
    break;
  case "fork":
    await cmdFork(rest);
    break;
  case "check":
    await cmdCheck(rest);
    break;
  case "sweep":
    await cmdSweep(rest);
    break;
  default:
    die(`Unknown command: "${command}"\nRun \`dev --help\` for usage.`);
}
