// Loads config.json — the shared settings for every script in this repo.
//
// Search order:
//   1. $DEV_CONFIG (explicit path to a config file)
//   2. config.json next to the running file (src/ in dev mode, the exe's
//      folder when compiled)
//   3. config.json one level up from either (the repo root — covers both
//      `bun src/dev.ts` and a dist/ build)

import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { die } from "./utils";

export interface Config {
  /** Root folder that holds all dev projects. */
  dev_root: string;
  /** gh account used when --user is not given. */
  default_user: string;
}

const CONFIG_FILE = "config.json";
const REQUIRED_KEYS: (keyof Config)[] = ["dev_root", "default_user"];

function candidatePaths(): string[] {
  const envPath = process.env.DEV_CONFIG;
  if (envPath) return [envPath];

  const bases = new Set<string>();
  const add = (p: string) => {
    bases.add(p);
    bases.add(dirname(p));
  };
  add(import.meta.dir);
  add(dirname(process.execPath));
  return [...bases].map((d) => join(d, CONFIG_FILE));
}

function loadConfig(): Config {
  const candidates = candidatePaths();
  const path = candidates.find((p) => existsSync(p));
  if (!path) {
    die(
      `Could not find ${CONFIG_FILE}.\n` +
        `  Looked in:\n${candidates.map((p) => `    ${p}`).join("\n")}\n` +
        `  Or point the DEV_CONFIG environment variable at it.`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    die(`Failed to parse ${path}:\n  ${String(err instanceof Error ? err.message : err)}`);
  }

  const bad = REQUIRED_KEYS.filter(
    (k) => typeof (raw as Record<string, unknown>)?.[k] !== "string",
  );
  if (bad.length) {
    die(`Invalid config in ${path} — missing or non-string keys: ${bad.join(", ")}`);
  }
  return raw as Config;
}

export const config: Config = loadConfig();
