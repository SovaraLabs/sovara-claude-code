# Sovara for Claude Code

Sovara helps teams manage domain knowledge and put it to work in AI agents.
Capture business rules, expert guidance, and lessons from experience in a shared
knowledge base. Deliver relevant knowledge to agents as they work, review how
they use it, and improve it together.

Bring your team's domain knowledge into Claude Code and review agent sessions together with Sovara.

## Setup

1. Install the integration with either runtime:

   ```sh
   uv tool install sovara-claude-code    # Python 3.10+
   # or: pip install sovara-claude-code
   npm install -g @sovara/claude-code    # or Node.js 24.22.1+
   ```

2. [Install the Sovara CLI](https://docs.sovara-labs.com/get-started/installation) and sign in
   with `sovara login --url <your Sovara URL>`.
3. In Claude Code, add the marketplace and install the plugin:

   ```text
   /plugin marketplace add SovaraLabs/sovara-claude-code
   /plugin install sovara-recording@sovara-claude-code
   ```

   Restart Claude Code to activate the hooks. When you update the plugin, upgrade
   `sovara-claude-code` too (`uv tool upgrade sovara-claude-code` or
   `npm update -g @sovara/claude-code`): the plugin's commands need a matching version.

## Choosing the project

Sessions are recorded to the Sovara project named after the Git repository
(the name in its `origin` URL), so everyone working on a repository shares one
project. Outside a repository, the project is named after the folder you start
Claude Code in. Repositories with the same name share a project unless you choose one.

See and switch the project from Claude Code:

```text
/sovara-recording:projects                                  # this session's project and the ones you can use
/sovara-recording:use-project Lending team                  # record this session there from your next prompt
/sovara-recording:use-project Lending team --save team      # ...and keep it for everyone on this repository
```

`--save` keeps the choice for new sessions: `local` for you in this repository
(`.claude/settings.local.json`, added to `.gitignore`), `team` for everyone on it (`.claude/settings.json`;
commit it) and `user` for all your repositories (`~/.claude/settings.json`). The
command sets `SOVARA_PROJECT` in that file, which you can also edit yourself:

```json
{
  "env": {
    "SOVARA_PROJECT": "Lending team"
  }
}
```

A personal setting wins over the team's, and both win over your user settings and
environment.

## Using your team's knowledge

Store business rules and expert guidance as lessons in Sovara, including when
they should apply. Lessons that apply to a prompt are added to it automatically.

| Command | What it does |
| --- | --- |
| `/sovara-recording:status` | The session's project, links to it and to this session's trace, and how many prompts got lessons |
| `/sovara-recording:projects` | The projects you can use, marking the current one |
| `/sovara-recording:use-project <name>` | Records this session to another project from your next prompt (see above) |
| `/sovara-recording:find-lessons <question>` | Your team's lessons for a question |
| `/sovara-recording:propose-lesson <rule>` | Saves a rule or correction as a lesson proposal for your team to review |
| `/sovara-recording:issues` | Lists the project's open Sovara issues |
| `/sovara-recording:fix-issue <number>` | Fixes one of those issues in this repository and comments on it |

Claude can also look up lessons on its own when a task turns to a new question,
with `sovara-claude-code find-lessons "<question>"`.

To see the project in Claude Code's status line, add this to your settings:

```json
{
  "statusLine": { "type": "command", "command": "sovara-claude-code statusline" }
}
```

Recorded sessions show each prompt, tool call and reply with the model, token
usage and the lessons added to the prompt, so your team can review how they were used.

If Sovara is unavailable, Claude Code continues running.

Packages: [`python/`](python) (`sovara-claude-code`) and [`typescript/`](typescript)
(`@sovara/claude-code`). Choose either runtime.

## License

MIT.
