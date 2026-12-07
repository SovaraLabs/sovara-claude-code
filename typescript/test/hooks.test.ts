import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle, REQUEST_TIMEOUT_MS } from "../src/hooks.js";
import { load } from "../src/state.js";

const TOKEN = "write-token-secret";
const HEALTH = {
  status: "ok",
  service: "sovara-exec-server",
  compatibility: { component: "exec-server", contracts: { "runner-api": [6] } },
  features: { lazy_turns: true, turn_end: true, lazy_opens: true },
};

/** A fake exec server answering the runner-api 6 routes the hooks use. */
function fakeServer(lessons: string | null = "Run the tests first.") {
  const requests: Array<{ path: string; body: Record<string, any> }> = [];
  const lost = { recordings: 0, failingTurns: 0, failingStatus: 500, failingLessons: false, failingOpens: 0, failingRecords: 0, turns: 0 };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/exec/health") return Response.json(HEALTH);
    const body = JSON.parse(String(init?.body ?? "{}"));
    requests.push({ path, body });
    if (path === "/exec/traces" && lost.failingOpens > 0) {
      lost.failingOpens -= 1;
      return Response.json({ error: "internal_error", message: "x" }, { status: 500 });
    }
    if (path === "/exec/traces") {
      return Response.json({
        trace_id: "trace-1", recording_id: "rec-1", project_id: "project-1", appended: false,
        trace_write_token: TOKEN,
      });
    }
    if (path.endsWith("/turns")) {
      if (lost.failingTurns > 0) {
        lost.failingTurns -= 1;
        return Response.json({ error: "x", message: "x" }, { status: lost.failingStatus });
      }
      if (lost.recordings > 0) {
        lost.recordings -= 1;
        return Response.json({ error: "recording_inactive", message: "Not active." }, { status: 409 });
      }
      lost.turns += 1;
      return Response.json({ turn_id: `turn-${lost.turns}`, recording_id: "rec-1" });
    }
    if (path.endsWith("/lesson-retrievals") && lost.failingLessons) {
      return Response.json({ error: "internal_error", message: "x" }, { status: 500 });
    }
    if (path.endsWith("/lesson-retrievals")) {
      return Response.json({ ok: true, lesson_context: lessons ? { text: lessons, retrieval_id: "r1" } : null });
    }
    if (path.endsWith("/steps/record") && lost.failingRecords > 0) {
      lost.failingRecords -= 1;
      return Response.json({ error: "internal_error", message: "x" }, { status: 500 });
    }
    if (path.endsWith("/steps/record")) return Response.json({ ok: true, step_uuid: body.step_uuid });
    return Response.json({ ok: true });
  }) as unknown as typeof globalThis.fetch;
  const paths = () => requests.map((r) => r.path.replace("/exec/traces/trace-1", "") || r.path);
  return { fetch, requests, paths, lost };
}

const event = (name: string, fields: Record<string, unknown> = {}) => ({
  hook_event_name: name, session_id: "s1", cwd: "/work/my-repo", ...fields,
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sovara-claude-code-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", dir);
  vi.stubEnv("SOVARA_EXEC_SERVER_URL", "http://exec.test");
});

describe("Claude Code hooks", () => {
  it("records a session with lessons, tool calls and the reply", async () => {
    const server = fakeServer();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = (name: string, fields?: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });

    expect(await run("SessionStart", { source: "startup" })).toBeNull();
    const output = await run("UserPromptSubmit", { prompt: "Fix the build" });
    await run("PostToolUse", { tool_name: "Bash", tool_input: { command: "make" }, tool_response: { stdout: "ok" }, tool_use_id: "t1" });
    await run("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "x" }, error: "Exit code 1", tool_use_id: "t2" });
    await run("Stop", { last_assistant_message: "Fixed it." });
    await run("Stop", { last_assistant_message: "Also done." });
    await run("SessionEnd", { reason: "other" });

    expect(JSON.parse(output!).hookSpecificOutput.additionalContext).toBe("Run the tests first.");
    expect(server.paths()).toEqual([
      "/exec/traces", "/turns", "/lesson-retrievals", "/steps/record", "/steps/record", "/steps/record", "/turns/turn-1/end", "/steps/record",
      "/complete",
    ]);
    expect([server.requests[0].body.project_name, server.requests[0].body.trace_id]).toEqual(["my-repo", "claude-code:s1"]);
    expect(server.requests[0].body.name).toBe("Fix the build");
    const [tool, failed, reply, later] = server.requests.filter((r) => r.path.endsWith("/record")).map((r) => r.body);
    expect([tool.call.value.name, tool.turn_id]).toEqual(["Bash", "turn-1"]);
    expect(failed.outcome.value.status).toBe("error");
    expect(reply.outcome.value.output.message.content[0].text).toBe("Fixed it.");
    expect(reply.execution.value.injected_retrieval_id).toBe("r1");
    expect(reply.execution.value.input.messages.map((m: any) => m.content[0].text))
      .toEqual(["Fix the build", "Run the tests first."]);
    // The reply is the turn's output, produced by its model step.
    const end = server.requests.find((r) => r.path.endsWith("/end"))!.body;
    expect(end).toEqual({ turn_output: "Fixed it.", step_uuid: reply.step_uuid });
    // The turn ended: a later reply without a new prompt is outside it, without the lessons.
    expect(later.turn_id ?? null).toBeNull();
    expect(later.execution ?? null).toBeNull();
    expect(readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(TOKEN);
  });

  it("reopens a recording the server lost at the next prompt", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    server.lost.recordings = 1; // e.g. the exec server restarted

    const output = await handle(event("UserPromptSubmit", { prompt: "Fix the build" }), { fetch: server.fetch });

    expect(output).not.toBeNull();
    expect(server.paths()).toEqual(["/exec/traces", "/turns", "/exec/traces", "/turns", "/lesson-retrievals"]);
    expect(server.requests[2].body.trace_id).toBe("claude-code:s1");
  });

  it.each([500, 422])("does not open a second recording after a passing failure (HTTP %i)", async (status) => {
    const server = fakeServer();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    server.lost.failingTurns = 1;
    server.lost.failingStatus = status;

    expect(await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch })).toBeNull();
    expect(server.paths()).toEqual(["/exec/traces", "/turns"]);
  });

  it("starts the turn even when lesson retrieval fails", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "first" }), { fetch: server.fetch });
    server.lost.failingLessons = true;

    expect(await handle(event("UserPromptSubmit", { prompt: "second" }), { fetch: server.fetch })).toBeNull();
    await handle(event("Stop", { last_assistant_message: "Done." }), { fetch: server.fetch });

    const reply = server.requests.filter((r) => r.path.endsWith("/record")).at(-1)!.body;
    expect(reply.turn_id).toBe("turn-2");
    expect(reply.call.value.input.messages[0].content[0].text).toBe("second");
    // The first turn's lessons were not added to this prompt.
    expect(reply.execution ?? null).toBeNull();
  });

  it("ends each prompt's turn with its reply", async () => {
    const server = fakeServer();
    const run = (name: string, fields?: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    for (const [prompt, reply] of [["first", "One."], ["second", "Two."]]) {
      await run("UserPromptSubmit", { prompt });
      await run("Stop", { last_assistant_message: reply });
    }

    const records = server.requests.filter((r) => r.path.endsWith("/record")).map((r) => r.body);
    const ends = server.requests.filter((r) => r.path.endsWith("/end"));
    expect(records.map((r) => r.turn_id)).toEqual(["turn-1", "turn-2"]);
    expect(ends).toEqual([
      { path: "/exec/traces/trace-1/turns/turn-1/end", body: { turn_output: "One.", step_uuid: records[0].step_uuid } },
      { path: "/exec/traces/trace-1/turns/turn-2/end", body: { turn_output: "Two.", step_uuid: records[1].step_uuid } },
    ]);
    expect(load("s1")!.turn).toBeNull();
  });

  it("ends the turn even when its reply could not be recorded", async () => {
    const server = fakeServer();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = (name: string, fields?: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    await run("UserPromptSubmit", { prompt: "first" });
    server.lost.failingRecords = 99;

    expect(await run("Stop", { last_assistant_message: "One." })).toBeNull();
    server.lost.failingRecords = 0;
    await run("UserPromptSubmit", { prompt: "second" });

    const end = server.requests.find((r) => r.path.endsWith("/end"))!.body;
    expect(end).toEqual({ turn_output: "One.", step_uuid: null });
    // The next prompt started a fresh turn.
    expect(server.paths().slice(-2)).toEqual(["/turns", "/lesson-retrievals"]);
    expect(load("s1")!.turn).not.toBeNull();
  });

  it("records a session that could not start from the next prompt", async () => {
    const server = fakeServer();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    server.lost.failingOpens = 1;
    expect(await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch })).toBeNull();

    expect(await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch })).not.toBeNull();
    expect(server.paths()).toEqual(["/exec/traces", "/exec/traces", "/turns", "/lesson-retrievals"]);
  });

  it("keeps the recording of a resumed session", async () => {
    const server = fakeServer();
    const run = (name: string, fields?: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    await run("UserPromptSubmit", { prompt: "first" });
    await run("SessionStart", { source: "resume" });
    await run("UserPromptSubmit", { prompt: "second" });
    expect(server.paths().filter((path) => path === "/exec/traces")).toHaveLength(1);
  });

  it("names the trace after the session's first prompt", async () => {
    const server = fakeServer();
    const run = (name: string, fields?: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    const transcript = join(dir, "transcript.jsonl");
    const lines = [
      { type: "queue-operation" },
      // Longer than one read, so the prompt after it spans chunks.
      { type: "user", isMeta: true, message: { role: "user", content: "meta ".repeat(30_000) } },
      { type: "user", message: { role: "user", content: "<command-name>/x" } },
      { type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued" } },
      { type: "user", message: { role: "user", content: [{ type: "text", text: "Fix\n  the build" }] } },
      { type: "user", message: { role: "user", content: "later prompt" } },
    ];
    writeFileSync(transcript, `not json\n${lines.map((line) => JSON.stringify(line)).join("\n")}`);
    // A resumed session opens a new recording, named as the first run named it.
    await run("UserPromptSubmit", { prompt: "Continue", transcript_path: transcript });
    await run("SessionEnd", { reason: "other" });
    await run("UserPromptSubmit", { prompt: "x ".repeat(60) });
    await run("SessionEnd", { reason: "other" });
    // Shortened by code point, so the emoji at the cut is kept whole.
    await run("UserPromptSubmit", { prompt: `${"y".repeat(78)}🙂 more` });

    const names = server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.body.name);
    expect(names[0]).toBe("Fix the build");
    expect(names[1]).toHaveLength(80);
    expect(names[1].endsWith("…")).toBe(true);
    expect(names[2]).toBe(`${"y".repeat(78)}🙂…`);
  });

  // An unreachable server is retried for the SDK's 5 s budget, within Claude Code's 15 s limit.
  it("keeps state private and never lets a failure reach Claude Code", { timeout: 15_000 }, async () => {
    const server = fakeServer();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch });
    expect(statSync(join(dir, "s1.json")).mode & 0o777).toBe(0o600);

    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    expect(await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: down })).toBeNull();
    expect(await handle({ hook_event_name: "Unknown" })).toBeNull();
    expect(() => load("../escape")).toThrow();
  });

  it("gives every request a timeout that fits inside the hook limit", async () => {
    const server = fakeServer();
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = ((input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return server.fetch(input, init);
    }) as typeof globalThis.fetch;
    await handle(event("SessionStart", { source: "startup" }), { fetch });
    expect(await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch })).not.toBeNull();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(REQUEST_TIMEOUT_MS * 3).toBeLessThan(15_000);
  });
});
