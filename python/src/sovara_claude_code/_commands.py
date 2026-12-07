"""Commands for the person using Claude Code: see and switch the session's Sovara project.

They run from Claude Code's slash commands (``plugin/commands``), from Claude's Bash tool or
from a terminal. Inside Claude Code, CLAUDE_CODE_SESSION_ID names the session they act on.
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import shutil
import subprocess
from typing import Any

import httpx

import sovara
from sovara.integration import short_retries
from sovara_claude_code import _hooks, _state
from sovara_claude_code._project import SAVE_SCOPES, project_choice, save_project

SWITCHED = "a switch in this session"
# A recording handle is the SDK's versioned token: this prefix and base64 JSON.
_HANDLE_PREFIX = "sovara-recording-1."


class UsageError(Exception):
    """Arguments the person can correct; the message is shown as is."""


def _project_dir(state: dict[str, Any] | None) -> str:
    """Return Claude Code's project directory as the session's hooks saw it, else the cwd."""
    return str((state or {}).get("project_dir") or os.getcwd())


def _session_id() -> str:
    return os.environ.get("CLAUDE_CODE_SESSION_ID", "").strip()


def _handle_fields(handle: str) -> dict[str, Any]:
    if not handle.startswith(_HANDLE_PREFIX):
        return {}
    encoded = handle[len(_HANDLE_PREFIX) :]
    try:
        fields = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    except (binascii.Error, ValueError):
        return {}
    return fields if isinstance(fields, dict) else {}


def project_url(state: dict[str, Any]) -> str | None:
    """Return the Sovara page of the session's project, or None when the handle does not say."""
    fields = _handle_fields(str(state.get("session") or ""))
    origin, project_id = fields.get("origin"), fields.get("project_id")
    if not (origin and project_id):
        return None
    return f"{str(origin).rstrip('/')}/project/{project_id}"


def trace_url(state: dict[str, Any]) -> str | None:
    """Return the Sovara page of the session's trace, or None when the handle does not say."""
    project, trace_id = project_url(state), _handle_fields(str(state["session"])).get("trace_id")
    return f"{project}/trace/{trace_id}" if project and trace_id else None


def status() -> str:
    """Describe the current session's recording: project, where it came from, trace and lessons."""
    session_id = _session_id()
    if not session_id:
        return "Not in a Claude Code session: run this from Claude Code (/sovara-recording:status)."
    state = _state.load(session_id)
    if state is None:
        return _hooks.NO_SESSION
    project = state.get("project") or "unknown"
    lines = [
        f"Sovara project: {project} (from {state.get('project_source') or 'an older version'})"
    ]
    for label, url in (
        ("Project page", project_url(state)),
        ("This session's trace", trace_url(state)),
    ):
        if url:
            lines.append(f"{label}: {url}")
    prompts, with_lessons = state.get("prompts", 0), state.get("prompts_with_lessons", 0)
    lines.append(f"Lessons added to {with_lessons} of {prompts} prompts in this session.")
    lines.append("Switch project: /sovara-recording:use-project <name> [--save local|team|user]")
    return "\n".join(lines)


def accessible_projects() -> list[dict[str, Any]] | None:
    """Return the projects the signed-in user can open, via the Sovara CLI, or None without it."""
    cli = shutil.which("sovara")
    if cli is None:
        return None
    try:
        result = subprocess.run(
            [cli, "projects"], capture_output=True, text=True, timeout=15, check=False
        )
        projects = json.loads(result.stdout).get("projects")
    except (OSError, subprocess.SubprocessError, ValueError, AttributeError):
        return None
    return projects if isinstance(projects, list) else None


def _list(current: str | None) -> list[str]:
    projects = accessible_projects()
    if projects is None:
        return ["Install and sign in to the Sovara CLI (`sovara login`) to list projects."]
    lines = ["Projects you can record to:"]
    for project in sorted(projects, key=lambda p: str(p.get("name", "")).lower()):
        name = str(project.get("name", ""))
        marker = "*" if name == current else " "
        traces = int(project.get("num_traces") or 0)
        lines.append(f" {marker} {name}  ({traces} trace{'' if traces == 1 else 's'})")
    lines.append(
        "Switch with: /sovara-recording:use-project <name>; add --create for a new project."
    )
    return lines


def _switch(session_id: str, state: dict[str, Any], project: str) -> dict[str, Any]:
    """Record the rest of the session in another project, closing the current recording.

    The project is part of the trace's identity, so the session continues in a new trace there.
    """
    session = _hooks._open(project, {"session_id": session_id}, None)
    try:
        with short_retries():
            sovara.close_recording(state["session"])
    except (sovara.RecordingError, sovara.SovaraConfigError, httpx.HTTPError):
        pass  # The old recording expires on its own.
    switched = {
        **state,
        "session": session,
        "project": project,
        "project_source": SWITCHED,
        "turn": None,
        "input_set": False,
        "lessons": None,
    }
    _state.save(session_id, switched)
    return switched


def _check_exists(name: str) -> None:
    """Refuse a name that isn't one of the user's projects, so a typo doesn't create a project.

    Raises:
        UsageError: The CLI lists the user's projects and the name isn't one of them.
    """
    projects = accessible_projects()
    if projects is None:
        return  # Without the CLI the name can't be checked; the server creates it if needed.
    names = [str(p.get("name", "")) for p in projects]
    if name in names:
        return
    close = [n for n in names if n.lower() == name.lower()]
    hint = f" Did you mean {close[0]}?" if close else ""
    raise UsageError(f"No project named {name}.{hint} Add --create to make a new one.")


def projects(cwd: str | None = None) -> str:
    """Show the project this session (or a new session here) records to, and the others."""
    session_id = _session_id()
    state = _state.load(session_id) if session_id else None
    cwd = cwd or _project_dir(state)
    if state and state.get("project"):
        current, source = state["project"], state.get("project_source") or "an older version"
        head = f"This session records to: {current} (from {source})"
    else:
        current, source = project_choice({"cwd": cwd})
        head = f"New sessions here record to: {current} (from {source})"
    return "\n".join([head, *_list(current)])


def use_project(args: list[str], cwd: str | None = None) -> str:
    """Record this session to a project, and optionally save the choice for new sessions.

    ``args`` is ``NAME ... [--save local|team|user] [--create]``; a name may contain spaces and
    ``--create`` allows a project that doesn't exist yet.

    Raises:
        UsageError: The arguments are invalid or name no project (see _check_exists()).
        SovaraConfigError: The server rejected the new recording.
        RecordingError: The server could not open the new recording.
    """
    session_id = _session_id()
    state = _state.load(session_id) if session_id else None
    cwd = cwd or _project_dir(state)
    current = state.get("project") if state else None
    scope = None
    if "--save" in args:
        at = args.index("--save")
        scope = args[at + 1] if at + 1 < len(args) else ""
        if scope not in SAVE_SCOPES:
            raise UsageError("--save takes local, team or user.")
        args = args[:at] + args[at + 2 :]
    create = "--create" in args
    args = [arg for arg in args if arg != "--create"]
    unknown = [arg for arg in args if arg.startswith("--")]
    if unknown:
        raise UsageError(f"Unknown option {unknown[0]}; use --save local|team|user or --create.")
    name = " ".join(args).strip()
    if not name:
        raise UsageError("Name the project: use-project <name> [--save local|team|user].")
    if name != current and not create:
        _check_exists(name)
    lines = []
    if state is not None and current != name:
        state = _switch(session_id, state, name)
        lines.append(f"This session now records to {name}.")
        url = trace_url(state)
        if url:
            lines.append(f"Its trace: {url}")
    elif state is not None:
        lines.append(f"This session already records to {name}.")
    if scope:
        try:
            path = save_project(name, scope, cwd)
        except ValueError as exc:  # The settings file isn't a JSON object.
            raise UsageError(str(exc)) from exc
        lines.append(f"Saved to {path}: new sessions there record to {name}.")
    elif state is None:
        lines.append("No recorded session to switch; add --save local|team|user to keep it.")
    return "\n".join(lines)
