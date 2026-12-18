/**
 * Settings of the Sovara plugin, which ships this package inside it.
 *
 * Claude Code passes a plugin's settings to its hooks as `CLAUDE_PLUGIN_OPTION_<KEY>` and its
 * install directory as `CLAUDE_PLUGIN_ROOT`.
 */
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";

function realpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The hosted Sovara, where a key from the plugin's setting records unless a URL is set. */
export const HOSTED_URL = "https://app.sovara-labs.com";

/**
 * Sign in with the plugin's API key setting unless SOVARA_API_KEY is set, which wins. Such a key
 * records to SOVARA_SERVER_URL (or SOVARA_EXEC_SERVER_URL) if set, else to the hosted Sovara.
 */
export function usePluginApiKey(env: NodeJS.ProcessEnv = process.env): void {
  const key = env.CLAUDE_PLUGIN_OPTION_API_KEY?.trim();
  if (!key || env.SOVARA_API_KEY?.trim()) return;
  env.SOVARA_API_KEY = key;
  if (!env.SOVARA_SERVER_URL?.trim() && !env.SOVARA_EXEC_SERVER_URL?.trim()) env.SOVARA_SERVER_URL = HOSTED_URL;
}

/** Whether this code runs from inside the plugin that loaded it, rather than from an install on PATH. */
export function insidePlugin(
  env: NodeJS.ProcessEnv = process.env,
  file: string = fileURLToPath(import.meta.url),
): boolean {
  const root = env.CLAUDE_PLUGIN_ROOT?.trim();
  const rootPath = root ? realpath(root) : null;
  const filePath = realpath(file);
  return Boolean(rootPath && filePath?.startsWith(rootPath + sep));
}
