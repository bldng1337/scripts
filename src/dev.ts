#!/usr/bin/env bun
// dev — lightweight project management tool (init / clone / fork under DEV_ROOT).

import { $ } from "bun";
import { existsSync } from "fs";
import { basename, join } from "path";

import { config } from "./config";
import { resolveUser, withUser } from "./gh";
import { c, die, log, parseArgs, parseGithubSlug, success, warn } from "./utils";

const { dev_root: DEV_ROOT, default_user: DEFAULT_USER } = config;

function usage(): never {
  console.log(`
${c.bold("dev")} — lightweight project management tool

${c.bold("Usage:")}
  dev init <name> [--local] [--public] [--user <github-username>]
  dev clone <url> [--user <github-username>]
  dev fork <url|owner/repo> [--user <github-username>]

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

${c.bold("Examples:")}
  dev init my-app
  dev init my-app --public --user workaccount
  dev init my-app --local
  dev clone https://github.com/user/repo.git
  dev clone https://github.com/user/repo.git --user workaccount
  dev fork https://github.com/danReynolds/tailscale_dart
  dev fork danReynolds/tailscale_dart --user workaccount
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
  default:
    die(`Unknown command: "${command}"\nRun \`dev --help\` for usage.`);
}
