#!/usr/bin/env node
/**
 * Command line for the Claude Code plugin.
 *
 * `sovara-claude-code hook` reads one Claude Code hook event from stdin.
 * `sovara-claude-code lessons QUESTION` prints the lessons for a question in the current session.
 */
import { handle, lessons } from "./hooks.js";

const USAGE = 'usage: sovara-claude-code hook | sovara-claude-code lessons "<question>"';

/** Run a hook and print its output for Claude Code; always exits 0. */
async function hook(): Promise<number> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let event: unknown;
  try {
    event = JSON.parse(input || "{}");
  } catch {
    return 0;
  }
  if (!event || typeof event !== "object" || Array.isArray(event)) return 0;
  const output = await handle(event as Record<string, unknown>);
  if (output) process.stdout.write(`${output}\n`);
  return 0;
}

async function printLessons(question: string): Promise<number> {
  try {
    process.stdout.write(`${await lessons(question)}\n`);
    return 0;
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`Sovara could not retrieve lessons (${type}).`);
    return 1;
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "hook") return hook();
  const question = args.slice(1).join(" ").trim();
  if (args[0] === "lessons" && question) return printLessons(question);
  console.error(USAGE);
  // Not 2: Claude Code treats a hook's exit code 2 as blocking.
  return 1;
}

// A hook always exits 0, so a Sovara problem never interrupts Claude Code.
main().then((code) => process.exit(code), () => process.exit(0));
