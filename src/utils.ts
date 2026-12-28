// Shared utilities: terminal colours, logging, and generic parsing helpers.
// Everything here must stay script-agnostic so other tools in this repo can reuse it.

// ─── Colour helpers ────────────────────────────────────────────────────────
export const c = {
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

export function log(msg: string) {
  console.log(`${c.cyan("→")} ${msg}`);
}
export function success(msg: string) {
  console.log(`${c.green("✔")} ${msg}`);
}
export function warn(msg: string) {
  console.warn(`${c.yellow("⚠")} ${msg}`);
}
export function die(msg: string): never {
  console.error(`${c.red("✖")} ${msg}`);
  process.exit(1);
}

// ─── Arg parsing ───────────────────────────────────────────────────────────
export interface ParsedArgs {
  positional: string[];
  flags: Set<string>;
  options: Map<string, string>;
}

export interface ArgSpec {
  /** Boolean flags the script accepts, e.g. ["--local", "--public"]. */
  flags?: string[];
  /** Value-taking options the script accepts, e.g. ["--user"]. */
  options?: string[];
}

/**
 * Minimal argv parser shared by the scripts in this repo.
 * Any "--flag" that is not declared in `spec` is a hard error.
 */
export function parseArgs(args: string[], spec: ArgSpec = {}): ParsedArgs {
  const positional: string[] = [];
  const flags = new Set<string>();
  const options = new Map<string, string>();
  const knownFlags = new Set(spec.flags ?? []);
  const knownOptions = new Set(spec.options ?? []);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (knownFlags.has(a)) {
      flags.add(a);
    } else if (knownOptions.has(a)) {
      const val = args[++i];
      if (!val || val.startsWith("--")) die(`${a} requires a value.`);
      options.set(a.replace(/^--/, ""), val);
    } else if (a.startsWith("--")) {
      die(`Unknown flag: ${a}`);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, options };
}

/**
 * Extracts { owner, repo } from any common GitHub repo reference:
 *   https://github.com/owner/repo       https://github.com/owner/repo.git
 *   https://www.github.com/owner/repo   git@github.com:owner/repo.git
 *   owner/repo
 */
export function parseGithubSlug(input: string): { owner: string; repo: string } | null {
  const patterns = [
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i,
    /^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/,
  ];
  for (const p of patterns) {
    const m = input.match(p);
    if (m) return { owner: m[1], repo: m[2] };
  }
  return null;
}
