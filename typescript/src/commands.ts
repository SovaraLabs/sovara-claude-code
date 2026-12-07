/**
 * Commands for the person using Claude Code: see and switch the session's Sovara project.
 *
 * They run from Claude Code's slash commands (`plugin/commands`), from Claude's Bash tool or from a
 * terminal. Inside Claude Code, CLAUDE_CODE_SESSION_ID names the session they act on.
 */
import { execFileSync } from "node:child_process";
import { closeRecording } from "@sovara/sdk";
import { withShortRetries } from "@sovara/sdk/integration";
import { NO_SESSION, open } from "./hooks.js";
import { projectChoice, SAVE_SCOPES, saveProject, type SaveScope } from "./project.js";
import { load, save, type SessionState } from "./state.js";

export const SWITCHED = "a switch in this session";
/** A recording handle is the SDK's versioned token: this prefix and base64 JSON. */
const HANDLE_PREFIX = "sovara-recording-1.";

const sessionId = () => process.env.CLAUDE_CODE_SESSION_ID?.trim() ?? "";
/** Claude Code's project directory as the session's hooks saw it, else the cwd. */
const projectDir = (state: SessionState | null) => state?.project_dir || process.cwd();

function handleFields(handle: string): Record<string, unknown> {
  if (!handle.startsWith(HANDLE_PREFIX)) return {};
  try {
    const fields = JSON.parse(Buffer.from(handle.slice(HANDLE_PREFIX.length), "base64url").toString("utf8"));
    return fields && typeof fields === "object" ? fields : {};
  } catch {
    return {};
  }
}

/** The Sovara page of the session's project, or null when the handle does not say. */
export function projectUrl(state: SessionState): string | null {
  const { origin, project_id: projectId } = handleFields(state.session);
  return origin && projectId ? `${String(origin).replace(/\/+$/, "")}/project/${projectId}` : null;
}

/** The Sovara page of the session's trace, or null when the handle does not say. */
export function traceUrl(state: SessionState): string | null {
  const project = projectUrl(state);
  const traceId = handleFields(state.session).trace_id;
  return project && traceId ? `${project}/trace/${traceId}` : null;
}

/** Describe the current session's recording: project, where it came from, trace and lessons. */
export function status(): string {
  const id = sessionId();
  if (!id) return "Not in a Claude Code session: run this from Claude Code (/sovara-recording:status).";
  const state = load(id);
  if (!state) return NO_SESSION;
  const lines = [`Sovara project: ${state.project ?? "unknown"} (from ${state.project_source ?? "an older version"})`];
  for (const [label, url] of [["Project page", projectUrl(state)], ["This session's trace", traceUrl(state)]]) {
    if (url) lines.push(`${label}: ${url}`);
  }
  lines.push(`Lessons added to ${state.prompts_with_lessons ?? 0} of ${state.prompts ?? 0} prompts in this session.`);
  lines.push("Switch project: /sovara-recording:use-project <name> [--save local|team|user]");
  return lines.join("\n");
}

/** The projects the signed-in user can open, via the Sovara CLI, or null without it. */
export function accessibleProjects(): Array<Record<string, unknown>> | null {
  try {
    const output = execFileSync("sovara", ["projects"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
    const projects = JSON.parse(output).projects;
    return Array.isArray(projects) ? projects : null;
  } catch {
    return null;
  }
}

function list(current: string | null): string[] {
  const projects = accessibleProjects();
  if (!projects) return ["Install and sign in to the Sovara CLI (`sovara login`) to list projects."];
  const lines = ["Projects you can record to:"];
  const byName = (p: Record<string, unknown>) => String(p.name ?? "").toLowerCase();
  for (const project of [...projects].sort((a, b) => byName(a).localeCompare(byName(b)))) {
    const name = String(project.name ?? "");
    const traces = Number(project.num_traces) || 0;
    lines.push(` ${name === current ? "*" : " "} ${name}  (${traces} trace${traces === 1 ? "" : "s"})`);
  }
  lines.push("Switch with: /sovara-recording:use-project <name>; add --create for a new project.");
  return lines;
}

/** Refuse a name that isn't one of the user's projects, so a typo doesn't create a project. */
function checkExists(name: string): void {
  const projects = accessibleProjects();
  if (!projects) return; // Without the CLI the name can't be checked; the server creates it if needed.
  const names = projects.map((p) => String(p.name ?? ""));
  if (names.includes(name)) return;
  const close = names.find((n) => n.toLowerCase() === name.toLowerCase());
  throw new UsageError(`No project named ${name}.${close ? ` Did you mean ${close}?` : ""} Add --create to make a new one.`);
}

/**
 * Record the rest of the session in another project, closing the current recording. The project
 * is part of the trace's identity, so the session continues in a new trace there.
 */
async function switchProject(id: string, state: SessionState, project: string): Promise<SessionState> {
  const session = await open(project, { session_id: id }, {});
  try {
    await withShortRetries(() => closeRecording(state.session));
  } catch {
    // The old recording expires on its own.
  }
  const switched = {
    ...state, session, project, project_source: SWITCHED, turn: null, input_set: false, lessons: null,
  };
  save(id, switched);
  return switched;
}

/** The project this session (or a new session here) records to, and the others. */
export function projects(cwdArg?: string): string {
  const id = sessionId();
  const state = id ? load(id) : null;
  const cwd = cwdArg ?? projectDir(state);
  const [current, source] = state?.project
    ? [state.project, state.project_source ?? "an older version"]
    : projectChoice({ cwd });
  const head = state?.project ? `This session records to: ${current} (from ${source})` : `New sessions here record to: ${current} (from ${source})`;
  return [head, ...list(current)].join("\n");
}

/**
 * Record this session to a project, and optionally save the choice for new sessions. args is
 * `NAME ... [--save local|team|user] [--create]`; a name may contain spaces and `--create` allows a
 * project that doesn't exist yet. Rejects with a UsageError on bad arguments or a name that isn't a
 * project (see checkExists()).
 */
export async function useProject(args: string[], cwdArg?: string): Promise<string> {
  const id = sessionId();
  let state = id ? load(id) : null;
  const cwd = cwdArg ?? projectDir(state);
  const current = state?.project ?? null;
  let scope: SaveScope | null = null;
  const at = args.indexOf("--save");
  if (at >= 0) {
    const value = args[at + 1] ?? "";
    if (!(value in SAVE_SCOPES)) throw new UsageError("--save takes local, team or user.");
    scope = value as SaveScope;
    args = [...args.slice(0, at), ...args.slice(at + 2)];
  }
  const create = args.includes("--create");
  args = args.filter((arg) => arg !== "--create");
  const unknown = args.find((arg) => arg.startsWith("--"));
  if (unknown) throw new UsageError(`Unknown option ${unknown}; use --save local|team|user or --create.`);
  const name = args.join(" ").trim();
  if (!name) throw new UsageError("Name the project: use-project <name> [--save local|team|user].");
  if (name !== current && !create) checkExists(name);
  const lines: string[] = [];
  if (state && current !== name) {
    state = await switchProject(id, state, name);
    lines.push(`This session now records to ${name}.`);
    const url = traceUrl(state);
    if (url) lines.push(`Its trace: ${url}`);
  } else if (state) {
    lines.push(`This session already records to ${name}.`);
  }
  if (scope) {
    lines.push(`Saved to ${saveProject(name, scope, cwd)}: new sessions there record to ${name}.`);
  } else if (!state) {
    lines.push("No recorded session to switch; add --save local|team|user to keep it.");
  }
  return lines.join("\n");
}

/** Arguments the person can correct; its message is shown as is. */
export class UsageError extends Error {
  override name = "UsageError";
}
