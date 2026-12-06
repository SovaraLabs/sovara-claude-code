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

export const SWITCHED = "switched in this session";
/** A recording handle is the SDK's versioned token: this prefix and base64 JSON. */
const HANDLE_PREFIX = "sovara-recording-1.";

const sessionId = () => process.env.CLAUDE_CODE_SESSION_ID?.trim() ?? "";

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
  lines.push("Switch project: /sovara-recording:project <name> [--save local|team|user]");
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
  lines.push("A name that doesn't exist yet creates the project on first use.");
  return lines;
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

/**
 * Show the current project and the others, or switch to one and optionally save the choice. args
 * is `[NAME ...] [--save local|team|user]`, where a name may contain spaces, or `--name` to print
 * only the project's name. Rejects with an Error whose message is for the user on bad arguments.
 */
export async function project(args: string[], cwd: string = process.cwd()): Promise<string> {
  const id = sessionId();
  let state = id ? load(id) : null;
  if (args.length === 1 && args[0] === "--name") {
    // The project a session here records to: this session's, else a new session's.
    return state?.project ?? projectChoice({ cwd })[0];
  }
  let scope: SaveScope | null = null;
  const at = args.indexOf("--save");
  if (at >= 0) {
    const value = args[at + 1] ?? "";
    if (!(value in SAVE_SCOPES)) throw new UsageError("--save takes local, team or user.");
    scope = value as SaveScope;
    args = [...args.slice(0, at), ...args.slice(at + 2)];
  }
  const name = args.join(" ").trim();
  if (!name) {
    const [current, source] = state?.project
      ? [state.project, state.project_source ?? "an older version"]
      : projectChoice({ cwd });
    const head = state ? `This session records to: ${current} (from ${source})` : `New sessions here record to: ${current} (from ${source})`;
    return [head, ...list(current)].join("\n");
  }
  const lines: string[] = [];
  if (state && state.project !== name) {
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

/** A short status for Claude Code's status line; reads no network. */
export function statusline(event: Record<string, unknown>): string {
  let state: SessionState | null = null;
  try {
    state = event.session_id ? load(String(event.session_id)) : null;
  } catch {
    state = null;
  }
  if (!state) return "Sovara: not recording";
  return `Sovara: ${state.project} · lessons on ${state.prompts_with_lessons ?? 0}/${state.prompts ?? 0} prompts`;
}
