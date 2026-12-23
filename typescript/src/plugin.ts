/**
 * Settings of the Sovara plugin, which ships this package inside it.
 *
 * Claude Code passes a plugin's settings to its hooks as `CLAUDE_PLUGIN_OPTION_<KEY>`.
 */
/** Sign in with the plugin's API key setting unless SOVARA_API_KEY is set, which wins. */
export function usePluginApiKey(env: NodeJS.ProcessEnv = process.env): void {
  const key = env.CLAUDE_PLUGIN_OPTION_API_KEY?.trim();
  if (key && !env.SOVARA_API_KEY?.trim()) env.SOVARA_API_KEY = key;
}
