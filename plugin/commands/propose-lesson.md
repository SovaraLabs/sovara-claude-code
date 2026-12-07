---
description: Propose a rule or correction as a Sovara lesson; it goes live once your team applies it
argument-hint: "<the rule, in your words>"
allowed-tools: Bash(sovara-claude-code status:*), Bash(sovara lessons retrieve:*), Bash(sovara lessons ls:*), Bash(sovara lessons create:*), Bash(sovara lessons update:*), Grep, Glob, Read
---

The current Sovara project and its page:
!`sovara-claude-code status`

Save this as one Sovara lesson proposal for the project above: "$ARGUMENTS". If that is empty, use
the correction or rule the user gave most recently in this conversation. Keep the rule as the user
stated it: don't weaken or reinterpret it.

Quote every argument you pass to the CLI in single quotes (write a ' inside one as '\''), and pass
the lesson's content through a quoted heredoc, so backticks and `$` in the rule stay literal.

1. Check for a lesson that already covers it:
   `sovara lessons retrieve --project-id '<project>' '<the rule>'`. If one does, update that lesson
   with `sovara lessons update` (content through `--content-file -` as below) instead of creating
   a duplicate.
2. Choose its folder: list them with `sovara lessons ls -R --project-id '<project>'` and pick the
   one whose lessons are closest in subject. Use the root only if the project has no folders; if
   none fits, use a new folder with a short, clear name.
3. Look for existing code in this repository that breaks the rule (Grep). Don't change that code.
   If you find some, add one sentence to the lesson so it is clear for existing code, such as
   "Existing inline styles in index.html predate this rule; move them into styles.css when you
   touch them."
4. Create it, with the rule (specific and self-contained) as the content:
   ```
   sovara lessons create --project-id '<project>' -p '<folder>' -n '<short title>' \
     --when-to-use '<the situations it applies to>' --trace-id '<trace id>' --content-file - <<'LESSON'
   <the rule>
   LESSON
   ```
   The trace ID is the part after `/trace/` in this session's trace link above; it shows reviewers
   where the rule came from. Write the lesson so someone without this conversation can apply it.
5. Reply in a few lines:
   - that it was saved as a proposal, in which folder, with the link
     `<origin>/open/<project id>/proposal/<proposal id>` (origin and project ID from the project
     page above);
   - the existing code that breaks the rule, with file and line, or that you found none;
   - that it reaches prompts once someone applies the proposal in Sovara.
