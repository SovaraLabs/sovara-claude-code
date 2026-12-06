---
description: Save a rule or correction as a Sovara lesson proposal for your team to review
argument-hint: "<the rule, in your words>"
allowed-tools: Bash(sovara-claude-code status:*), Bash(sovara lessons retrieve:*), Bash(sovara lessons ls:*), Bash(sovara lessons create:*), Bash(sovara lessons update:*)
---

The current Sovara project and its page:
!`sovara-claude-code status`

Turn this into one Sovara lesson for the project above: "$ARGUMENTS". If that is empty, use the
correction or rule the user gave most recently in this conversation.

1. Check for a lesson that already covers it: `sovara lessons retrieve --project-id "<project>" "<the rule>"`.
   If one does, update it with `sovara lessons update` instead of creating a duplicate.
2. Otherwise create it in the folder it belongs to (`sovara lessons ls -R --project-id "<project>"`
   shows them): `sovara lessons create --project-id "<project>" -p "<folder>" -n "<short title>"
   --when-to-use "<the situations it applies to>" -c "<the rule, specific and self-contained>"
   --trace-id "<trace id>"`, with the trace ID from this session's trace link above (the part
   after `/trace/`) so reviewers can see where the rule came from. Write it so someone without
   this conversation can apply it: state exceptions the code already has instead of "never".
3. Tell the user it was saved as a proposal and link it: take the project page above
   (`<origin>/project/<project id>`) and link `<origin>/open/<project id>/proposal/<proposal id>`.
   Say that it reaches prompts once someone applies the proposal in Sovara.
