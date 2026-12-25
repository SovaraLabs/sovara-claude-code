import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projects, status, useProject, UsageError } from "../src/commands.js";
import { statusline } from "../src/statusline.js";
import { handle } from "../src/hooks.js";
import { projectChoice } from "../src/project.js";
import { load, NOT_RECORDING } from "../src/state.js";

const HEALTH = {
  status: "ok",
  service: "sovara-exec-server",
  compatibility: { component: "exec-server", contracts: { "runner-api": [6] } },
};

/** A fake exec server; every recording is trace-1 in project-1. */
function fakeServer(refused: string[] = [], missing: string[] = []) {
  const requests: Array<{ path: string; body: Record<string, any> }> = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/exec/health") return Response.json(HEALTH);
    const body = JSON.parse(String(init?.body ?? "{}"));
    requests.push({ path, body });
    if (path === "/exec/traces" && refused.includes(body.project_name)) {
      return Response.json({ error: "forbidden", message: "No access." }, { status: 403 });
    }
    if (path === "/api/projects") {
      if (missing.includes(body.name)) missing.splice(missing.indexOf(body.name), 1);
      return Response.json({}, { status: 201 });
    }
    if (path === "/exec/traces" && missing.includes(body.project_name)) {
      return Response.json({ error: "not_found", message: "Project not found." }, { status: 404 });
    }
    if (path === "/exec/traces") {
      return Response.json({
        trace_id: "trace-1", recording_id: "rec-1", project_id: "project-1", appended: false, trace_write_token: "t",
      });
    }
    if (path.endsWith("/turns")) return Response.json({ turn_id: "turn-1", recording_id: "rec-1" });
    if (path.endsWith("/lesson-retrievals")) {
      return Response.json({ ok: true, lesson_context: { text: "Run the tests first.", retrieval_id: "r1" } });
    }
    return Response.json({ ok: true });
  }) as unknown as typeof globalThis.fetch;
  const paths = () => requests.map((r) => r.path.replace("/exec/traces/trace-1", "") || r.path);
  return { fetch, requests, paths };
}

const event = (name: string, fields: Record<string, unknown> = {}) => ({
  hook_event_name: name, session_id: "s1", cwd: "/work/my-repo", ...fields,
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sovara-claude-code-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("SOVARA_EXEC_SERVER_URL", "http://exec.test");
  vi.stubEnv("SOVARA_PROJECT", "");
  vi.stubEnv("CLAUDE_PROJECT_DIR", "");
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
});

describe("plugin commands", () => {
  it("gives the plugin's own commands no lessons and doesn't count them", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    expect(await handle(event("UserPromptSubmit", { prompt: "/sovara:status" }), { fetch: server.fetch })).toBeNull();
    await handle(event("UserPromptSubmit", { prompt: "Fix the build" }), { fetch: server.fetch });

    expect(server.paths().filter((p) => p === "/lesson-retrievals")).toHaveLength(1);
    const inputs = server.requests.filter((r) => r.path === "/exec/log-fields").map((r) => r.body.payload.trace_input);
    // The command is the input only until the first real prompt replaces it.
    expect(inputs).toEqual(["/sovara:status", "Fix the build"]);
    expect([load("s1")!.prompts, load("s1")!.prompts_with_lessons]).toEqual([1, 1]);
  });

  it("sets the trace input of a session without state, such as a forked resume", async () => {
    const server = fakeServer();
    await handle(event("SessionStart", { source: "resume" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "And one more thing" }), { fetch: server.fetch });
    expect(server.paths()).toContain("/exec/log-fields");
  });

  it("saves to the session's project directory, not the cwd", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "node_modules");
    // Hooks get CLAUDE_PROJECT_DIR; the Bash tool doesn't, and Claude may have cd'd elsewhere.
    vi.stubEnv("CLAUDE_PROJECT_DIR", repo);
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_PROJECT_DIR", "");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");

    await useProject(["Lending", "team", "--save", "team", "--create"], undefined);
    expect(existsSync(join(repo, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(repo, "src", ".claude"))).toBe(false);
    // A personal choice stays out of Git, once.
    for (let i = 0; i < 2; i++) await useProject(["Lending", "team", "--save", "local", "--create"]);
    expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe("node_modules");
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    expect(exclude.endsWith("\n/.claude/settings.local.json\n")).toBe(true);
    expect(exclude.split("settings.local.json")).toHaveLength(2);
    await expect(useProject(["Lending", "--save", "toString"])).rejects.toThrow("--save takes local, team or user.");
    vi.unstubAllGlobals();
  });

  it("shows the project, where it came from, the trace and the lessons", async () => {
    const server = fakeServer();
    vi.stubEnv("SOVARA_PROJECT", "Lending team");
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "hi" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");

    expect(status().replace(/https?:\/\/[^/\s]+\/project\//g, "<server>/project/").split("\n")).toEqual([
      "Sovara project: Lending team (from the SOVARA_PROJECT environment variable)",
      "Project page: <server>/project/project-1",
      "This session's trace: <server>/project/project-1/trace/trace-1",
      "Lessons added to 1 of 1 prompts in this session.",
      "Switch project: /sovara:use-project <name> [--save local|team|user]",
    ]);
    expect(statusline({ session_id: "s1" })).toBe("Sovara: Lending team · lessons on 1/1 prompts");
    expect(statusline({})).toBe("Sovara: not recording");
  });

  it("says when the session isn't recorded, until a prompt opens its trace", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = ["my-repo"];
    const server = fakeServer(refused);
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "/sovara:status" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    expect(status()).toBe(`Sovara project: my-repo (from the working folder's name)\n${NOT_RECORDING}`);

    refused.length = 0;
    await handle(event("UserPromptSubmit", { prompt: "/sovara:status" }), { fetch: server.fetch });
    expect(status()).toContain("/trace/trace-1");

    await handle(event("SessionEnd"), { fetch: server.fetch });
    expect(status()).toContain(NOT_RECORDING);
  });

  it("switches the session to another project and saves the choice", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude", "settings.json"), '{"permissions": {"allow": ["Read"]}}');
    vi.stubEnv("CLAUDE_PROJECT_DIR", repo);
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "First task" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");

    const output = await useProject(["Lending", "team", "--save", "team"]);

    expect(output).toContain("This session records to Lending team from your next prompt.");
    const opened = () => server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.body.project_name);
    // The switch waits for the next prompt, so the current turn ends in the trace it started in.
    expect(opened()).toEqual(["my-repo"]);
    await handle(event("UserPromptSubmit", { prompt: "Next task" }), { fetch: server.fetch });
    expect(opened()).toEqual(["my-repo", "Lending team"]);
    expect(server.paths()).toContain("/complete");
    expect(JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"))).toEqual({
      permissions: { allow: ["Read"] }, env: { SOVARA_PROJECT: "Lending team" },
    });
    const state = load("s1")!;
    expect([state.project, state.project_source, state.pending_project]).toEqual(["Lending team", "a switch in this session", null]);
    expect(projects().split("\n")[0]).toBe("This session records to: Lending team (from a switch in this session)");
    await expect(useProject(["x", "--save", "everywhere"])).rejects.toBeInstanceOf(UsageError);
    vi.unstubAllGlobals();
  });

  it("gives task commands lessons and keeps info replies out of the trace output", async () => {
    const server = fakeServer();
    const run = (name: string, fields: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    await run("UserPromptSubmit", { prompt: "/sovara:fix-issue 12" });
    await run("Stop", { last_assistant_message: "Fixed issue 12." });
    await run("UserPromptSubmit", { prompt: "/sovara:status" });
    await run("Stop", { last_assistant_message: "Sovara project: my-repo" });
    // Claude Code's own /status isn't this plugin's command.
    await run("UserPromptSubmit", { prompt: "/status" });

    expect(server.paths().filter((p) => p === "/lesson-retrievals")).toHaveLength(2);
    const outputs = server.requests.filter((r) => r.path === "/exec/log-fields").map((r) => r.body.payload.trace_output).filter(Boolean);
    expect(outputs).toEqual(["Fixed issue 12."]);
  });

  it("rejects unknown options and switches to a new project with --create", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");

    await expect(useProject(["Lending", "--save=team"])).rejects.toThrow("Unknown option --save=team");
    expect(await useProject(["Brand", "new", "--create"])).toContain("This session records to Brand new from your next prompt.");
    vi.unstubAllGlobals();
  });

  it("keeps the session where it is and tells Claude when the server refuses a switch", async () => {
    const server = fakeServer(["Secret"]);
    vi.stubGlobal("fetch", server.fetch);
    const run = (name: string, fields: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    await useProject(["Secret", "--create"]);

    const context = JSON.parse((await run("UserPromptSubmit", { prompt: "Next task" }))!).hookSpecificOutput.additionalContext;
    expect(context.startsWith("Sovara couldn't switch this session to the project Secret")).toBe(true);
    expect(context.endsWith("Run the tests first.")).toBe(true);
    expect([load("s1")!.project, load("s1")!.pending_project]).toEqual(["my-repo", null]);
    await run("UserPromptSubmit", { prompt: "And another" }); // not retried
    // The switch is tried before the first prompt opens the session's own project.
    const opened = server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.body.project_name);
    expect(opened).toEqual(["Secret", "my-repo"]);
    vi.unstubAllGlobals();
  });

  it("creates a missing project on a switch only with --create", async () => {
    vi.stubEnv("SOVARA_API_KEY", "svra_key");
    const server = fakeServer([], ["Typo", "Brand new"]);
    const run = (name: string, fields: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    vi.stubEnv("PATH", ""); // without the CLI, use-project can't check the name itself

    await useProject(["Typo"]);
    const refused = JSON.parse((await run("UserPromptSubmit", { prompt: "One" }))!).hookSpecificOutput.additionalContext;
    expect(refused.startsWith("Sovara couldn't switch this session to the project Typo")).toBe(true);
    await useProject(["Brand", "new", "--create"]);
    await run("UserPromptSubmit", { prompt: "Two" });

    expect(server.requests.filter((r) => r.path === "/api/projects").map((r) => r.body.name)).toEqual(["Brand new"]);
    expect(load("s1")!.project).toBe("Brand new");
  });

  it("keeps a project's trace input when switching back to it", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const run = (name: string, fields: Record<string, unknown>) => handle(event(name, fields), { fetch: server.fetch });
    await run("SessionStart", { source: "startup" });
    await run("UserPromptSubmit", { prompt: "Fix the build" });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    for (const [project, prompt] of [["Lending", "Lending task"], ["my-repo", "Back home"]]) {
      await useProject([project, "--create"]);
      await run("UserPromptSubmit", { prompt });
    }

    const inputs = server.requests
      .filter((r) => r.path === "/exec/log-fields" && "trace_input" in r.body.payload)
      .map((r) => r.body.payload.trace_input);
    expect(inputs).toEqual(["Fix the build", "Lending task"]);
    vi.unstubAllGlobals();
  });

  it("reopens a resumed session's trace in its own project", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    await handle(event("SessionStart", { source: "startup" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "Fix the build" }), { fetch: server.fetch });
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
    await useProject(["Lending", "team", "--create"]);
    await handle(event("UserPromptSubmit", { prompt: "Next task" }), { fetch: server.fetch });
    await handle(event("SessionEnd", { reason: "exit" }), { fetch: server.fetch });

    await handle(event("SessionStart", { source: "resume" }), { fetch: server.fetch });
    await handle(event("UserPromptSubmit", { prompt: "One more thing" }), { fetch: server.fetch });

    const opened = server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.body.project_name);
    expect(opened).toEqual(["my-repo", "Lending team", "Lending team"]);
    expect([load("s1")!.closed, load("s1")!.prompts]).toEqual([false, 3]);
    vi.unstubAllGlobals();
  });

  it("lets a saved project win in Claude Code's order", () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", dir);
    vi.stubEnv("SOVARA_PROJECT", "From env");
    mkdirSync(join(dir, ".claude"));
    const save = (name: string, value: string) =>
      writeFileSync(join(dir, ".claude", name), JSON.stringify({ env: { SOVARA_PROJECT: value } }));

    expect(projectChoice({ cwd: dir })).toEqual(["From env", "the SOVARA_PROJECT environment variable"]);
    save("settings.json", "Team");
    expect(projectChoice({ cwd: dir })).toEqual(["Team", ".claude/settings.json"]);
    save("settings.local.json", "Mine");
    expect(projectChoice({ cwd: dir })).toEqual(["Mine", ".claude/settings.local.json"]);
  });
});
