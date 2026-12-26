# Changelog

## 0.6.1

- `sovara-claude-code status` says when a session isn't being recorded and what to do about it,
  instead of showing the project without a trace link.

## 0.6.0

- Point Claude to the Sovara connector's `lessons_shell` tool for lessons on other questions, and
  remove the `sovara-claude-code find-lessons` command. The Sovara plugin's
  `/sovara:find-lessons` stays.

## 0.5.0

- Inside the Sovara plugin, sign in with the plugin's API key setting when `SOVARA_API_KEY` is not
  set, and point Claude to the Sovara connector's `retrieve` tool for lessons on other questions.
- With an API key, a session in a repository without a project creates the project first, if the
  key has the Create projects permission.
- Runs on Node.js 20 and newer.

## 0.4.0

- Breaking: the plugin is named `sovara`, so its commands are `/sovara:status` and so on. Reinstall it:
  `/plugin uninstall sovara-recording@sovara-claude-code`, then `/plugin install sovara@sovara-claude-code`.

## 0.3.0

- End each turn with Claude's reply and the model step that produced it, so Sovara can judge
  finished turns. Requires `@sovara/sdk` 0.13 or newer.
- Name each session's trace after its first prompt instead of "Claude Code session", and open
  the recording at that prompt, so a session without prompts records nothing.
- Lessons are retrieved within 15 s of the prompt, retries included, outside the short limit used
  for recording, so they reach prompts reliably; the plugin gives prompts 30 s.
- At session start Claude learns that lessons arrive with each prompt, and can look up lessons
  for another question with `sovara-claude-code find-lessons "<question>"`.
- The trace's input is the session's first prompt and its output the latest reply.
- Each reply's model step records the model and the turn's token usage from the transcript.
- Slash commands: `/sovara-recording:status`, `:projects`, `:use-project` (switch this session from the next prompt, and
  `--save` the choice), `:find-lessons`, `:propose-lesson` (a lesson proposal linked to the
  session's trace), `:issues` and `:fix-issue`. `sovara-claude-code statusline` shows the project
  in Claude Code's status line.
- The project can be saved in Claude Code's settings for you, your team or all your repositories.
  If the server refuses a switch (no access), the session stays in its project and Claude is told.
- The informational commands get no lessons. A resumed session (`claude --resume`) reopens its
  trace in the same project and keeps its trace input.
- Behavior change: the default project is the Git repository's name, the same for everyone who
  clones it, instead of the folder's. A folder named differently from its repository now records
  to the repository's project; set `SOVARA_PROJECT` (for example in `.claude/settings.json`) to
  choose the project.
- Sessions that were running during the upgrade from 0.2.0 continue in a new recording, in the
  project the new default chooses.

## 0.2.0

- First release: record Claude Code sessions (prompts as turns, tool calls, replies) through
  the `sovara-recording` plugin's hooks, and add matching lessons to each prompt.
- Each hook waits up to 4 s, before it exits, for step reports the SDK sends in the background.
- Each turn's model step records the lessons added to its prompt, so the trace shows which
  lessons Claude received.
