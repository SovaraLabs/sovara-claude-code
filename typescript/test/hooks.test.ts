import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePluginApiKey } from "../src/plugin.js";
import { findLessons, handle, LESSONS_TIMEOUT_MS, LessonsTimeout, NO_LESSONS, NO_SESSION_ID } from "../src/hooks.js";
import { load, NO_SESSION, stateDir } from "../src/state.js";

const TOKEN = "write-token-secret";
const HEALTH = {
  status: "ok",
  service: "sovara-exec-server",
  compatibility: { component: "exec-server", contracts: { "runner-api": [6] } },
  features: { lazy_turns: true, turn_end: true, lazy_opens: true },
};

/** A fake exec server answering the runner-api 6 routes the hooks use. */
function fakeServer(lessonText: string | null = "Run the tests first.") {
  const requests: Array<{ url: string; path: string; body: Record<string, any>; headers: Headers }> = [];
  const lost = {
    recordings: 0, failingTurns: 0, failingStatus: 500, failingLessons: false, lessonStatus: 500, failingOpens: 0,
    failingRecords: 0, turns: 0, lessons: lessonText, missingProject: false, projectStatus: 201,
  };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/exec/health") return Response.json(HEALTH);
    const body = JSON.parse(String(init?.body ?? "{}"));
    requests.push({ url: String(input), path, body, headers: new Headers(init?.headers) });
    if (path === "/exec/traces" && lost.failingOpens > 0) {
      lost.failingOpens -= 1;
      return Response.json({ error: "internal_error", message: "x" }, { status: 500 });
    }
    if (path === "/api/projects") {
      if (lost.projectStatus === 201) lost.missingProject = false;
      return Response.json({}, { status: lost.projectStatus });
    }
    if (path === "/exec/traces" && lost.missingProject) {
      return Response.json({ error: "not_found", message: "Project not found." }, { status: 404 });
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
      return Response.json({ error: "x", message: "x" }, { status: lost.lessonStatus });
    }
    if (path.endsWith("/lesson-retrievals")) {
      const context = lost.lessons ? { text: lost.lessons, retrieval_id: "r1" } : null;
      return Response.json({ ok: true, lesson_context: context });
    }
    if (path.endsWith("/steps/record") && lost.failingRecords > 0) {
      lost.failingRecords -= 1;
      return Response.json({ error: "internal_error", message: "x" }, { status: 500 });
    }
    if (path.endsWith("/steps/record")) return Response.json({ ok: true, step_uuid: body.step_uuid });
    return Response.json({ ok: true });
  }) as unknown as typeof globalThis.fetch;
  const paths = () => requests.map((r) => r.path.replace("/exec/traces/trace-1", "") || r.path);
  const records = () => requests.filter((r) => r.path.endsWith("/record")).map((r) => r.body);
  return { fetch, requests, paths, records, lost };
}

const event = (name: string, fields: Record<string, unknown> = {}) => ({
  hook_event_name: name, session_id: "s1", cwd: "/work/my-repo", ...fields,
});

/** The transcript lines of one response: Claude Code writes one per content block. */
function assistant(id: string, model: string, inputTokens: number) {
  const usage = { input_tokens: inputTokens, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 };
  return [
    { type: "assistant", message: { id, model, usage, content: [{ type: "thinking" }] } },
    { type: "assistant", message: { id, model, usage, content: [{ type: "text", text: "x" }] } },
  ];
}

function append(path: string, ...entries: object[]) {
  appendFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sovara-claude-code-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("SOVARA_EXEC_SERVER_URL", "http://exec.test");
  vi.stubEnv("SOVARA_PROJECT", "");
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
});

describe("Claude Code hooks", () => {
  it("records a session with lessons, tool calls, the reply, its model and the trace I/O", async () => {
    const server = fakeServer();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = (name: string, fields?: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    const transcript = join(dir, "transcript.jsonl");
    append(transcript, ...assistant("old", "claude-old", 999));

    const started = await run("SessionStart", { source: "startup" });
    const output = await run("UserPromptSubmit", { prompt: "Fix the build", transcript_path: transcript });
    append(
      transcript,
      { type: "user", message: { content: "Fix the build" } },
      ...assistant("m1", "claude-opus-5-5", 5),
      { type: "assistant", isSidechain: true, message: { id: "sub", model: "x" } },
      ...assistant("m2", "claude-opus-5-5", 7),
    );
    await run("PostToolUse", { tool_name: "Bash", tool_input: { command: "make" }, tool_response: { stdout: "ok" }, tool_use_id: "t1" });
    await run("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "x" }, error: "Exit code 1", tool_use_id: "t2" });
    await run("Stop", { last_assistant_message: "Fixed it.", transcript_path: transcript });
    append(transcript, ...assistant("m3", "claude-opus-5-5", 3));
    await run("Stop", { last_assistant_message: "Also done.", transcript_path: transcript });
    await run("SessionEnd", { reason: "other" });

    const context = JSON.parse(started!).hookSpecificOutput.additionalContext;
    expect(context).toContain("Sovara project: my-repo.");
    expect(context).toContain("sovara-claude-code find-lessons");
    expect(JSON.parse(output!).hookSpecificOutput.additionalContext).toBe("Run the tests first.");
    expect(server.paths()).toEqual([
      "/exec/traces", "/turns", "/exec/log-fields", "/lesson-retrievals", "/steps/record", "/steps/record",
      "/steps/record", "/exec/log-fields", "/turns/turn-1/end", "/steps/record", "/exec/log-fields", "/complete",
    ]);
    expect([server.requests[0].body.project_name, server.requests[0].body.trace_id]).toEqual(["my-repo", "claude-code:s1"]);
    expect(server.requests[0].body.name).toBe("Fix the build");
    const traceIo = server.requests.filter((r) => r.path === "/exec/log-fields").map((r) => r.body.payload);
    expect(traceIo).toEqual([
      { trace_id: "trace-1", trace_input: "Fix the build" },
      { trace_id: "trace-1", trace_output: "Fixed it." },
      { trace_id: "trace-1", trace_output: "Also done." },
    ]);
    const [tool, failed, reply, later] = server.records();
    expect([tool.call.value.name, tool.turn_id]).toEqual(["Bash", "turn-1"]);
    expect(failed.outcome.value.status).toBe("error");
    expect(reply.call.value.model).toBe("claude-opus-5-5");
    expect(reply.outcome.value.output.message.content[0].text).toBe("Fixed it.");
    // Two responses, each written as two lines; the earlier turn and the subagent are left out.
    expect(reply.outcome.value.output.usage).toEqual({
      input_tokens: 12, output_tokens: 20, cache_read_tokens: 200, cache_write_tokens: 2,
    });
    expect(reply.execution.value.injected_retrieval_id).toBe("r1");
    expect(reply.execution.value.input.messages.map((m: any) => m.content[0].text))
      .toEqual(["Fix the build", "Run the tests first."]);
    // The reply is the turn's output, produced by its model step.
    const end = server.requests.find((r) => r.path.endsWith("/end"))!.body;
    expect(end).toEqual({ turn_output: "Fixed it.", step_uuid: reply.step_uuid });
    // The turn ended: a later reply without a new prompt is outside it, records no lessons and
    // counts only the responses after the previous reply.
    expect(later.turn_id ?? null).toBeNull();
    expect(later.execution ?? null).toBeNull();
    expect(later.outcome.value.output.usage.input_tokens).toBe(3);
    // The state stays, closed, for `claude --resume`.
    expect(load("s1")!.closed).toBe(true);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(TOKEN);
  });

  it("keeps the recording and the context of a resumed session", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "first" }), { fetch: server.fetch });
    const resumed = await handle(event("SessionStart", { source: "compact" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "second" }), { fetch: server.fetch });
    expect(server.paths().filter((path) => path === "/exec/traces")).toHaveLength(1);
    expect(resumed).toContain("Sovara project: my-repo.");
  });

  it("starts a new recording for state from version 0.2.0", async () => {
    const server = fakeServer();
    // Version 0.2.0 saved no project.
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(join(stateDir(), "s1.json"), JSON.stringify({ session: "h", turn: null, prompt: null }));

    await handle(event("SessionStart", { source: "resume" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch });

    expect(load("s1")!.project).toBe("my-repo");
    expect(server.paths()[0]).toBe("/exec/traces");
  });

  it("makes only the first prompt the trace input", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "first" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "second" }), { fetch: server.fetch });
    expect(server.paths().filter((p) => p === "/exec/log-fields")).toHaveLength(1);
  });

  it("records to the configured project, else the repository's", async () => {
    const server = fakeServer();
    const clone = join(dir, "my-checkout");
    mkdirSync(join(clone, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", clone]);
    execFileSync("git", ["-C", clone, "remote", "add", "origin", "git@github.com:acme/loan-calculator.git"]);

    await handle(event("UserPromptSubmit", { prompt: "hi", cwd: join(clone, "src") }), { fetch: server.fetch });
    vi.stubEnv("SOVARA_PROJECT", "Lending team");
    await handle({ ...event("UserPromptSubmit", { prompt: "hi", cwd: clone }), session_id: "s2" }, { fetch: server.fetch });

    const opened = server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.body.project_name);
    expect(opened).toEqual(["loan-calculator", "Lending team"]);
  });

  it("reopens a recording the server lost at the next prompt", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    server.lost.recordings = 1; // e.g. the exec server restarted

    const output = await handle(event("UserPromptSubmit", { prompt: "Fix the build" }), { fetch: server.fetch });

    expect(output).not.toBeNull();
    expect(server.paths()).toEqual([
      "/exec/traces", "/turns", "/exec/traces", "/turns", "/exec/log-fields", "/lesson-retrievals",
    ]);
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

    const reply = server.records().at(-1)!;
    expect(reply.turn_id).toBe("turn-2");
    expect(reply.call.value.input.messages[0].content[0].text).toBe("second");
    // Without a transcript the model and usage stay unknown.
    expect(reply.call.value.model ?? null).toBeNull();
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
    const ends = server.requests.filter((r) => r.path.endsWith("/end")).map(({ path, body }) => ({ path, body }));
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
    expect(server.paths()).toEqual([
      "/exec/traces", "/exec/traces", "/turns", "/exec/log-fields", "/lesson-retrievals",
    ]);
  });

  it("opens the recording at the first prompt", async () => {
    const server = fakeServer();
    const started = await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    expect(server.paths()).toEqual([]);
    expect(started).toContain("Sovara project: my-repo.");
    await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch });
    expect(server.paths()[0]).toBe("/exec/traces");
  });

  it("points Claude at the connector's lessons_shell tool inside the Sovara plugin", async () => {
    vi.stubEnv("CLAUDE_PLUGIN_ROOT", join(import.meta.dirname, ".."));
    const started = await handle(event("SessionStart", { source: "startup" }), { fetch: fakeServer().fetch });
    expect(started).toContain("the Sovara connector's `lessons_shell` tool");
    expect(started).not.toContain("sovara-claude-code find-lessons");
  });

  it("signs in with the plugin's API key setting unless SOVARA_API_KEY is set", async () => {
    const agentTokens = async (apiKey: string) => {
      vi.stubEnv("SOVARA_API_KEY", apiKey);
      vi.stubEnv("CLAUDE_PLUGIN_OPTION_API_KEY", "svra_key_setting");
      usePluginApiKey();
      const server = fakeServer();
      await handle(event("UserPromptSubmit", { session_id: `s-${apiKey || "none"}`, prompt: "hi" }), { fetch: server.fetch });
      return server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.headers.get("x-sovara-agent-token"));
    };
    expect(await agentTokens("")).toEqual(["svra_key_setting"]);
    expect(await agentTokens("svra_key_env")).toEqual(["svra_key_env"]);
  });

  it("creates a missing project with the API key, then records to it", async () => {
    vi.stubEnv("SOVARA_API_KEY", "svra_key_env");
    for (const [status, opened] of [[201, true], [403, false]] as const) {
      const server = fakeServer();
      Object.assign(server.lost, { missingProject: true, projectStatus: status });
      await handle(event("UserPromptSubmit", { session_id: `s-${status}`, prompt: "hi" }), { fetch: server.fetch });
      const created = server.requests.find((r) => r.path === "/api/projects");
      expect(created?.body).toEqual({ name: "my-repo", description: "Claude Code sessions." });
      expect(created?.headers.get("x-sovara-agent-token")).toBe("svra_key_env");
      expect(server.paths().includes("/turns")).toBe(opened);
    }
  });

  it("creates the project on the server the SDK records to", async () => {
    vi.stubEnv("SOVARA_API_KEY", "svra_key_env");
    let sessions = 0;
    const created = async () => {
      const server = fakeServer();
      sessions += 1;
      server.lost.missingProject = true;
      await handle(event("UserPromptSubmit", { session_id: `s-${sessions}`, prompt: "hi" }), { fetch: server.fetch });
      return server.requests.find((r) => r.path === "/api/projects")?.url;
    };
    expect(await created()).toBe("http://exec.test/api/projects");
    vi.stubEnv("SOVARA_EXEC_SERVER_URL", "");
    expect(await created()).toBe("https://app.sovara-labs.com/api/projects");
    mkdirSync(join(dir, ".sovara"), { recursive: true });
    writeFileSync(join(dir, ".sovara", "app_session.json"), JSON.stringify({ version: 1, origin: "https://sovara.example/" }));
    expect(await created()).toBe("https://sovara.example/api/projects");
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
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    expect(statSync(join(stateDir(), "s1.json")).mode & 0o777).toBe(0o600);

    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    expect(await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: down })).toBeNull();
    expect(await handle({ hook_event_name: "Unknown" })).toBeNull();
    expect(() => load("../escape")).toThrow();
  });

  it("ends a retried lesson retrieval at the lessons timeout", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    server.lost.failingLessons = true;
    server.lost.lessonStatus = 503; // retried by the SDK
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const output = handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch });
      await vi.advanceTimersByTimeAsync(LESSONS_TIMEOUT_MS);
      expect(await output).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    expect(server.paths().filter((p) => p === "/lesson-retrievals").length).toBeGreaterThan(1);
  });

  it("counts a reply still being written toward the next reply", async () => {
    const server = fakeServer();
    const transcript = join(dir, "transcript.jsonl");
    appendFileSync(transcript, "");
    const run = (name: string, fields?: Record<string, unknown>) =>
      handle(event(name, { transcript_path: transcript, ...fields }), { fetch: server.fetch });
    await run("SessionStart");
    await run("UserPromptSubmit", { prompt: "hi" });
    const lines = assistant("m1", "claude-opus-5-5", 5).map((entry) => `${JSON.stringify(entry)}\n`).join("");
    appendFileSync(transcript, lines.slice(0, 20));
    await run("Stop", { last_assistant_message: "a" });
    appendFileSync(transcript, lines.slice(20));
    append(transcript, ...assistant("m2", "claude-opus-5-5", 7));
    await run("Stop", { last_assistant_message: "b" });

    const [first, second] = server.records().map((r) => r.outcome.value.output.usage ?? null);
    expect(first).toBeNull();
    expect(second.input_tokens).toBe(12);
  });

  it("retrieves lessons for a question in the current session", async () => {
    const server = fakeServer();
    expect(await findLessons("How do we deploy?", { fetch: server.fetch })).toBe(NO_SESSION_ID);
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    expect(await findLessons("How do we deploy?", { fetch: server.fetch })).toBe(NO_SESSION);

    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    expect(await findLessons("How do we deploy?", { fetch: server.fetch })).toBe("Run the tests first.");
    const retrieval = server.requests.at(-1)!.body;
    expect([retrieval.context, retrieval.turn_id]).toEqual(["How do we deploy?", "turn-1"]);

    server.lost.lessons = null;
    expect(await findLessons("Anything?", { fetch: server.fetch })).toBe(NO_LESSONS);

    // Sovara being slow is an error, not "no lessons".
    server.lost.failingLessons = true;
    server.lost.lessonStatus = 503;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const slow = expect(findLessons("Anything?", { fetch: server.fetch })).rejects.toBeInstanceOf(LessonsTimeout);
      await vi.advanceTimersByTimeAsync(LESSONS_TIMEOUT_MS);
      await slow;
    } finally {
      vi.useRealTimers();
    }
  });
});
