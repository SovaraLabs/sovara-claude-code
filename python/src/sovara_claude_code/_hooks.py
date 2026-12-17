"""Record a Claude Code session in Sovara from its hook events.

Hooks run as separate processes, so the session's recording is shared through a handle
(``sovara.open_recording``) kept in the session's state file. A hook never blocks Claude Code:
failures are swallowed, and recording requests run inside short_retries(), which gives each up
after 5 s. Lesson retrieval asks the organization's helper model and gets longer.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from typing import Any

import httpx

import sovara
from sovara import (
    ConversationInput,
    ConversationOutput,
    ErrorInfo,
    ErrorOutcome,
    Execution,
    LessonContext,
    LlmCall,
    Message,
    SuccessOutcome,
    TextBlock,
    ToolCall,
    Usage,
)
from sovara.integration import flush_recordings, json_value, log_trace_io, short_retries
from sovara_claude_code import _project, _state

logger = logging.getLogger("sovara_claude_code")

# Lesson retrieval, retries included, ends this long after the hook starts, leaving room in the
# 30 s Claude Code gives UserPromptSubmit (hooks/hooks.json) for starting the turn and flushing.
LESSONS_TIMEOUT_SECONDS = 15.0  # Same in typescript/src/hooks.ts.
# How long a hook waits, before exiting, for reports the SDK sends in the background.
FLUSH_SECONDS = 5.0

# Added to the context at session start, so Claude relies on the lessons the hooks add instead
# of searching for them.
SESSION_CONTEXT = (
    "Sovara project: {project}. Sovara adds the lessons that apply to each prompt to the "
    "context automatically. To look up lessons for a different question during the task, run "
    '`sovara-claude-code find-lessons "<question>"` once instead of searching with the sovara CLI.'
)
SWITCHED = "a switch in this session"
NO_SESSION_ID = (
    "Claude Code did not pass the session ID (CLAUDE_CODE_SESSION_ID); update Claude Code."
)
NO_LESSONS = "No Sovara lessons apply to this question."
# This plugin's informational slash commands (plugin/commands). /propose-lesson and /fix-issue
# are real tasks and are treated like any prompt.
INFO_COMMANDS = {
    f"/sovara:{name}" for name in ("status", "projects", "use-project", "find-lessons")
}


def info_command(prompt: str) -> bool:
    """Return whether the prompt runs one of this plugin's informational slash commands."""
    return (prompt.split(maxsplit=1) or [""])[0] in INFO_COMMANDS


# Errors meaning the recording no longer exists. A write token the server no longer knows
# is a SovaraConfigError with HTTP 403.
_LOST_RECORDING = {"recording_inactive", "not_found"}


class LessonsTimeout(Exception):
    """Lesson retrieval did not finish in time."""


def _recording_lost(exc: Exception) -> bool:
    if isinstance(exc, sovara.SovaraConfigError):
        return exc.status_code == 403
    return isinstance(exc, sovara.RecordingError) and exc.code in _LOST_RECORDING


def _text_message(role: str, text: str) -> Message:
    return Message(role=role, content=(TextBlock(text=text),))  # type: ignore[arg-type]


def _context(event_name: str, text: str) -> str:
    return json.dumps(
        {"hookSpecificOutput": {"hookEventName": event_name, "additionalContext": text}}
    )


def _transcript_size(event: dict[str, Any]) -> int:
    try:
        return os.path.getsize(str(event.get("transcript_path") or ""))
    except OSError:
        return 0


def _model_responses(event: dict[str, Any], offset: int) -> tuple[list[dict[str, Any]], int]:
    """Return the main agent's model responses in the transcript's complete lines after offset.

    Claude Code writes each content block of a response as its own line, repeating the
    response's ID, model and usage, so responses are keyed by ID to count each once.

    Returns:
        The responses, and the offset after the last complete line, where the next reply's
        responses start.
    """
    try:
        with open(str(event.get("transcript_path") or ""), "rb") as transcript:
            transcript.seek(offset)
            data = transcript.read()
    except OSError:
        return [], offset
    # A line still being written belongs to the next reply.
    complete = data[: data.rfind(b"\n") + 1]
    responses: dict[str, dict[str, Any]] = {}
    for line in complete.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get("type") != "assistant":
            continue
        message = entry.get("message")
        if not entry.get("isSidechain") and isinstance(message, dict) and message.get("id"):
            responses[str(message["id"])] = message
    return list(responses.values()), offset + len(complete)


def _model(responses: list[dict[str, Any]]) -> str | None:
    # Messages Claude Code writes itself, such as API errors, carry the model "<synthetic>".
    models = [r.get("model") for r in responses if r.get("model") not in (None, "<synthetic>")]
    return str(models[-1]) if models else None


def _usage(responses: list[dict[str, Any]]) -> Usage | None:
    """Return the token counts of the turn's model responses added together."""
    usages = [r["usage"] for r in responses if isinstance(r.get("usage"), dict)]
    if not usages:
        return None

    def total(field: str) -> int:
        return sum(int(usage.get(field) or 0) for usage in usages)

    return Usage(
        input_tokens=total("input_tokens"),
        output_tokens=total("output_tokens"),
        cache_read_tokens=total("cache_read_input_tokens"),
        cache_write_tokens=total("cache_creation_input_tokens"),
    )


TRACE_NAME_LENGTH = 80
DEFAULT_TRACE_NAME = "Claude Code session"


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = (b.get("text") for b in content if isinstance(b, dict) and b.get("type") == "text")
        return "\n".join(part for part in parts if isinstance(part, str))
    return ""


def _first_prompt(transcript_path: Any) -> str:
    """Return the session's first prompt from its transcript, or "" before it is written."""
    if not isinstance(transcript_path, str) or not transcript_path:
        return ""
    try:
        with open(transcript_path, encoding="utf-8") as transcript:
            for line in transcript:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict) or entry.get("type") != "user":
                    continue
                message = entry.get("message")
                # Meta entries and compaction summaries are not prompts the user typed.
                if entry.get("isMeta") or entry.get("isCompactSummary"):
                    continue
                if not isinstance(message, dict):
                    continue
                # Tool results have no text; commands and caveats are tagged with "<".
                text = _text(message.get("content")).strip()
                if text and not text.startswith("<"):
                    return text
    except (OSError, UnicodeDecodeError):
        return ""
    return ""


def _trace_name(event: dict[str, Any], prompt: str) -> str:
    """Name the trace after the session's first prompt, on one line and shortened.

    Opening a trace again renames it, so every open of a session's trace must send the same
    name: the first prompt comes from the transcript, or is this prompt when it has none yet.
    """
    line = " ".join((_first_prompt(event.get("transcript_path")) or prompt).split())
    if len(line) > TRACE_NAME_LENGTH:
        return f"{line[: TRACE_NAME_LENGTH - 1].rstrip()}…"
    return line or DEFAULT_TRACE_NAME


def _open(
    project: str, event: dict[str, Any], prompt: str, http_client: httpx.Client | None
) -> str:
    """Open a recording of the session's trace; the same session always gets the same trace.

    The recording opens at a prompt, so the trace is named after the session's first prompt.
    """
    with short_retries():
        return sovara.open_recording(
            project_name=project,
            name=_trace_name(event, prompt),
            trace_id=f"claude-code:{event['session_id']}",
            agent_token=os.environ.get("SOVARA_AGENT_TOKEN") or None,
            http_client=http_client,
        )


def _reopen(
    event: dict[str, Any], state: dict[str, Any], prompt: str, http_client: httpx.Client | None
) -> dict[str, Any]:
    """Open or reopen the session's trace in its own project, keeping its input and counters."""
    session = _open(state["project"], event, prompt, http_client)
    state = {**state, "session": session, "turn": None, "closed": False}
    _state.save(event["session_id"], state)
    return state


def _active(
    event: dict[str, Any], state: dict[str, Any], prompt: str, http_client: httpx.Client | None
) -> dict[str, Any]:
    """Return the state of the session's open recording, opening or reopening it at a prompt."""
    if state.get("session") and not state.get("closed"):
        return state
    return _reopen(event, state, prompt, http_client)


def _switch(
    event: dict[str, Any], state: dict[str, Any], prompt: str, http_client: httpx.Client | None
) -> tuple[dict[str, Any], str | None]:
    """Move the session to the project `use-project` chose, at the start of a turn.

    The project is part of the trace's identity, so the session continues in a trace there; the
    current recording is closed. A project the server refuses is dropped and the session stays
    where it is; a failure that may pass leaves the switch for the next prompt.

    Returns:
        The state, and a note for Claude when the switch was refused.
    """
    project, current = state["pending_project"], state["project"]
    try:
        session = _open(project, event, prompt, http_client)
    except sovara.SovaraConfigError:
        _state.save(event["session_id"], {**state, "pending_project": None})
        note = (
            f"Sovara couldn't switch this session to the project {project}: the server refused "
            f"it (check the name and your access). The session still records to {current}."
        )
        return {**state, "pending_project": None}, note
    except (sovara.RecordingError, httpx.HTTPError):
        return state, None
    if state.get("session") and not state.get("closed"):
        try:
            with short_retries():
                sovara.close_recording(state["session"], http_client=http_client)
        except (sovara.RecordingError, sovara.SovaraConfigError, httpx.HTTPError):
            pass  # The old recording expires on its own.
    switched = {
        **state,
        "session": session,
        "project": project,
        "project_source": SWITCHED,
        "pending_project": None,
        "turn": None,
        "lessons": None,
        "closed": False,
    }
    _state.save(event["session_id"], switched)
    return switched, None


def _new_state(event: dict[str, Any]) -> dict[str, Any]:
    """Return a new session's state; the project is kept for the session.

    The recording opens at the first prompt (_active()), which names the trace.
    """
    project, source = _project.project_choice(event, in_session=True)
    state = {
        "session": None,
        "project": project,
        "project_source": source,
        "turn": None,
        "prompt": None,
        # Projects whose trace input the session has set; switching back to one keeps it.
        "input_projects": [],
        # Where Claude Code started; commands run from its Bash tool don't get CLAUDE_PROJECT_DIR.
        "project_dir": os.environ.get("CLAUDE_PROJECT_DIR", "").strip() or _project.cwd_of(event),
    }
    _state.save(event["session_id"], state)
    return state


def session_start(event: dict[str, Any], http_client: httpx.Client | None = None) -> str | None:
    """Choose the session's project, or keep it on resume, clear and compact.

    The first prompt opens the recording. Returns context telling Claude where its lessons come
    from; compaction drops it, so every SessionStart adds it again.
    """
    del http_client
    _state.prune()
    state = _state.load(event["session_id"]) or _new_state(event)
    return _context("SessionStart", SESSION_CONTEXT.format(project=state["project"]))


def _start_turn(
    session: str, prompt: str, first: bool, http_client: httpx.Client | None
) -> str | None:
    with short_retries(), sovara.resume_recording(session, http_client=http_client):
        sovara.start_turn(turn_input=prompt)
        if first:
            # The session's first prompt is the trace input shown in the trace list.
            log_trace_io("input", prompt)
        return sovara.export_recording()


def _retrieve(
    handle: str, context: str, http_client: httpx.Client | None, deadline: float
) -> LessonContext | None:
    """Retrieve lessons in the handle's recording, giving up at deadline (monotonic).

    The SDK retries a timed-out retrieval and waits out a server's Retry-After, so retrieval
    runs on a daemon thread that is abandoned at the deadline; the hook process exits soon after.

    Raises:
        LessonsTimeout: Retrieval did not finish in time.
    """
    outcome: dict[str, Any] = {}

    def run() -> None:
        try:
            with sovara.resume_recording(handle, http_client=http_client):
                outcome["lessons"] = sovara.retrieve_lessons(context)
        except BaseException as exc:  # Re-raised in the calling thread.
            outcome["error"] = exc

    worker = threading.Thread(target=run, name="sovara-lessons", daemon=True)
    worker.start()
    worker.join(max(deadline - time.monotonic(), 0))
    if worker.is_alive():
        raise LessonsTimeout
    if "error" in outcome:
        raise outcome["error"]
    return outcome.get("lessons")


def user_prompt_submit(
    event: dict[str, Any], http_client: httpx.Client | None = None
) -> str | None:
    """Start a turn for the prompt and return the lessons that match it as extra context."""
    deadline = time.monotonic() + LESSONS_TIMEOUT_SECONDS
    session_id = event["session_id"]
    prompt = str(event.get("prompt") or "")
    state = _state.load(session_id) or _new_state(event)
    note = None
    # A switch opens the new project's recording, so it comes before opening the current one.
    if state.get("pending_project"):
        state, note = _switch(event, state, prompt, http_client)
    # The trace key is stable, so a resumed session or a failed open continues the same trace.
    state = _active(event, state, prompt, http_client)
    # The plugin's informational commands are recorded but get no lessons and don't count. One
    # sets the trace input only until the first real prompt replaces it.
    own_command = info_command(prompt)
    first = state["project"] not in state["input_projects"]
    try:
        turn = _start_turn(state["session"], prompt, first, http_client)
    except (sovara.RecordingError, sovara.SovaraConfigError) as exc:
        # Only a recording the exec server lost (e.g. after a restart) is reopened; a passing
        # failure must not open a second recording of the session.
        if not _recording_lost(exc):
            raise
        state = {**state, "session": _open(state["project"], event, prompt, http_client)}
        turn = _start_turn(state["session"], prompt, first, http_client)
    # Saved before retrieving lessons, so later steps join this turn even if retrieval fails.
    # The transcript offset marks where the next model responses start; after the first turn
    # only stop() moves it, so a response written after a Stop counts toward the next reply.
    prompts = int(state.get("prompts") or 0) + (not own_command)
    state = {
        **state,
        "turn": turn,
        "prompt": prompt,
        "lessons": None,
        "prompts": prompts,
    }
    if first and not own_command:
        state["input_projects"] = [*state["input_projects"], state["project"]]
    state.setdefault("transcript_offset", _transcript_size(event))
    _state.save(session_id, state)
    try:
        handle = turn or state["session"]
        wanted = prompt and not own_command
        lessons = _retrieve(handle, prompt, http_client, deadline) if wanted else None
    except (sovara.RecordingError, sovara.SovaraConfigError, LessonsTimeout):
        lessons = None
    if lessons is None:
        return _context("UserPromptSubmit", note) if note else None
    # Kept until Stop, which records them as part of the input of the turn's model step.
    _state.save(
        session_id,
        {
            **state,
            "lessons": {"text": lessons.text, "retrieval_id": lessons.retrieval_id},
            "prompts_with_lessons": int(state.get("prompts_with_lessons") or 0) + 1,
        },
    )
    text = f"{note}\n\n{lessons.text}" if note else lessons.text
    return _context("UserPromptSubmit", text)


def _record(
    state: dict[str, Any],
    call: Any,
    outcome: Any,
    http_client: httpx.Client | None,
    *,
    execution: Execution | None = None,
) -> None:
    handle = state.get("turn") or state["session"]
    with short_retries(), sovara.resume_recording(handle, http_client=http_client):
        sovara.record_step(call, outcome, execution=execution)


def _tool_call(event: dict[str, Any]) -> ToolCall:
    arguments = json_value(event.get("tool_input"))
    return ToolCall(
        name=str(event.get("tool_name") or "tool"),
        arguments=arguments if isinstance(arguments, dict) else {"input": arguments},
        call_id=str(event.get("tool_use_id") or "").strip() or None,
        metadata={"source": "claude-code"},
    )


def post_tool_use(event: dict[str, Any], http_client: httpx.Client | None = None) -> str | None:
    """Record a tool call that succeeded."""
    state = _state.load(event["session_id"])
    if state is not None and state.get("session"):
        outcome = SuccessOutcome(output=json_value(event.get("tool_response")))
        _record(state, _tool_call(event), outcome, http_client)
    return None


def post_tool_use_failure(
    event: dict[str, Any], http_client: httpx.Client | None = None
) -> str | None:
    """Record a tool call that failed or was interrupted."""
    state = _state.load(event["session_id"])
    if state is not None and state.get("session"):
        error = ErrorInfo(type="ToolError", message=str(event.get("error") or ""))
        _record(state, _tool_call(event), ErrorOutcome(error=error), http_client)
    return None


def stop(event: dict[str, Any], http_client: httpx.Client | None = None) -> str | None:
    """Record Claude's reply as the turn's model step and end the turn with it as its output.

    The model step carries the lessons the prompt received, and its model and token counts
    come from the turn's responses in the session transcript. The reply becomes the trace
    output. The turn handle is cleared even if recording fails, so the next prompt starts a
    fresh turn.
    """
    session_id = event["session_id"]
    state = _state.load(session_id)
    reply = str(event.get("last_assistant_message") or "")
    if state is None or not state.get("session") or not reply or event.get("stop_hook_active"):
        return None
    prompt = str(state.get("prompt") or "")
    messages = (_text_message("user", prompt),) if prompt else ()
    responses, offset = _model_responses(event, int(state.get("transcript_offset") or 0))
    call = LlmCall(
        provider="anthropic",
        model=_model(responses),
        input=ConversationInput(messages=messages),
        metadata={"source": "claude-code"},
    )
    output = ConversationOutput(message=_text_message("assistant", reply), usage=_usage(responses))
    lessons = state.get("lessons")
    # Claude Code added the lessons to the prompt. Reporting them as a user message after it, as
    # the SDK expects, ties the retrieval to this step.
    execution = (
        Execution(
            input=ConversationInput(messages=(*messages, _text_message("user", lessons["text"]))),
            injected_retrieval_id=lessons["retrieval_id"],
        )
        if lessons
        else None
    )
    turn = state.get("turn")
    # The turn ends here, a retrieval belongs to one step, and a later reply counts only new
    # responses. A later Stop without a new prompt records its reply outside any turn.
    _state.save(session_id, {**state, "turn": None, "lessons": None, "transcript_offset": offset})
    handle = turn or state["session"]
    with short_retries(), sovara.resume_recording(handle, http_client=http_client):
        step = None
        try:
            step = sovara.record_step(call, SuccessOutcome(output=output), execution=execution)
            # A command's output, such as /status, isn't the session's result.
            if not info_command(prompt):
                log_trace_io("output", reply)
        finally:
            if turn:
                # The end is queued behind the step and sent before the hook exits
                # (flush_recordings in handle()); a failure is logged by the SDK, not raised.
                sovara.end_turn(reply, step=step)
    return None


def session_end(event: dict[str, Any], http_client: httpx.Client | None = None) -> str | None:
    """Close the session's recording, keeping its state for `claude --resume`.

    A resumed session reopens its trace in the same project (see session_start()); prune()
    forgets the state after a week.
    """
    session_id = event["session_id"]
    state = _state.load(session_id)
    if state is None or not state.get("session") or state.get("closed"):
        return None
    _state.save(session_id, {**state, "closed": True})
    with short_retries():
        sovara.close_recording(state["session"], http_client=http_client)
    return None


HANDLERS = {
    "SessionStart": session_start,
    "UserPromptSubmit": user_prompt_submit,
    "PostToolUse": post_tool_use,
    "PostToolUseFailure": post_tool_use_failure,
    "Stop": stop,
    "SessionEnd": session_end,
}


def handle(event: dict[str, Any], http_client: httpx.Client | None = None) -> str | None:
    """Run the handler for one hook event; return text for Claude Code, or None.

    Never raises: a failure is logged by type only and the session continues unrecorded.
    """
    handler = HANDLERS.get(str(event.get("hook_event_name")))
    if handler is None or not event.get("session_id"):
        return None
    try:
        return handler(event, http_client)
    except Exception as exc:
        logger.warning(
            "Sovara Claude Code hook failed event=%s error_type=%s",
            event.get("hook_event_name"),
            type(exc).__name__,
        )
        return None
    finally:
        # The hook process exits right after; let reports queued in the background finish,
        # such as a turn's end queued before its step failed to record.
        flush_recordings(FLUSH_SECONDS)


def find_lessons(question: str, http_client: httpx.Client | None = None) -> str:
    """Return the lessons for a question, retrieved in the calling session's recording.

    Claude Code passes the session ID to the commands Claude runs in CLAUDE_CODE_SESSION_ID.

    Raises:
        SovaraConfigError: The server rejected the request.
        RecordingError: The server did not answer.
        LessonsTimeout: Retrieval took longer than LESSONS_TIMEOUT_SECONDS.
    """
    deadline = time.monotonic() + LESSONS_TIMEOUT_SECONDS
    session_id = os.environ.get("CLAUDE_CODE_SESSION_ID", "").strip()
    if not session_id:
        return NO_SESSION_ID
    state = _state.load(session_id)
    if state is None or not state.get("session"):
        return _state.NO_SESSION
    found = _retrieve(state.get("turn") or state["session"], question, http_client, deadline)
    return found.text if found else NO_LESSONS
