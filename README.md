# Sovara for Claude Code

Sovara helps teams manage domain knowledge and put it to work in AI agents.
Capture business rules, expert guidance, and lessons from experience in a shared
knowledge base. Deliver relevant knowledge to agents as they work, review how
they use it, and improve it together.

To use Sovara in Claude Code, install the **Sovara** plugin:

```sh
claude plugin marketplace add SovaraLabs/sovara-plugins
claude plugin install sovara@sovara-plugins
```

Then sign in as the [Claude Code setup guide](https://docs.sovara-labs.com/integrations/claude-code)
describes.

This repository holds [`@sovara/claude-code`](typescript), the program the Sovara plugin runs to
record sessions and add your team's lessons to prompts. You don't install it yourself.

## License

MIT.
