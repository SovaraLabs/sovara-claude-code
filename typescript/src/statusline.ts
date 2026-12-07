/**
 * Claude Code's status line: the session's project, read from its state file only. Claude Code runs
 * the status line command on every refresh, so this imports nothing that talks to the network.
 */
import { load, type SessionState } from "./state.js";

/** A short status for Claude Code's status line; reads no network. */
export function statusline(event: Record<string, unknown>): string {
  let state: SessionState | null = null;
  try {
    state = event.session_id ? load(String(event.session_id)) : null;
  } catch {
    state = null;
  }
  if (!state) return "Sovara: not recording";
  return `Sovara: ${state.project} · lessons on ${state.prompts_with_lessons ?? 0}/${state.prompts ?? 0} prompts`;
}
