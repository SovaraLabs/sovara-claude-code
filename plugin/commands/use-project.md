---
description: Record this session to another Sovara project; --save keeps the choice for new sessions
argument-hint: "<name> [--save local|team|user] [--create]"
allowed-tools: Bash(sovara-claude-code use-project:*)
---

Arguments: $ARGUMENTS

Run `sovara-claude-code use-project` with the arguments above: the project name as one
single-quoted argument, then any `--save local|team|user` or `--create` options as given.
Reply with the command's output exactly as it is, and nothing else; if it fails, show its message.
