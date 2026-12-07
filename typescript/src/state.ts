/**
 * Per-session state shared by the hook processes of one Claude Code session.
 *
 * Each session has one JSON file holding its project, its recording handles, which carry a write
 * token, and the current turn's prompt, lessons and transcript offset: the file is private (0600),
 * written atomically, and never logged. The format is shared with the Python integration
 * (`sovara-claude-code`).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type SessionState = {
  session: string;
  /** The Sovara project the session records to; absent in state written by older versions. */
  project?: string;
  /** Where the project came from, e.g. ".claude/settings.json" or "a switch in this session". */
  project_source?: string;
  /** Whether the trace input is set; absent in state written by older versions. */
  input_set?: boolean;
  /** Prompts in this session, and how many of them got lessons; the plugin's commands aside. */
  prompts?: number;
  prompts_with_lessons?: number;
  /** Projects whose trace input this session has set; switching back to one keeps it. */
  input_projects?: string[];
  /** A project use-project chose; the session switches to it at the next prompt. */
  pending_project?: string | null;
  /** Claude Code's project directory, which commands run from its Bash tool don't get. */
  project_dir?: string;
  /** Whether SessionEnd closed the recording; a resumed session reopens it. */
  closed?: boolean;
  turn: string | null;
  prompt: string | null;
  /** Lessons added to the current turn's prompt, recorded with its model step. */
  lessons?: { text: string; retrieval_id: string } | null;
  /** Transcript size when the turn's model responses started; later responses belong to it. */
  transcript_offset?: number;
};

/** Shown when a session has no state, e.g. Sovara was off or not signed in when it started. */
export const NO_SESSION = "Sovara is not recording this Claude Code session, so no lessons are available.";

/** A session whose SessionEnd never ran (a crash) is forgotten after this long. */
const STALE_AFTER_MS = 7 * 24 * 3600 * 1000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The state directory, `~/.sovara/claude-code`. Not Claude Code's plugin data directory: Claude
 * Code sets CLAUDE_PLUGIN_DATA only for hooks, and the `lessons` command Claude runs must find the
 * same state.
 */
export function stateDir(): string {
  return join(homedir(), ".sovara", "claude-code");
}

function statePath(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error("Unsupported Claude Code session ID.");
  return join(stateDir(), `${sessionId}.json`);
}

/** Move state that version 0.2.0 kept in Claude Code's plugin data directory (hooks only). */
function moveFromPluginData(path: string, sessionId: string): void {
  const pluginData = process.env.CLAUDE_PLUGIN_DATA?.trim();
  const old = pluginData ? join(pluginData, `${sessionId}.json`) : null;
  if (!old || !existsSync(old) || existsSync(path)) return;
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  try {
    renameSync(old, path);
  } catch {
    copyFileSync(old, path);
    rmSync(old, { force: true });
  }
}

export function load(sessionId: string): SessionState | null {
  const path = statePath(sessionId);
  moveFromPluginData(path, sessionId);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SessionState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function save(sessionId: string, state: SessionState): void {
  const path = statePath(sessionId);
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = join(stateDir(), `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Delete state files of sessions that ended without SessionEnd. */
export function prune(): void {
  const cutoff = Date.now() - STALE_AFTER_MS;
  let names: string[];
  try {
    names = readdirSync(stateDir());
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const path = join(stateDir(), name);
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {
      continue;
    }
  }
}
