"""Record Claude Code sessions in Sovara and add relevant lessons to each prompt.

Claude Code runs ``sovara-claude-code hook`` for each hook event (see the plugin in this
package's ``plugin/`` directory). ``handle(event)`` is the same entry point for tests.
"""

from typing import Any

__all__ = ["handle"]


def __getattr__(name: str) -> Any:
    # Imported on first use, so `sovara-claude-code statusline` doesn't load the SDK.
    if name == "handle":
        from sovara_claude_code._hooks import handle

        return handle
    raise AttributeError(name)
