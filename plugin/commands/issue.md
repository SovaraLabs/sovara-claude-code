---
description: Work on one of your project's Sovara issues, or list the open ones
argument-hint: "[issue number]"
allowed-tools: Bash(sovara-claude-code project:*), Bash(sovara issues list:*), Bash(sovara issues get:*), Bash(sovara issues comment:*)
---

The current Sovara project:
!`sovara-claude-code project --name`

Issue number: "$ARGUMENTS"

- With no number, run `sovara issues list --project-id "<project>"` and show the open issues as a
  short list (number, title), then stop.
- With a number, run `sovara issues get <number> --project-id "<project>"`, then fix what the issue
  describes in this repository. When you are done, add a comment that says what you changed with
  `sovara issues comment <number> --project-id "<project>" --body "<summary>"`. Close the issue with
  `sovara issues close` only if the user asks you to.
