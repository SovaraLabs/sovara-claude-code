"""Command line for the Claude Code plugin.

``sovara-claude-code hook`` reads one Claude Code hook event from stdin. The other commands are
for people and Claude: ``status``, ``projects``, ``use-project``, ``find-lessons`` and ``statusline``.
"""

from __future__ import annotations

import json
import sys

USAGE = """usage: sovara-claude-code <command>

  status                                    the session's project, links and lessons
  projects                                  the current project and the ones you can use
  use-project NAME [--save local|team|user] [--create]
                                            record this session to NAME; --save keeps it
  find-lessons QUESTION                     the team's lessons for a question
  statusline                                a short status for Claude Code's status line
  hook                                      run by the plugin's hooks"""


def _hook() -> int:
    """Run a hook and print its output for Claude Code; always exits 0."""
    from sovara_claude_code._hooks import handle

    try:
        event = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return 0
    output = handle(event) if isinstance(event, dict) else None
    if output:
        print(output)
    return 0


def _statusline() -> int:
    # Imports only the state file reader: Claude Code runs this on every status refresh.
    from sovara_claude_code._statusline import statusline

    try:
        event = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        event = {}
    print(statusline(event if isinstance(event, dict) else {}))
    return 0


def _run(command: str, args: list[str]) -> int:
    """Run a command that talks to the person; print its result, or its error and exit 1."""
    from sovara_claude_code import _commands
    from sovara_claude_code._hooks import find_lessons

    try:
        if command == "status":
            print(_commands.status())
        elif command == "projects":
            print(_commands.projects())
        elif command == "use-project":
            print(_commands.use_project(args))
        else:
            print(find_lessons(" ".join(args).strip()))
    except _commands.UsageError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"Sovara could not complete `{command}` ({type(exc).__name__}).", file=sys.stderr)
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    """Run the command named by the arguments."""
    args = sys.argv[1:] if argv is None else argv
    command, rest = (args[0], args[1:]) if args else ("", [])
    if args == ["hook"]:
        return _hook()
    if args == ["statusline"]:
        return _statusline()
    if command in ("status", "projects", "use-project") or (
        command == "find-lessons" and " ".join(rest).strip()
    ):
        return _run(command, rest)
    print(USAGE, file=sys.stderr)
    # Not 2: Claude Code treats a hook's exit code 2 as blocking.
    return 1


if __name__ == "__main__":
    sys.exit(main())
