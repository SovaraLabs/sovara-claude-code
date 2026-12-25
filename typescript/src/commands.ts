/**
 * Commands for the person using Claude Code: see and switch the session's Sovara project.
 *
 * They run from Claude Code's slash commands (`plugin/commands`), from Claude's Bash tool or from a
 * terminal. Inside Claude Code, CLAUDE_CODE_SESSION_ID names the session they act on.
 */
import { execFileSync } from "node:child_process";
import { isSaveScope, projectChoice, saveProject, type SaveScope } from "./project.js";
import { load, NO_SESSION, NOT_RECORDING, save, type SessionState } from "./state.js";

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
  const { origin, project_id: projectId } = handleFields(state.session ?? "");
  return origin && projectId ? `${String(origin).replace(/\/+$/, "")}/project/${projectId}` : null;
}

/** The Sovara page of the session's trace, or null when the handle does not say. */
export function traceUrl(state: SessionState): string | null {
  const project = projectUrl(state);
  const traceId = handleFields(state.session ?? "").trace_id;
  return project && traceId ? `${project}/trace/${traceId}` : null;
}

/** Describe the current session's recording: project, where it came from, trace and lessons. */
export function status(): string {
  const id = sessionId();
  if (!id) return "Not in a Claude Code session: run this from Claude Code (/sovara:status).";
  const state = load(id);
  if (!state) return NO_SESSION;
  const lines = [`Sovara project: ${state.project} (from ${state.project_source})`];
  // Every prompt opens the recording, this command's too, so none here means that opening it failed.
  if (!state.session || state.closed) return [...lines, NOT_RECORDING].join("\n");
  for (const [label, url] of [["Project page", projectUrl(state)], ["This session's trace", traceUrl(state)]]) {
    if (url) lines.push(`${label}: ${url}`);
  }
  if (state.pending_project) lines.push(`Switching to ${state.pending_project} at your next prompt.`);
  lines.push(`Lessons added to ${state.prompts_with_lessons ?? 0} of ${state.prompts ?? 0} prompts in this session.`);
  lines.push("Switch project: /sovara:use-project <name> [--save local|team|user]");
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
  lines.push("Switch with: /sovara:use-project <name>; add --create for a new project.");
  return lines;
}

/** Refuse a name that isn't one of the user's projects, so a typo doesn't create a project. */
function checkExists(name: string): void {
  const projects = accessibleProjects();
  if (!projects) return; // Without the CLI the name can't be checked; a switch to a missing project is dropped.
  const names = projects.map((p) => String(p.name ?? ""));
  if (names.includes(name)) return;
  const close = names.find((n) => n.toLowerCase() === name.toLowerCase());
  throw new UsageError(`No project named ${name}.${close ? ` Did you mean ${close}?` : ""} Add --create to make a new one.`);
}

/** The project this session (or a new session here) records to, and the others. */
export function projects(cwdArg?: string): string {
  const id = sessionId();
  const state = id ? load(id) : null;
  const cwd = cwdArg ?? projectDir(state);
  const [current, source] = state ? [state.project, state.project_source] : projectChoice({ cwd });
  const head = state ? `This session records to: ${current} (from ${source})` : `New sessions here record to: ${current} (from ${source})`;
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
  const state = id ? load(id) : null;
  const cwd = cwdArg ?? projectDir(state);
  const current = state?.project ?? null;
  let scope: SaveScope | null = null;
  const at = args.indexOf("--save");
  if (at >= 0) {
    const value = args[at + 1] ?? "";
    if (!isSaveScope(value)) throw new UsageError("--save takes local, team or user.");
    scope = value;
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
  if (state) {
    // The switch happens at the next prompt, so this turn ends in the trace it started in.
    const pending = name === current ? null : name;
    save(id, { ...state, pending_project: pending, pending_create: pending !== null && create });
    lines.push(pending ? `This session records to ${name} from your next prompt.` : `This session already records to ${name}.`);
  }
  if (scope) {
    let path: string;
    try {
      path = saveProject(name, scope, cwd);
    } catch (error) {
      // The settings file isn't a JSON object.
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    lines.push(`Saved to ${path}: new sessions there record to ${name}.`);
  } else if (!state) {
    lines.push("No recorded session to switch; add --save local|team|user to keep it.");
  }
  return lines.join("\n");
}

/** Arguments the person can correct; its message is shown as is. */
export class UsageError extends Error {
  override name = "UsageError";
}
