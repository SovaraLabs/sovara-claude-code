"""Which Sovara project a Claude Code session records to, and where that choice is saved.

SOVARA_PROJECT wins: from a Claude Code settings file's env (team, personal or user scope) or the
environment. Otherwise the Git origin's name, the same in every clone and worktree, else the
repository's or working folder's name.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

# Where `project NAME --save` keeps the choice; Claude Code applies a settings file's env to
# every new session in its scope.
SAVE_SCOPES = {
    "local": ".claude/settings.local.json (you, this repository)",
    "team": ".claude/settings.json (everyone, this repository; commit it)",
    "user": "~/.claude/settings.json (you, every repository)",
}


def git(cwd: str, *args: str) -> str:
    try:
        result = subprocess.run(
            ["git", "-C", cwd, *args], capture_output=True, text=True, timeout=2, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout.strip()


def repository_name(cwd: str) -> str:
    """Return the name of the Git repository at cwd: its origin's, else its root folder's.

    The origin's name is the same for everyone who clones it, whatever folder or worktree
    they work in.
    """
    remote = git(cwd, "config", "--get", "remote.origin.url").rstrip("/")
    name = remote.rsplit("/", 1)[-1].rsplit(":", 1)[-1].removesuffix(".git")
    return name or Path(git(cwd, "rev-parse", "--show-toplevel")).name


def cwd_of(event: dict[str, Any]) -> str:
    return str(event.get("cwd") or os.getcwd())


def folder_project(event: dict[str, Any]) -> str:
    """Return SOVARA_PROJECT, else the working folder's name: version 0.2.0's project."""
    configured = os.environ.get("SOVARA_PROJECT", "").strip()
    return configured or Path(cwd_of(event)).name or "claude-code"


def _root(cwd: str) -> Path:
    """Return the directory whose .claude folder holds project settings.

    That is Claude Code's project directory: CLAUDE_PROJECT_DIR in hooks; commands pass the one
    their session recorded. Without either, the Git repository's root, else cwd.
    """
    configured = os.environ.get("CLAUDE_PROJECT_DIR", "").strip()
    return Path(configured or git(cwd, "rev-parse", "--show-toplevel") or cwd)


def settings_path(scope: str, cwd: str) -> Path:
    """Return the Claude Code settings file of a save scope."""
    if scope == "user":
        return Path.home() / ".claude" / "settings.json"
    name = "settings.local.json" if scope == "local" else "settings.json"
    return _root(cwd) / ".claude" / name


_ENV_SOURCE = "the SOVARA_PROJECT environment variable"


def saved_project(cwd: str) -> tuple[str, str] | None:
    """Return SOVARA_PROJECT from the Claude Code settings file that wins, and that file.

    Claude Code applies the first of these that sets it, over the environment: personal
    project settings, shared project settings, then user settings.
    """
    for scope in ("local", "team", "user"):
        try:
            settings = json.loads(settings_path(scope, cwd).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        env = settings.get("env") if isinstance(settings, dict) else None
        value = str(env.get("SOVARA_PROJECT") or "").strip() if isinstance(env, dict) else ""
        if value:
            return value, SAVE_SCOPES[scope].split(" (")[0]
    return None


def project_choice(event: dict[str, Any], *, in_session: bool = False) -> tuple[str, str]:
    """Return the project for a new session and where it comes from.

    SOVARA_PROJECT wins, then the Git origin's name, the repository folder's and the working
    folder's. In a session, Claude Code has already put the winning SOVARA_PROJECT in the
    environment, including from settings this can't see (managed settings, --settings), so the
    environment decides and the files only name the source. Outside a session the files are
    read in Claude Code's order (see saved_project()), then the environment.
    """
    cwd = cwd_of(event)
    saved = saved_project(cwd)
    configured = os.environ.get("SOVARA_PROJECT", "").strip()
    if in_session and configured:
        return configured, saved[1] if saved and saved[0] == configured else _ENV_SOURCE
    if saved:
        return saved
    if configured:
        return configured, _ENV_SOURCE
    repository = repository_name(cwd)
    if repository:
        remote = git(cwd, "config", "--get", "remote.origin.url")
        return repository, "the Git origin's name" if remote else "the repository folder's name"
    return Path(cwd).name or "claude-code", "the working folder's name"


def save_project(project: str, scope: str, cwd: str) -> Path:
    """Set SOVARA_PROJECT in a settings file, keeping everything else in it."""
    path = settings_path(scope, cwd)
    try:
        settings = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        settings = {}
    if not isinstance(settings, dict):
        raise ValueError(f"{path} does not hold a JSON object.")
    env = settings.get("env")
    settings["env"] = {**(env if isinstance(env, dict) else {}), "SOVARA_PROJECT": project}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    return path
