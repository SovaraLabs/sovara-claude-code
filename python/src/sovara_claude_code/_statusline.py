"""Claude Code's status line: the session's project, read from its state file only.

Claude Code runs the status line command on every refresh, so it imports nothing that talks to
the network.
"""

from __future__ import annotations

from typing import Any

from sovara_claude_code import _state


def statusline(event: dict[str, Any]) -> str:
    """Return a short status for Claude Code's status line; reads no network."""
    session_id = str(event.get("session_id") or "")
    try:
        state = _state.load(session_id) if session_id else None
    except ValueError:
        state = None
    if state is None:
        return "Sovara: not recording"
    added = state.get("prompts_with_lessons", 0)
    return f"Sovara: {state.get('project')} · lessons on {added}/{state.get('prompts', 0)} prompts"
