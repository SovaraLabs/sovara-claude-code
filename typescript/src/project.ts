/**
 * Which Sovara project a Claude Code session records to, and where that choice is saved.
 *
 * SOVARA_PROJECT wins: from a Claude Code settings file's env (team, personal or user scope) or the
 * environment. Otherwise the Git origin's name, the same in every clone and worktree, else the
 * repository's or working folder's name.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/**
 * Where `use-project NAME --save` keeps the choice: for you in this repository, for everyone in it
 * (commit the file), or for you in every repository. Claude Code applies a settings file's env to
 * every new session in its scope.
 */
export const SETTINGS_FILES = {
  local: ".claude/settings.local.json",
  team: ".claude/settings.json",
  user: "~/.claude/settings.json",
} as const;
export type SaveScope = keyof typeof SETTINGS_FILES;
export const isSaveScope = (value: string): value is SaveScope => Object.hasOwn(SETTINGS_FILES, value);

export function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/**
 * Name of the Git repository at cwd and where it comes from, or null outside Git. The origin's
 * name is the same for everyone who clones it, whatever folder or worktree they work in; without
 * an origin it is the repository folder's.
 */
export function repositoryName(cwd: string): [string, string] | null {
  const remote = git(cwd, "config", "--get", "remote.origin.url").replace(/\/+$/, "");
  const name = remote.split("/").at(-1)!.split(":").at(-1)!.replace(/\.git$/, "");
  if (name) return [name, "the Git origin's name"];
  const top = git(cwd, "rev-parse", "--show-toplevel");
  return top ? [basename(top), "the repository folder's name"] : null;
}

export const cwdOf = (event: Record<string, unknown>) => String(event.cwd ?? process.cwd());

/**
 * The directory whose .claude folder holds project settings: Claude Code's. That is
 * CLAUDE_PROJECT_DIR in hooks; commands pass the directory their session recorded. Outside a
 * session it is cwd, the folder a session started there would use.
 */
function root(cwd: string): string {
  return process.env.CLAUDE_PROJECT_DIR?.trim() || cwd;
}

/** The Claude Code settings file of a save scope. */
export function settingsPath(scope: SaveScope, cwd: string): string {
  if (scope === "user") return join(homedir(), ".claude", "settings.json");
  return join(root(cwd), SETTINGS_FILES[scope]);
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
    if (value) return [value, SETTINGS_FILES[scope]];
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
  return repositoryName(cwd) ?? [basename(cwd) || "claude-code", "the working folder's name"];
}

/**
 * Set SOVARA_PROJECT in a settings file, keeping everything else in it. A personal settings file is
 * kept out of Git, as Claude Code does when it creates one, without changing a tracked file.
 */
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
  if (scope === "local") ignore(path);
  return path;
}

/** Exclude a file from Git in its clone (.git/info/exclude) unless Git already ignores it. */
function ignore(path: string): void {
  const top = git(dirname(path), "rev-parse", "--show-toplevel");
  if (!top || git(top, "check-ignore", path)) return;
  const exclude = resolve(top, git(top, "rev-parse", "--git-path", "info/exclude"));
  let text = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (text && !text.endsWith("\n")) text += "\n";
  const entry = relative(realpathSync(top), realpathSync(path)).split(sep).join("/");
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(exclude, `${text}/${entry}\n`);
}
