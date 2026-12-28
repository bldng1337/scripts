// gh CLI account helpers: listing accounts, switching, resolving git identities.

import { $ } from "bun";
import { config } from "./config";
import { c, die, log, success } from "./utils";

/**
 * Returns the list of all github.com users currently logged in to gh CLI.
 * Uses `gh auth status --json hosts` and parses the JSON output.
 */
export async function getAuthenticatedUsers(): Promise<string[]> {
  const result = await $`gh auth status --json hosts`.nothrow().quiet();
  if (result.exitCode !== 0) {
    die(
      `Could not query gh auth status. Is gh CLI installed and logged in?\n  ${result.stderr.toString().trim()}`,
    );
  }
  try {
    const json = JSON.parse(result.stdout.toString());
    // Actual structure: { hosts: { "github.com": [ { login, active, ... } ] } }
    const accounts = json?.hosts?.["github.com"];
    if (!Array.isArray(accounts)) return [];
    return (accounts as Array<{ login: string }>).map((a) => a.login);
  } catch {
    die(`Failed to parse gh auth status output.`);
  }
}

/**
 * Returns the email for a given gh user via the API.
 * Falls back to the GitHub noreply address if the email is private.
 */
export async function getGhUserEmail(username: string): Promise<string> {
  const result = await $`gh api users/${username} --jq .email`.nothrow().quiet();
  const raw = result.stdout.toString().trim();
  // If the primary email is private/null, GitHub returns "null" or empty
  if (!raw || raw === "null") {
    return `${username}@users.noreply.github.com`;
  }
  return raw;
}

/**
 * Switches the active gh account to `username`, verifies it exists,
 * then returns { name, email } to use for git config.
 *
 * Afterwards the active account is restored to the configured default user
 * so subsequent calls target the right account. The git repo itself retains
 * the per-repo config permanently.
 */
export async function resolveUser(
  username: string,
): Promise<{ name: string; email: string }> {
  const defaultUser = config.default_user;
  const knownUsers = await getAuthenticatedUsers();

  if (!knownUsers.includes(username)) {
    die(
      `User "${username}" is not authenticated in gh CLI.\n` +
        `  Known accounts: ${knownUsers.length ? knownUsers.join(", ") : "(none)"}\n` +
        `  Run: gh auth login   to add a new account.`,
    );
  }

  log(`Fetching profile for ${c.bold(username)}…`);

  // Temporarily switch to the target user to query their profile
  const switchResult = await $`gh auth switch --user ${username}`
    .nothrow()
    .quiet();
  if (switchResult.exitCode !== 0) {
    die(
      `Could not switch to gh user "${username}":\n  ${switchResult.stderr.toString().trim()}`,
    );
  }

  const email = await getGhUserEmail(username);

  // Restore default user unless we're already on the default
  if (username !== defaultUser && knownUsers.includes(defaultUser)) {
    await $`gh auth switch --user ${defaultUser}`.nothrow().quiet();
  }

  return { name: username, email };
}

/**
 * Switches the active gh account to `username` and leaves it there
 * for the duration of a gh CLI call (e.g., gh repo create).
 */
export async function withUser<T>(username: string, fn: () => Promise<T>): Promise<T> {
  const defaultUser = config.default_user;

  // Switch to desired user
  const sw = await $`gh auth switch --user ${username}`.nothrow().quiet();
  if (sw.exitCode !== 0) {
    die(
      `Could not switch gh to user "${username}":\n  ${sw.stderr.toString().trim()}`,
    );
  }
  try {
    return await fn();
  } finally {
    // Always restore default user afterwards
    const knownUsers = await getAuthenticatedUsers();
    if (username !== defaultUser && knownUsers.includes(defaultUser)) {
      await $`gh auth switch --user ${defaultUser}`.nothrow().quiet();
    }
  }
}
