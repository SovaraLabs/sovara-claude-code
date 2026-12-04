# Changelog

## Unreleased

- Lessons are retrieved within 20 s of the prompt, retries included, outside the short limit used
  for recording, so they reach prompts reliably; the plugin gives prompts 30 s.
- At session start Claude learns that lessons arrive with each prompt, and can look up lessons
  for another question with `sovara-claude-code lessons "<question>"`.
- The trace's input is the session's first prompt and its output the latest reply.
- Each reply's model step records the model and the turn's token usage from the transcript.
- Behavior change: the default project is the Git repository's name, the same for everyone who
  clones it, instead of the folder's. A folder named differently from its repository now records
  to the repository's project; set `SOVARA_PROJECT` (for example in `.claude/settings.json`) to
  choose the project.

## 0.2.0

- First release: record Claude Code sessions (prompts as turns, tool calls, replies) through
  the `sovara-recording` plugin's hooks, and add matching lessons to each prompt.
- Each hook waits up to 4 s, before it exits, for step reports the SDK sends in the background.
- Each turn's model step records the lessons added to its prompt, so the trace shows which
  lessons Claude received.
