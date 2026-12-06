# Changelog

## Unreleased

- End each turn with Claude's reply and the model step that produced it, so Sovara can judge
  finished turns. Requires `@sovara/sdk` 0.13 or newer (not yet released).
- Name each session's trace after its first prompt instead of "Claude Code session", and open
  the recording at that prompt, so a session without prompts records nothing.
- First release: record Claude Code sessions (prompts as turns, tool calls, replies) through
  the `sovara-recording` plugin's hooks, and add matching lessons to each prompt.
- Each hook waits up to 4 s, before it exits, for step reports the SDK sends in the background.
- Each turn's model step records the lessons added to its prompt, so the trace shows which
  lessons Claude received.
