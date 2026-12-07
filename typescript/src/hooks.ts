/**
 * Record a Claude Code session in Sovara from its hook events.
 *
 * Hooks run as separate processes, so the session's recording is shared through a handle
 * (`openRecording`) kept in the session's state file. A hook never blocks Claude Code: failures
 * are swallowed, and recording requests run inside withShortRetries(), which gives each up after
 * 5 s. Lesson retrieval asks the organization's helper model and gets longer.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import {
  closeRecording,
  exportRecording,
  getTraceId,
  openRecording,
  RecordingError,
  recordStep,
  resumeRecording,
  retrieveLessons,
  SovaraClient,
  SovaraConfigError,
  startTurn,
  type Call,
  type Execution,
  type JsonObject,
  type Message,
  type Outcome,
  type Usage,
} from "@sovara/sdk";
import { flushRecordings, jsonValue, withShortRetries } from "@sovara/sdk/integration";
import { cwdOf, folderProject, projectChoice } from "./project.js";
import { load, NO_SESSION, prune, save, type SessionState } from "./state.js";

export type HookEvent = { hook_event_name?: string; session_id?: string; [field: string]: unknown };
type Options = { fetch?: typeof globalThis.fetch };
type SessionEvent = HookEvent & { session_id: string };
/** Session state with its project, which state written by version 0.2.0 lacks until loaded. */
type ProjectState = SessionState & { project: string };
type Handler = (event: SessionEvent, options: Options) => Promise<string | null>;

/**
 * Lesson retrieval, retries included, ends this long after the hook starts, which leaves room in
 * the 30 s Claude Code gives UserPromptSubmit (hooks/hooks.json).
 */
export const LESSONS_TIMEOUT_MS = 15_000; // Same in python/src/sovara_claude_code/_hooks.py.
/** How long a hook waits, before exiting, for reports the SDK sends in the background. */
const FLUSH_MS = 5_000;

/**
 * Added to the context at session start, so Claude relies on the lessons the hooks add instead
 * of searching for them.
 */
const sessionContext = (project: string) =>
  `Sovara project: ${project}. Sovara adds the lessons that apply to each prompt to the context `
  + "automatically. To look up lessons for a different question during the task, run "
  + '`sovara-claude-code find-lessons "<question>"` once instead of searching with the sovara CLI.';
export const SWITCHED = "a switch in this session";
export const NO_SESSION_ID = "Claude Code did not pass the session ID (CLAUDE_CODE_SESSION_ID); update Claude Code.";
export const NO_LESSONS = "No Sovara lessons apply to this question.";
/**
 * This plugin's informational slash commands (plugin/commands). /propose-lesson and /fix-issue are
 * real tasks and are treated like any prompt.
 */
const OWN_PREFIX = "/sovara-recording:";
const INFO_COMMANDS = new Set(["status", "projects", "use-project", "find-lessons"]);

/** Whether the prompt runs one of this plugin's informational slash commands. */
export function infoCommand(prompt: string): boolean {
  const name = prompt.trim().split(/\s+/, 1)[0] ?? "";
  return name.startsWith(OWN_PREFIX) && INFO_COMMANDS.has(name.slice(OWN_PREFIX.length));
}

/** Lesson retrieval did not finish in time. */
export class LessonsTimeout extends Error {
  override name = "LessonsTimeout";
}

/** Errors meaning the recording no longer exists; an unknown write token is a 403 SovaraConfigError. */
const LOST_RECORDING = new Set(["recording_inactive", "not_found"]);

function textMessage(role: "user" | "assistant", text: string): Message {
  return { role, content: [{ type: "text", text }] };
}

function context(hookEventName: string, additionalContext: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } });
}

function transcriptSize(event: HookEvent): number {
  try {
    return statSync(String(event.transcript_path ?? "")).size;
  } catch {
    return 0;
  }
}

type ModelResponse = { id: string; model?: unknown; usage?: Record<string, unknown> };

/**
 * The main agent's model responses in the transcript's complete lines after offset, and the
 * offset after the last complete line, where the next reply's responses start. Claude Code writes
 * each content block of a response as its own line, repeating the response's ID, model and usage,
 * so responses are keyed by ID to count each once.
 */
function modelResponses(event: HookEvent, offset: number): { responses: ModelResponse[]; end: number } {
  let data: Buffer;
  try {
    const fd = openSync(String(event.transcript_path ?? ""), "r");
    try {
      data = Buffer.alloc(Math.max(fstatSync(fd).size - offset, 0));
      readSync(fd, data, 0, data.length, offset);
    } finally {
      closeSync(fd);
    }
  } catch {
    return { responses: [], end: offset };
  }
  // A line still being written belongs to the next reply.
  const complete = data.subarray(0, data.lastIndexOf(0x0a) + 1);
  const responses = new Map<string, ModelResponse>();
  for (const line of complete.toString("utf8").split("\n")) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const message = entry?.type === "assistant" && !entry.isSidechain ? entry.message : null;
    if (message && typeof message === "object" && message.id) responses.set(String(message.id), message);
  }
  return { responses: [...responses.values()], end: offset + complete.length };
}

function model(responses: ModelResponse[]): string | null {
  // Messages Claude Code writes itself, such as API errors, carry the model "<synthetic>".
  const models = responses.map((r) => r.model).filter((m): m is string => typeof m === "string" && m !== "" && m !== "<synthetic>");
  return models.at(-1) ?? null;
}

/** Token counts of the turn's model responses added together. */
function usage(responses: ModelResponse[]): Usage | null {
  const usages = responses.map((r) => r.usage).filter((u) => u && typeof u === "object") as Record<string, unknown>[];
  if (usages.length === 0) return null;
  const total = (field: string) => usages.reduce((sum, u) => sum + (Number(u[field]) || 0), 0);
  return {
    input_tokens: total("input_tokens"),
    output_tokens: total("output_tokens"),
    cache_read_tokens: total("cache_read_input_tokens"),
    cache_write_tokens: total("cache_creation_input_tokens"),
  };
}

/** Open a recording of the session's trace; the same session always gets the same trace. */
export function open(project: string, event: { session_id: string }, options: Options): Promise<string> {
  return withShortRetries(() => openRecording({
    projectName: project,
    name: "Claude Code session",
    traceId: `claude-code:${event.session_id}`,
    fetch: options.fetch,
  }));
}

/**
 * The session's state, saving the project of state written by version 0.2.0, which named the
 * project after the working folder; the open recording lives there.
 */
function loadState(event: SessionEvent): ProjectState | null {
  const state = load(event.session_id);
  if (!state) return null;
  if (state.project) return { ...state, project: state.project };
  const upgraded = { ...state, project: folderProject(event) };
  save(event.session_id, upgraded);
  return upgraded;
}

/** Reopen a resumed session's trace in its own project, keeping its input and counters. */
async function reopen(event: SessionEvent, state: ProjectState, options: Options): Promise<ProjectState> {
  const reopened = { ...state, session: await open(state.project, event, options), turn: null, closed: false };
  save(event.session_id, reopened);
  return reopened;
}

/** The state of the session's open recording, opening or reopening it as needed. */
async function active(event: SessionEvent, options: Options): Promise<ProjectState> {
  const state = loadState(event);
  if (!state) return newState(event, options);
  return state.closed ? reopen(event, state, options) : state;
}

/**
 * Move the session to the project use-project chose, at the start of a turn. The project is part of
 * the trace's identity, so the session continues in a trace there; the current recording is closed.
 * A project the server refuses is dropped and the session stays where it is, with a note for
 * Claude; a failure that may pass leaves the switch for the next prompt.
 */
async function switchProject(
  event: SessionEvent, state: ProjectState, options: Options,
): Promise<[ProjectState, string | null]> {
  const project = state.pending_project!;
  let session: string;
  try {
    session = await open(project, event, options);
  } catch (error) {
    if (error instanceof SovaraConfigError) {
      const kept = { ...state, pending_project: null };
      save(event.session_id, kept);
      return [kept, `Sovara couldn't switch this session to the project ${project}: the server refused `
        + `it (check the name and your access). The session still records to ${state.project}.`];
    }
    if (error instanceof RecordingError) return [state, null];
    throw error;
  }
  try {
    await withShortRetries(() => closeRecording(state.session, { fetch: options.fetch }));
  } catch {
    // The old recording expires on its own.
  }
  const switched = {
    ...state, session, project, project_source: SWITCHED, pending_project: null, turn: null, lessons: null,
    // Switching back to a project reopens its trace, whose input is already set.
    input_set: (state.input_projects ?? []).includes(project),
  };
  save(event.session_id, switched);
  return [switched, null];
}

/** Open the session's recording and save its state; the project is kept for the session. */
async function newState(event: SessionEvent, options: Options): Promise<ProjectState> {
  const [project, source] = projectChoice(event, true);
  const state = {
    session: await open(project, event, options),
    project,
    project_source: source,
    turn: null,
    prompt: null,
    input_set: false,
    // Where Claude Code started; commands run from its Bash tool don't get CLAUDE_PROJECT_DIR.
    project_dir: process.env.CLAUDE_PROJECT_DIR?.trim() || cwdOf(event),
  };
  save(event.session_id, state);
  return state;
}

/**
 * Set the trace input or output of the resumed recording; a failure only leaves it unset. The
 * SDK's integration module has no helper for it, so this uses SovaraClient.log() with the
 * signed-in credential.
 */
async function logTraceIo(project: string, field: "traceInput" | "traceOutput", text: string, options: Options) {
  const traceId = getTraceId();
  if (!traceId) return;
  try {
    await new SovaraClient({ projectName: project, fetch: options.fetch }).log({ traceId, [field]: text });
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`[sovara] Failed to send the trace ${field} error_type=${type}`);
  }
}

/**
 * Open the session's recording, or keep it on resume, clear and compact. Resolves to context
 * telling Claude where its lessons come from; compaction drops it, so every SessionStart adds it.
 */
async function sessionStart(event: SessionEvent, options: Options) {
  prune();
  const state = await active(event, options);
  return context("SessionStart", sessionContext(state.project));
}

function beginTurn(
  state: ProjectState, prompt: string, first: boolean, options: Options,
): Promise<string | null> {
  return withShortRetries(() => resumeRecording(state.session, async () => {
    await startTurn(prompt);
    // The session's first prompt is the trace input shown in the trace list.
    if (first) await logTraceIo(state.project, "traceInput", prompt, options);
    return exportRecording();
  }, { fetch: options.fetch }));
}

/**
 * The lessons for a question, retrieved in the handle's recording. The SDK retries a timed-out
 * retrieval, so this waits only until deadline (epoch ms); the process exits soon
 * after, ending a retrieval still running.
 */
async function retrieve(handle: string, question: string, options: Options, deadline: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LessonsTimeout()), deadline - Date.now());
  });
  try {
    return await Promise.race([
      resumeRecording(handle, () => retrieveLessons(question), { fetch: options.fetch }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Start a turn for the prompt and resolve to the lessons that match it as extra context. */
async function userPromptSubmit(event: SessionEvent, options: Options) {
  const deadline = Date.now() + LESSONS_TIMEOUT_MS;
  // SessionStart may not have opened the recording; the trace key is stable, so open it now.
  let state = await active(event, options);
  let note: string | null = null;
  if (state.pending_project) [state, note] = await switchProject(event, state, options);
  const prompt = String(event.prompt ?? "");
  // The plugin's informational commands are recorded but get no lessons and don't count. One sets
  // the trace input only until the first real prompt replaces it.
  const ownCommand = infoCommand(prompt);
  // State from before input_set existed set the input with its first prompt.
  const inputSet = state.input_set ?? state.prompt !== null;
  const first = !inputSet;
  let turn: string | null;
  try {
    turn = await beginTurn(state, prompt, first, options);
  } catch (error) {
    // Only a recording the exec server lost (e.g. after a restart) is reopened; a passing
    // failure must not open a second recording of the session.
    const lost = (error instanceof SovaraConfigError && error.status === 403)
      || (error instanceof RecordingError && LOST_RECORDING.has(error.code));
    if (!lost) throw error;
    state = { ...state, session: await open(state.project, event, options) };
    turn = await beginTurn(state, prompt, first, options);
  }
  // Saved before retrieving lessons, so later steps join this turn even if retrieval fails.
  // The transcript offset marks where the next model responses start; after the first turn only
  // stop() moves it, so a response written after a Stop counts toward the next reply.
  const saved = {
    ...state,
    turn,
    prompt,
    input_set: inputSet || !ownCommand,
    lessons: null,
    prompts: (state.prompts ?? 0) + (ownCommand ? 0 : 1),
    transcript_offset: state.transcript_offset ?? transcriptSize(event),
  };
  if (saved.input_set && !(saved.input_projects ?? []).includes(saved.project)) {
    saved.input_projects = [...(saved.input_projects ?? []), saved.project];
  }
  save(event.session_id, saved);
  let lessons = null;
  if (prompt && !ownCommand) {
    try {
      lessons = await retrieve(turn ?? state.session, prompt, options, deadline);
    } catch (error) {
      if (!(error instanceof RecordingError || error instanceof LessonsTimeout)) throw error;
    }
  }
  if (!lessons) return note ? context("UserPromptSubmit", note) : null;
  // Kept until Stop, which records them as part of the input of the turn's model step.
  save(event.session_id, {
    ...saved,
    lessons: { text: lessons.text, retrieval_id: lessons.retrieval_id },
    prompts_with_lessons: (saved.prompts_with_lessons ?? 0) + 1,
  });
  return context("UserPromptSubmit", note ? `${note}\n\n${lessons.text}` : lessons.text);
}

/** Record a step; for a reply, also set the trace output to it. */
async function record(
  state: SessionState, call: Call, outcome: Outcome, options: Options, execution?: Execution, traceOutput?: string,
) {
  await withShortRetries(() => resumeRecording(state.turn ?? state.session, async () => {
    await recordStep(call, outcome, { execution });
    if (traceOutput !== undefined && state.project) await logTraceIo(state.project, "traceOutput", traceOutput, options);
  }, { fetch: options.fetch }));
}

function toolCall(event: HookEvent): Call {
  const args = jsonValue(event.tool_input);
  return {
    kind: "tool",
    name: String(event.tool_name ?? "tool"),
    arguments: (args && typeof args === "object" && !Array.isArray(args) ? args : { input: args }) as JsonObject,
    call_id: String(event.tool_use_id ?? "").trim() || null,
    metadata: { source: "claude-code" },
  };
}

async function postToolUse(event: SessionEvent, options: Options) {
  const state = load(event.session_id);
  if (state) await record(state, toolCall(event), { status: "success", output: jsonValue(event.tool_response) }, options);
  return null;
}

async function postToolUseFailure(event: SessionEvent, options: Options) {
  const state = load(event.session_id);
  const outcome: Outcome = { status: "error", error: { type: "ToolError", message: String(event.error ?? "") } };
  if (state) await record(state, toolCall(event), outcome, options);
  return null;
}

/**
 * Record Claude's reply to the turn's prompt as a model step, with the lessons it received. The
 * model and token counts come from the turn's responses in the session transcript; the reply
 * becomes the trace output.
 */
async function stop(event: SessionEvent, options: Options) {
  const state = loadState(event);
  const reply = String(event.last_assistant_message ?? "");
  if (!state || !reply || event.stop_hook_active) return null;
  const messages = state.prompt ? [textMessage("user", state.prompt)] : [];
  const { responses, end } = modelResponses(event, state.transcript_offset ?? 0);
  const call: Call = {
    kind: "llm",
    provider: "anthropic",
    model: model(responses),
    input: { format: "conversation", messages },
    metadata: { source: "claude-code" },
  };
  const lessons = state.lessons;
  // Claude Code added the lessons to the prompt. Reporting them as a user message after it, as
  // the SDK expects, ties the retrieval to this step.
  const execution: Execution | undefined = lessons
    ? {
      input: { format: "conversation", messages: [...messages, textMessage("user", lessons.text)] },
      injected_retrieval_id: lessons.retrieval_id,
    }
    : undefined;
  const outcome: Outcome = {
    status: "success",
    output: { message: textMessage("assistant", reply), usage: usage(responses) },
  };
  // A command's output, such as /status, isn't the session's result.
  await record(state, call, outcome, options, execution, infoCommand(state.prompt ?? "") ? undefined : reply);
  // A retrieval belongs to one step, and a later reply in the turn counts only new responses.
  save(event.session_id, { ...state, lessons: null, transcript_offset: end });
  return null;
}

/**
 * Close the session's recording, keeping its state for `claude --resume`: a resumed session reopens
 * its trace in the same project (see sessionStart()), and prune() forgets the state after a week.
 */
async function sessionEnd(event: SessionEvent, options: Options) {
  const state = load(event.session_id);
  if (!state || state.closed) return null;
  save(event.session_id, { ...state, closed: true });
  await withShortRetries(() => closeRecording(state.session, { fetch: options.fetch }));
  return null;
}

const HANDLERS: Record<string, Handler> = {
  SessionStart: sessionStart,
  UserPromptSubmit: userPromptSubmit,
  PostToolUse: postToolUse,
  PostToolUseFailure: postToolUseFailure,
  Stop: stop,
  SessionEnd: sessionEnd,
};

/**
 * Run the handler for one hook event; resolve to text for Claude Code, or null.
 *
 * Never rejects: a failure is logged by type only and the session continues unrecorded.
 */
export async function handle(event: HookEvent, options: Options = {}): Promise<string | null> {
  const handler = HANDLERS[String(event.hook_event_name)];
  if (!handler || !event.session_id) return null;
  try {
    const output = await handler(event as SessionEvent, options);
    // The hook process exits right after; let reports queued in the background finish.
    await flushRecordings(FLUSH_MS);
    return output;
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`[sovara] Claude Code hook failed event=${String(event.hook_event_name)} error_type=${type}`);
    return null;
  }
}

/**
 * Resolve to the lessons for a question, retrieved in the calling session's recording, or reject
 * with LessonsTimeout. Claude Code passes the session ID to the commands Claude runs in
 * CLAUDE_CODE_SESSION_ID.
 */
export async function findLessons(question: string, options: Options = {}): Promise<string> {
  const deadline = Date.now() + LESSONS_TIMEOUT_MS;
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID?.trim();
  if (!sessionId) return NO_SESSION_ID;
  const state = load(sessionId);
  if (!state) return NO_SESSION;
  const found = await retrieve(state.turn ?? state.session, question, options, deadline);
  return found ? found.text : NO_LESSONS;
}
