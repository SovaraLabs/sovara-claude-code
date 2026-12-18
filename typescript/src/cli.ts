#!/usr/bin/env node
/**
 * Command line for the Claude Code plugin.
 *
 * `sovara-claude-code hook` reads one Claude Code hook event from stdin. The other commands are for
 * people and Claude: `status`, `projects`, `use-project`, `find-lessons` and `statusline`.
 */
import { usePluginApiKey } from "./plugin.js";
import { statusline } from "./statusline.js";

const USAGE = `usage: sovara-claude-code <command>

  status                                    the session's project, links and lessons
  projects                                  the current project and the ones you can use
  use-project NAME [--save local|team|user] [--create]
                                            record this session to NAME; --save keeps it
  find-lessons QUESTION                     the team's lessons for a question
  statusline                                a short status for Claude Code's status line
  hook                                      run by the plugin's hooks`;

async function readEvent(): Promise<Record<string, unknown>> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  try {
    const event = JSON.parse(input || "{}");
    return event && typeof event === "object" && !Array.isArray(event) ? event : {};
  } catch {
    return {};
  }
}

/** Run a hook and print its output for Claude Code; always exits 0. */
async function hook(): Promise<number> {
  const event = await readEvent();
  if (!Object.keys(event).length) return 0;
  const { handle } = await import("./hooks.js");
  const output = await handle(event);
  if (output) process.stdout.write(`${output}\n`);
  return 0;
}

/** Run a command that talks to the person; print its result, or its error and exit 1. */
async function run(command: string, args: string[]): Promise<number> {
  // Loaded here, so the status line, which Claude Code runs on every refresh, doesn't load the SDK.
  const { projects, status, useProject, UsageError } = await import("./commands.js");
  const { findLessons } = await import("./hooks.js");
  try {
    if (command === "status") process.stdout.write(`${status()}\n`);
    else if (command === "projects") process.stdout.write(`${projects()}\n`);
    else if (command === "use-project") process.stdout.write(`${await useProject(args)}\n`);
    else process.stdout.write(`${await findLessons(args.join(" ").trim())}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) console.error(error.message);
    else console.error(`Sovara could not complete \`${command}\` (${error instanceof Error ? error.name : typeof error}).`);
    return 1;
  }
}

async function main(): Promise<number> {
  usePluginApiKey();
  const args = process.argv.slice(2);
  const [command = "", ...rest] = args;
  if (args.length === 1 && command === "hook") return hook();
  if (args.length === 1 && command === "statusline") {
    process.stdout.write(`${statusline(await readEvent())}\n`);
    return 0;
  }
  if (["status", "projects", "use-project"].includes(command) || (command === "find-lessons" && rest.join(" ").trim())) {
    return run(command, rest);
  }
  console.error(USAGE);
  // Not 2: Claude Code treats a hook's exit code 2 as blocking.
  return 1;
}

// A hook always exits 0, so a Sovara problem never interrupts Claude Code.
main().then((code) => process.exit(code), () => process.exit(0));
