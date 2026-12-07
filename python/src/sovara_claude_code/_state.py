"""Per-session state shared by the hook processes of one Claude Code session.

Each session has one JSON file holding its project, its recording handles, which carry a write
token, and the current turn's prompt, lessons and transcript offset: the file is private (0600),
written atomically, and never logged. The format is shared with the TypeScript integration
(``@sovara/claude-code``).
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any

# Shown when a session has no state, e.g. Sovara was off or not signed in when it started.
NO_SESSION = "Sovara is not recording this Claude Code session, so no lessons are available."

# A session whose SessionEnd never ran (a crash) is forgotten after this long.
STALE_AFTER_SECONDS = 7 * 24 * 3600
_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def state_dir() -> Path:
    """Return the state directory, ``~/.sovara/claude-code``.

    Not Claude Code's plugin data directory: Claude Code sets CLAUDE_PLUGIN_DATA only for hooks,
    and the ``find-lessons`` command Claude runs must find the same state.
    """
    return Path.home() / ".sovara" / "claude-code"


def _path(session_id: str) -> Path:
    if not _SAFE_ID.match(session_id):
        raise ValueError("Unsupported Claude Code session ID.")
    return state_dir() / f"{session_id}.json"


def load(session_id: str) -> dict[str, Any] | None:
    """Return the session's state, or None when it has none.

    State written by version 0.2.0 has no project and counts as none: the session continues in
    a new trace.
    """
    try:
        state = json.loads(_path(session_id).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    return state if isinstance(state, dict) and "project" in state else None


def save(session_id: str, state: dict[str, Any]) -> None:
    """Replace the session's state atomically, readable only by the current user."""
    path = _path(session_id)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(state, file)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def prune() -> None:
    """Delete state files of sessions that ended without SessionEnd."""
    cutoff = time.time() - STALE_AFTER_SECONDS
    for path in state_dir().glob("*.json"):
        try:
            if path.stat().st_mtime < cutoff:
                path.unlink()
        except OSError:
            continue
