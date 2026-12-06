---
description: Show the Sovara project, list the others, or switch this session to another one
argument-hint: "[name] [--save local|team|user] [--create]"
allowed-tools: Bash(sovara-claude-code project:*)
---

Arguments: $ARGUMENTS

Run `sovara-claude-code project`, adding the arguments above if there are any: the project name as
one single-quoted argument, then any `--save local|team|user` or `--create` options as given.
Reply with the command's output exactly as it is, and nothing else; if it fails, show its message.
