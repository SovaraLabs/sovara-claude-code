/**
 * Which Sovara project a Claude Code session records to, and where that choice is saved.
 *
 * SOVARA_PROJECT wins: from a Claude Code settings file's env (team, personal or user scope) or the
 * environment. Otherwise the Git origin's name, the same in every clone and worktree, else the
 * repository's or working folder's name.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Where `project NAME --save` keeps the choice; Claude Code applies a settings file's env to every new session in its scope. */
export const SAVE_SCOPES = {
  local: ".claude/settings.local.json (you, this repository)",
  team: ".claude/settings.json (everyone, this repository; commit it)",
  user: "~/.claude/settings.json (you, every repository)",
} as const;
export type SaveScope = keyof typeof SAVE_SCOPES;

export function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/**
 * Name of the Git repository at cwd: its origin's, else its root folder's. The origin's name is
 * the same for everyone who clones it, whatever folder or worktree they work in.
 */
export function repositoryName(cwd: string): string {
  const remote = git(cwd, "config", "--get", "remote.origin.url").replace(/\/+$/, "");
  const name = remote.split("/").at(-1)!.split(":").at(-1)!.replace(/\.git$/, "");
  return name || basename(git(cwd, "rev-parse", "--show-toplevel"));
}

export const cwdOf = (event: Record<string, unknown>) => String(event.cwd ?? process.cwd());

/** SOVARA_PROJECT, else the working folder's name: version 0.2.0's project. */
export function folderProject(event: Record<string, unknown>): string {
  return process.env.SOVARA_PROJECT?.trim() || basename(cwdOf(event)) || "claude-code";
}

/**
 * The directory whose .claude folder holds project settings: Claude Code's project directory
 * (CLAUDE_PROJECT_DIR in hooks; commands pass the one their session recorded), else the Git
 * repository's root, else cwd.
 */
function root(cwd: string): string {
  return process.env.CLAUDE_PROJECT_DIR?.trim() || git(cwd, "rev-parse", "--show-toplevel") || cwd;
}

/** The Claude Code settings file of a save scope. */
export function settingsPath(scope: SaveScope, cwd: string): string {
  if (scope === "user") return join(homedir(), ".claude", "settings.json");
  return join(root(cwd), ".claude", scope === "local" ? "settings.local.json" : "settings.json");
}

function readSettings(path: string): Record<string, any> | null {
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"));
    return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : null;
  } catch {
    return null;
  }
}

/**
 * SOVARA_PROJECT from the Claude Code settings file that wins, and that file. Claude Code applies
 * the first of these that sets it, over the environment: personal project settings, shared
 * project settings, then user settings.
 */
export function savedProject(cwd: string): [string, string] | null {
  for (const scope of ["local", "team", "user"] as const) {
    const value = String(readSettings(settingsPath(scope, cwd))?.env?.SOVARA_PROJECT ?? "").trim();
    if (value) return [value, SAVE_SCOPES[scope].split(" (")[0]];
  }
  return null;
}

const ENV_SOURCE = "the SOVARA_PROJECT environment variable";

/**
 * The project for a new session and where it comes from: SOVARA_PROJECT, then the Git origin's
 * name, the repository folder's and the working folder's. In a session, Claude Code has already
 * put the winning SOVARA_PROJECT in the environment, including from settings this can't see
 * (managed settings, --settings), so the environment decides and the files only name the source.
 * Outside a session the files are read in Claude Code's order (see savedProject()), then the
 * environment.
 */
export function projectChoice(event: Record<string, unknown>, inSession = false): [string, string] {
  const cwd = cwdOf(event);
  const saved = savedProject(cwd);
  const configured = process.env.SOVARA_PROJECT?.trim();
  if (inSession && configured) return [configured, saved && saved[0] === configured ? saved[1] : ENV_SOURCE];
  if (saved) return saved;
  if (configured) return [configured, ENV_SOURCE];
  const repository = repositoryName(cwd);
  if (repository) {
    const remote = git(cwd, "config", "--get", "remote.origin.url");
    return [repository, remote ? "the Git origin's name" : "the repository folder's name"];
  }
  return [basename(cwd) || "claude-code", "the working folder's name"];
}

/** Set SOVARA_PROJECT in a settings file, keeping everything else in it. */
export function saveProject(project: string, scope: SaveScope, cwd: string): string {
  const path = settingsPath(scope, cwd);
  let settings: Record<string, any> = {};
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error(`${path} does not hold a JSON object.`);
  }
  const env = settings.env && typeof settings.env === "object" ? settings.env : {};
  settings.env = { ...env, SOVARA_PROJECT: project };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  return path;
}
