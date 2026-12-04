"""Command line for the Claude Code plugin.

``sovara-claude-code hook`` reads one Claude Code hook event from stdin.
``sovara-claude-code lessons QUESTION`` prints the lessons for a question in the current session.
"""

from __future__ import annotations

import json
import sys

from sovara_claude_code._hooks import handle, lessons

USAGE = 'usage: sovara-claude-code hook | sovara-claude-code lessons "<question>"'


def _hook() -> int:
    """Run a hook and print its output for Claude Code; always exits 0."""
    try:
        event = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return 0
    output = handle(event) if isinstance(event, dict) else None
    if output:
        print(output)
    return 0


def _lessons(question: str) -> int:
    try:
        print(lessons(question))
    except Exception as exc:
        print(f"Sovara could not retrieve lessons ({type(exc).__name__}).", file=sys.stderr)
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    """Run the command named by the arguments."""
    args = sys.argv[1:] if argv is None else argv
    if args == ["hook"]:
        return _hook()
    question = " ".join(args[1:]).strip()
    if args[:1] == ["lessons"] and question:
        return _lessons(question)
    print(USAGE, file=sys.stderr)
    # Not 2: Claude Code treats a hook's exit code 2 as blocking.
    return 1


if __name__ == "__main__":
    sys.exit(main())
