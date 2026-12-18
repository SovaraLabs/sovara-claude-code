# Sovara for Claude Code

Sovara helps teams manage domain knowledge and put it to work in AI agents.
Capture business rules, expert guidance, and lessons from experience in a shared
knowledge base. Deliver relevant knowledge to agents as they work, review how
they use it, and improve it together.

## Use the Sovara plugin

Install the **Sovara** plugin from Claude Code's plugin directory: run `/plugin`, open
**Discover** and search for **Sovara**. It records sessions, adds your team's lessons to prompts
and connects Claude to Sovara's tools, with nothing else to install. See the
[Claude Code setup guide](https://docs.sovara-labs.com/integrations/claude-code).

The plugin in this repository's `sovara-claude-code` marketplace is retired: its last version
does nothing. If you installed it, switch to the Sovara plugin:

1. Run `/plugin`, uninstall `sovara@sovara-claude-code` (or its earlier name
   `sovara-recording@sovara-claude-code`), and remove the marketplace:
   `/plugin marketplace remove sovara-claude-code`.
2. Remove the global package: `uv tool uninstall sovara-claude-code` or
   `npm uninstall -g @sovara/claude-code`.
3. Install the Sovara plugin as above. Projects saved with `/sovara:use-project --save` keep
   working.

## Packages

[`typescript/`](typescript) (`@sovara/claude-code`) is the recording program the Sovara plugin
bundles. [`python/`](python) (`sovara-claude-code`) is its Python implementation.

## License

MIT.
