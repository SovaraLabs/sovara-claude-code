"""A Claude Code session recorded through its hooks, against a fake exec server."""

import json
import re
import subprocess
import time

import httpx
import pytest

from sovara_claude_code import _state, handle
from sovara_claude_code.__main__ import main
from sovara_claude_code._hooks import NO_LESSONS, NO_SESSION_ID
from sovara_claude_code._state import NO_SESSION

TOKEN = "write-token-secret"
HEALTH = {
    "status": "ok",
    "service": "sovara-exec-server",
    "compatibility": {"component": "exec-server", "contracts": {"runner-api": [6]}},
    "features": {"lazy_turns": True, "turn_end": True, "lazy_opens": True},
}


class FakeExecServer:
    """Answer the runner-api 6 routes the hooks use and keep the requests."""

    def __init__(self, lessons: str | None = "Run the tests first.") -> None:
        self.lessons = lessons
        self.lost_recordings = 0
        self.failing_turns = 0
        self.failing_status = 500
        self.failing_lessons = False
        self.lesson_status = 500
        self.failing_opens = 0
        self.failing_records = 0
        self.turns = 0
        self.refused_projects: set[str] = set()
        self.requests: list[tuple[str, dict]] = []
        self.timeouts: dict[str, float] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/exec/health":
            return httpx.Response(200, json=HEALTH)
        body = json.loads(request.content or b"{}")
        self.requests.append((path, body))
        self.timeouts[path.rsplit("/", 1)[-1]] = request.extensions["timeout"]["read"]
        if path == "/exec/traces" and self.failing_opens:
            self.failing_opens -= 1
            return httpx.Response(500, json={"error": "internal_error", "message": "x"})
        if path == "/exec/traces" and body.get("project_name") in self.refused_projects:
            return httpx.Response(403, json={"error": "forbidden", "message": "No access."})
        if path == "/exec/traces":
            return httpx.Response(
                200,
                json={
                    "trace_id": "trace-1",
                    "recording_id": "rec-1",
                    "project_id": "project-1",
                    "appended": False,
                    "trace_write_token": TOKEN,
                },
            )
        if path.endswith("/turns"):
            if self.failing_turns:
                self.failing_turns -= 1
                return httpx.Response(self.failing_status, json={"error": "x", "message": "x"})
            if self.lost_recordings:
                self.lost_recordings -= 1
                return httpx.Response(
                    409, json={"error": "recording_inactive", "message": "Not active."}
                )
            self.turns += 1
            return httpx.Response(
                200, json={"turn_id": f"turn-{self.turns}", "recording_id": "rec-1"}
            )
        if path.endswith("/lesson-retrievals") and self.failing_lessons:
            return httpx.Response(self.lesson_status, json={"error": "x", "message": "x"})
        if path.endswith("/lesson-retrievals"):
            context = (
                {"text": self.lessons, "retrieval_id": "retrieval-1"} if self.lessons else None
            )
            return httpx.Response(200, json={"ok": True, "lesson_context": context})
        if path.endswith("/steps/record") and self.failing_records:
            self.failing_records -= 1
            return httpx.Response(500, json={"error": "internal_error", "message": "x"})
        if path.endswith("/steps/record"):
            return httpx.Response(200, json={"ok": True, "step_uuid": body["step_uuid"]})
        return httpx.Response(200, json={"ok": True})

    def paths(self) -> list[str]:
        return [path.removeprefix("/exec/traces/trace-1") or path for path, _ in self.requests]

    def records(self) -> list[dict]:
        return [body for path, body in self.requests if path.endswith("/record")]


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("SOVARA_EXEC_SERVER_URL", "http://exec.test")
    monkeypatch.delenv("SOVARA_PROJECT", raising=False)
    fake = FakeExecServer()
    with httpx.Client(transport=httpx.MockTransport(fake)) as client:
        yield fake, client


def _event(name: str, **fields) -> dict:
    return {"hook_event_name": name, "session_id": "s1", "cwd": "/work/my-repo", **fields}


def _assistant(message_id: str, model: str, text: str, input_tokens: int) -> list[dict]:
    """Return the transcript lines of one response: Claude Code writes one per content block."""
    usage = {
        "input_tokens": input_tokens,
        "output_tokens": 10,
        "cache_read_input_tokens": 100,
        "cache_creation_input_tokens": 1,
    }
    message = {"id": message_id, "model": model, "usage": usage}
    return [
        {"type": "assistant", "message": {**message, "content": [{"type": "thinking"}]}},
        {"type": "assistant", "message": {**message, "content": [{"type": "text", "text": text}]}},
    ]


def _append(transcript, *entries: dict) -> None:
    with transcript.open("a") as file:
        file.writelines(json.dumps(entry) + "\n" for entry in entries)


def test_a_session_is_recorded_with_lessons_tools_and_the_reply(server, tmp_path, caplog):
    fake, client = server
    transcript = tmp_path / "transcript.jsonl"
    _append(transcript, *_assistant("old", "claude-old", "Earlier turn.", 999))
    started = handle(_event("SessionStart", source="startup"), client)
    output = handle(
        _event("UserPromptSubmit", prompt="Fix the build", transcript_path=str(transcript)), client
    )
    _append(
        transcript,
        {"type": "user", "message": {"content": "Fix the build"}},
        *_assistant("m1", "claude-opus-5-5", "Running make.", 5),
        {"type": "assistant", "isSidechain": True, "message": {"id": "sub", "model": "x"}},
        *_assistant("m2", "claude-opus-5-5", "Fixed it.", 7),
    )
    handle(
        _event(
            "PostToolUse",
            tool_name="Bash",
            tool_input={"command": "make"},
            tool_response={"stdout": "ok"},
            tool_use_id="t1",
        ),
        client,
    )
    handle(
        _event(
            "PostToolUseFailure",
            tool_name="Bash",
            tool_input={"command": "x"},
            error="Exit code 1",
            tool_use_id="t2",
        ),
        client,
    )
    stop = _event("Stop", last_assistant_message="Fixed it.", transcript_path=str(transcript))
    handle(stop, client)
    _append(transcript, *_assistant("m3", "claude-opus-5-5", "Also done.", 3))
    handle({**stop, "last_assistant_message": "Also done."}, client)
    handle(_event("SessionEnd", reason="other"), client)

    context = json.loads(started or "")["hookSpecificOutput"]["additionalContext"]
    assert "Sovara project: my-repo." in context and "sovara-claude-code find-lessons" in context
    assert json.loads(output or "")["hookSpecificOutput"]["additionalContext"] == (
        "Run the tests first."
    )
    assert fake.paths() == [
        "/exec/traces",
        "/turns",
        "/exec/log-fields",
        "/lesson-retrievals",
        "/steps/record",
        "/steps/record",
        "/steps/record",
        "/exec/log-fields",
        "/turns/turn-1/end",
        "/steps/record",
        "/exec/log-fields",
        "/complete",
    ]
    opened = fake.requests[0][1]
    assert (opened["project_name"], opened["trace_id"]) == ("my-repo", "claude-code:s1")
    assert opened["name"] == "Fix the build"
    trace_io = [body["payload"] for path, body in fake.requests if path == "/exec/log-fields"]
    assert [{k: v for k, v in p.items() if k != "trace_id"} for p in trace_io] == [
        {"trace_input": "Fix the build"},
        {"trace_output": "Fixed it."},
        {"trace_output": "Also done."},
    ]
    tool, failed, reply, later = fake.records()
    assert tool["call"]["value"]["name"] == "Bash" and tool["turn_id"] == "turn-1"
    assert failed["outcome"]["value"]["status"] == "error"
    assert reply["call"]["value"]["kind"] == "llm"
    assert reply["call"]["value"]["model"] == "claude-opus-5-5"
    output_value = reply["outcome"]["value"]["output"]
    assert output_value["message"]["content"][0]["text"] == "Fixed it."
    # Two responses, each written as two lines; the earlier turn and the subagent are left out.
    assert output_value["usage"] == {
        "input_tokens": 12,
        "output_tokens": 20,
        "cache_read_tokens": 200,
        "cache_write_tokens": 2,
    }
    execution = reply["execution"]["value"]
    assert execution["injected_retrieval_id"] == "retrieval-1"
    sent = [message["content"][0]["text"] for message in execution["input"]["messages"]]
    assert sent == ["Fix the build", "Run the tests first."]
    # The reply is the turn's output, produced by its model step.
    end = next(body for path, body in fake.requests if path.endswith("/end"))
    assert end == {"turn_output": "Fixed it.", "step_uuid": reply["step_uuid"]}
    # The turn ended: a later reply without a new prompt is outside it, records no lessons and
    # counts only the responses after the previous reply.
    assert later["turn_id"] is None and later["execution"] is None
    assert later["outcome"]["value"]["output"]["usage"]["input_tokens"] == 3
    # The state stays, closed, for `claude --resume`.
    assert _state.load("s1")["closed"] is True
    assert TOKEN not in caplog.text


def test_a_resumed_session_keeps_its_recording_and_its_context(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="first"), client)
    resumed = handle(_event("SessionStart", source="compact"), client)
    handle(_event("UserPromptSubmit", prompt="second"), client)
    assert fake.paths().count("/exec/traces") == 1
    assert "Sovara project: my-repo." in resumed


def test_the_recording_opens_at_the_first_prompt(server):
    fake, client = server
    started = handle(_event("SessionStart", source="startup"), client)
    assert fake.paths() == [] and "Sovara project: my-repo." in started
    handle(_event("UserPromptSubmit", prompt="hi"), client)
    assert fake.paths()[0] == "/exec/traces"


def test_the_trace_is_named_after_the_sessions_first_prompt(server, tmp_path):
    fake, client = server
    transcript = tmp_path / "transcript.jsonl"
    lines = [
        {"type": "queue-operation"},
        {"type": "user", "isMeta": True, "message": {"role": "user", "content": "meta"}},
        {"type": "user", "message": {"role": "user", "content": "<command-name>/x"}},
        {
            "type": "user",
            "isCompactSummary": True,
            "message": {"role": "user", "content": "This session is being continued"},
        },
        {
            "type": "user",
            "message": {"role": "user", "content": [{"type": "text", "text": "Fix\n  the build"}]},
        },
        {"type": "user", "message": {"role": "user", "content": "later prompt"}},
    ]
    transcript.write_text("not json\n" + "\n".join(json.dumps(line) for line in lines))
    # A resumed session opens a new recording, named as the first run named it.
    handle(_event("UserPromptSubmit", prompt="Continue", transcript_path=str(transcript)), client)
    handle(_event("SessionEnd", reason="other"), client)
    handle(_event("UserPromptSubmit", prompt="x " * 60), client)
    handle(_event("SessionEnd", reason="other"), client)
    # Shortened by code point, so the emoji at the cut is kept whole.
    handle(_event("UserPromptSubmit", prompt=f"{'y' * 78}🙂 more"), client)

    names = [body["name"] for path, body in fake.requests if path == "/exec/traces"]
    assert names[0] == "Fix the build"
    assert names[1] == ("x " * 40).strip()[:79].rstrip() + "…" and len(names[1]) == 80
    assert names[2] == f"{'y' * 78}🙂…"


def test_state_from_version_0_2_0_starts_a_new_recording(server):
    fake, client = server
    # Version 0.2.0 saved no project.
    _state.save("s1", {"session": "h", "turn": None, "prompt": None})

    handle(_event("SessionStart", source="resume"), client)
    handle(_event("UserPromptSubmit", prompt="hi"), client)

    assert _state.load("s1")["project"] == "my-repo"
    assert fake.paths()[0] == "/exec/traces"


def test_only_the_first_prompt_becomes_the_trace_input(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="first"), client)
    handle(_event("UserPromptSubmit", prompt="second"), client)
    assert fake.paths().count("/exec/log-fields") == 1


def test_the_project_is_the_configured_one_else_the_repository(server, tmp_path, monkeypatch):
    fake, client = server
    clone = tmp_path / "my-checkout"
    (clone / "src").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(clone)], check=True)
    git = ["git", "-C", str(clone), "remote", "add", "origin"]
    subprocess.run([*git, "git@github.com:acme/loan-calculator.git"], check=True)

    handle({**_event("UserPromptSubmit", prompt="hi"), "cwd": str(clone / "src")}, client)
    monkeypatch.setenv("SOVARA_PROJECT", "Lending team")
    handle(
        {**_event("UserPromptSubmit", prompt="hi"), "session_id": "s2", "cwd": str(clone)}, client
    )

    opened = [body["project_name"] for path, body in fake.requests if path == "/exec/traces"]
    assert opened == ["loan-calculator", "Lending team"]


def test_state_is_private_and_failures_never_reach_claude_code(server, tmp_path, monkeypatch):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    assert oct((_state.state_dir() / "s1.json").stat().st_mode & 0o777) == "0o600"

    def down(request):
        raise httpx.ConnectError("down", request=request)

    with httpx.Client(transport=httpx.MockTransport(down)) as broken:
        assert handle(_event("UserPromptSubmit", prompt="hi"), broken) is None
    assert handle({"hook_event_name": "Unknown"}, client) is None
    with pytest.raises(ValueError):
        _state.load("../escape")


def test_a_recording_lost_by_the_server_is_reopened_at_the_next_prompt(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    fake.lost_recordings = 1  # e.g. the exec server restarted

    output = handle(_event("UserPromptSubmit", prompt="Fix the build"), client)

    assert output is not None
    assert fake.paths() == [
        "/exec/traces",
        "/turns",
        "/exec/traces",
        "/turns",
        "/exec/log-fields",
        "/lesson-retrievals",
    ]
    assert fake.requests[2][1]["trace_id"] == "claude-code:s1"


@pytest.mark.parametrize("status", [500, 422])
def test_a_passing_failure_does_not_open_a_second_recording(server, status):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    fake.failing_turns, fake.failing_status = 1, status

    assert handle(_event("UserPromptSubmit", prompt="hi"), client) is None
    assert fake.paths() == ["/exec/traces", "/turns"]


def test_a_failed_lesson_retrieval_still_starts_the_turn(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="first"), client)
    fake.failing_lessons = True

    assert handle(_event("UserPromptSubmit", prompt="second"), client) is None
    handle(_event("Stop", last_assistant_message="Done."), client)

    reply = fake.records()[-1]
    assert reply["turn_id"] == "turn-2"
    assert reply["call"]["value"]["input"]["messages"][0]["content"][0]["text"] == "second"
    # Without a transcript the model and usage stay unknown.
    assert reply["call"]["value"].get("model") is None
    # The first turn's lessons were not added to this prompt.
    assert reply["execution"] is None


def test_a_session_that_could_not_start_is_recorded_from_the_next_prompt(server):
    fake, client = server
    fake.failing_opens = 1
    assert handle(_event("UserPromptSubmit", prompt="hi"), client) is None

    assert handle(_event("UserPromptSubmit", prompt="hi"), client) is not None
    assert fake.paths() == [
        "/exec/traces",
        "/exec/traces",
        "/turns",
        "/exec/log-fields",
        "/lesson-retrievals",
    ]


@pytest.fixture
def own_clients(server, monkeypatch):
    """Route the clients the hooks and the SDK create themselves to the fake server."""
    fake, _ = server
    real_client = httpx.Client
    monkeypatch.setattr(
        "sovara_claude_code._hooks.httpx.Client",
        lambda **kwargs: real_client(transport=httpx.MockTransport(fake), **kwargs),
    )
    return fake


def test_lesson_retrieval_isnt_held_to_the_recording_limit(own_clients):
    fake = own_clients
    handle(_event("SessionStart", source="startup"))
    assert handle(_event("UserPromptSubmit", prompt="hi")) is not None

    assert fake.timeouts["turns"] == 5.0  # the SDK's limit inside short_retries()
    # Retrieval runs outside short_retries(); LESSONS_TIMEOUT_SECONDS bounds it as a whole.
    assert fake.timeouts["lesson-retrievals"] > 5.0


def test_a_retried_lesson_retrieval_ends_at_the_lessons_timeout(own_clients, monkeypatch):
    fake = own_clients
    monkeypatch.setattr("sovara_claude_code._hooks.LESSONS_TIMEOUT_SECONDS", 1.0)
    handle(_event("SessionStart", source="startup"))
    fake.failing_lessons, fake.lesson_status = True, 503  # retried by the SDK

    started = time.monotonic()
    assert handle(_event("UserPromptSubmit", prompt="hi")) is None
    assert time.monotonic() - started < 3
    assert fake.paths().count("/lesson-retrievals") > 1


def test_a_reply_being_written_counts_toward_the_next_reply(server, tmp_path):
    fake, client = server
    transcript = tmp_path / "transcript.jsonl"
    transcript.touch()
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="hi", transcript_path=str(transcript)), client)
    line = "".join(
        json.dumps(entry) + "\n" for entry in _assistant("m1", "claude-opus-5-5", "a", 5)
    )
    with transcript.open("a") as file:
        file.write(line[:20])
    stop = _event("Stop", last_assistant_message="a", transcript_path=str(transcript))
    handle(stop, client)
    with transcript.open("a") as file:
        file.write(line[20:])
    _append(transcript, *_assistant("m2", "claude-opus-5-5", "b", 7))
    handle({**stop, "last_assistant_message": "b"}, client)

    first, second = (r["outcome"]["value"]["output"].get("usage") for r in fake.records())
    assert first is None
    assert second["input_tokens"] == 12


def test_the_lessons_command_retrieves_in_the_current_session(
    server, own_clients, monkeypatch, capsys
):
    fake, client = server
    monkeypatch.delenv("CLAUDE_CODE_SESSION_ID", raising=False)
    assert main(["find-lessons", "How", "do", "we", "deploy?"]) == 0
    assert capsys.readouterr().out.strip() == NO_SESSION_ID
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")
    assert main(["find-lessons", "How", "do", "we", "deploy?"]) == 0
    assert capsys.readouterr().out.strip() == NO_SESSION

    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="hi"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")
    assert main(["find-lessons", "How", "do", "we", "deploy?"]) == 0
    assert capsys.readouterr().out.strip() == "Run the tests first."
    retrieval = fake.requests[-1][1]
    assert (retrieval["context"], retrieval["turn_id"]) == ("How do we deploy?", "turn-1")

    fake.lessons = None
    assert main(["find-lessons", "Anything?"]) == 0
    assert capsys.readouterr().out.strip() == NO_LESSONS
    fake.failing_lessons = True
    assert main(["find-lessons", "Anything?"]) == 1
    assert main(["find-lessons"]) == 1


def test_the_plugins_own_commands_get_no_lessons_and_dont_count(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)

    assert handle(_event("UserPromptSubmit", prompt="/sovara-recording:status"), client) is None
    handle(_event("UserPromptSubmit", prompt="Fix the build"), client)

    assert fake.paths().count("/lesson-retrievals") == 1
    inputs = [b["payload"]["trace_input"] for p, b in fake.requests if p == "/exec/log-fields"]
    # The command is the input only until the first real prompt replaces it.
    assert inputs == ["/sovara-recording:status", "Fix the build"]
    state = _state.load("s1")
    assert (state["prompts"], state["prompts_with_lessons"]) == (1, 1)


def test_a_session_without_state_sets_its_trace_input(server):
    # e.g. `claude --resume --fork-session`, which starts a new session and trace.
    fake, client = server
    handle(_event("SessionStart", source="resume"), client)
    handle(_event("UserPromptSubmit", prompt="And one more thing"), client)
    assert "/exec/log-fields" in fake.paths()


def test_status_shows_the_project_its_source_and_the_trace(server, monkeypatch, capsys):
    fake, client = server
    monkeypatch.setenv("SOVARA_PROJECT", "Lending team")
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="hi"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")

    assert main(["status"]) == 0
    # The links start with the exec server's URL, which the SDK reads at import.
    out = capsys.readouterr().out
    lines = re.sub(r"https?://[^/\s]+/project/", "<server>/project/", out).splitlines()
    assert lines == [
        "Sovara project: Lending team (from the SOVARA_PROJECT environment variable)",
        "Project page: <server>/project/project-1",
        "This session's trace: <server>/project/project-1/trace/trace-1",
        "Lessons added to 1 of 1 prompts in this session.",
        "Switch project: /sovara-recording:use-project <name> [--save local|team|user]",
    ]
    statusline = json.dumps({"session_id": "s1"})
    monkeypatch.setattr("sys.stdin", __import__("io").StringIO(statusline))
    assert main(["statusline"]) == 0
    assert capsys.readouterr().out.strip() == "Sovara: Lending team · lessons on 1/1 prompts"


def test_project_switches_the_session_and_saves_the_choice(
    server, own_clients, tmp_path, monkeypatch, capsys
):
    fake, client = server
    repo = tmp_path / "repo"
    (repo / ".claude").mkdir(parents=True)
    (repo / ".claude" / "settings.json").write_text('{"permissions": {"allow": ["Read"]}}')
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(repo))
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="First task"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")

    assert main(["use-project", "Lending", "team", "--save", "team"]) == 0
    out = capsys.readouterr().out
    assert "This session records to Lending team from your next prompt." in out

    def opened() -> list[str]:
        return [body["project_name"] for path, body in fake.requests if path == "/exec/traces"]

    # The switch waits for the next prompt, so the current turn ends in the trace it started in.
    assert opened() == ["my-repo"]
    handle(_event("UserPromptSubmit", prompt="Next task"), client)
    assert opened() == ["my-repo", "Lending team"]
    assert "/complete" in fake.paths()  # the first recording is closed
    settings = json.loads((repo / ".claude" / "settings.json").read_text())
    assert settings == {
        "permissions": {"allow": ["Read"]},
        "env": {"SOVARA_PROJECT": "Lending team"},
    }
    state = _state.load("s1")
    assert (state["project"], state["project_source"], state["pending_project"]) == (
        "Lending team",
        "a switch in this session",
        None,
    )
    monkeypatch.setattr(
        "sovara_claude_code._commands.accessible_projects",
        lambda: [{"name": "Lending team", "num_traces": 1}, {"name": "my-repo", "num_traces": 3}],
    )
    assert main(["projects"]) == 0
    assert capsys.readouterr().out.splitlines()[:4] == [
        "This session records to: Lending team (from a switch in this session)",
        "Projects you can record to:",
        " * Lending team  (1 trace)",
        "   my-repo  (3 traces)",
    ]
    assert main(["use-project"]) == 1
    assert main(["use-project", "x", "--save", "everywhere"]) == 1


def test_a_switch_before_the_first_prompt_opens_only_the_chosen_project(
    server, own_clients, monkeypatch
):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")
    assert main(["use-project", "Lending", "team"]) == 0

    handle(_event("UserPromptSubmit", prompt="hi"), client)

    opened = [body["project_name"] for path, body in fake.requests if path == "/exec/traces"]
    assert opened == ["Lending team"] and "/complete" not in fake.paths()


def test_a_saved_project_wins_in_claude_codes_order(tmp_path, monkeypatch):
    from sovara_claude_code._project import project_choice

    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    monkeypatch.setenv("SOVARA_PROJECT", "From env")
    (tmp_path / ".claude").mkdir()

    def save(name: str, project: str) -> None:
        (tmp_path / ".claude" / name).write_text(json.dumps({"env": {"SOVARA_PROJECT": project}}))

    assert project_choice({"cwd": str(tmp_path)}) == (
        "From env",
        "the SOVARA_PROJECT environment variable",
    )
    save("settings.json", "Team")
    assert project_choice({"cwd": str(tmp_path)}) == ("Team", ".claude/settings.json")
    save("settings.local.json", "Mine")
    assert project_choice({"cwd": str(tmp_path)}) == ("Mine", ".claude/settings.local.json")


def test_task_commands_get_lessons_and_info_replies_are_not_the_output(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="/sovara-recording:fix-issue 12"), client)
    handle(_event("Stop", last_assistant_message="Fixed issue 12."), client)
    handle(_event("UserPromptSubmit", prompt="/sovara-recording:status"), client)
    handle(_event("Stop", last_assistant_message="Sovara project: my-repo"), client)
    # Claude Code's own /status isn't this plugin's command.
    handle(_event("UserPromptSubmit", prompt="/status"), client)

    assert fake.paths().count("/lesson-retrievals") == 2
    outputs = [
        b["payload"].get("trace_output") for p, b in fake.requests if p == "/exec/log-fields"
    ]
    assert [o for o in outputs if o] == ["Fixed issue 12."]


def test_switching_to_an_unknown_project_needs_create(server, own_clients, monkeypatch, capsys):
    fake, client = server
    monkeypatch.setattr(
        "sovara_claude_code._commands.accessible_projects", lambda: [{"name": "Lending team"}]
    )
    handle(_event("SessionStart", source="startup"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")

    assert main(["use-project", "lending", "team"]) == 1
    assert "Did you mean Lending team?" in capsys.readouterr().err
    assert main(["use-project", "Lending", "--save=team"]) == 1
    assert main(["use-project", "Brand new", "--create"]) == 0
    assert _state.load("s1")["pending_project"] == "Brand new"


def test_a_resumed_session_reopens_its_trace_in_its_own_project(server, own_clients, monkeypatch):
    fake, client = server
    monkeypatch.setattr(
        "sovara_claude_code._commands.accessible_projects", lambda: [{"name": "Lending team"}]
    )
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="Fix the build"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")
    assert main(["use-project", "Lending", "team"]) == 0
    handle(_event("UserPromptSubmit", prompt="Next task"), client)
    handle(_event("SessionEnd", reason="exit"), client)

    handle(_event("SessionStart", source="resume"), client)
    handle(_event("UserPromptSubmit", prompt="One more thing"), client)

    opened = [body["project_name"] for path, body in fake.requests if path == "/exec/traces"]
    assert opened == ["my-repo", "Lending team", "Lending team"]
    state = _state.load("s1")
    assert (state["closed"], state["prompts"]) == (False, 3)


def test_save_goes_to_the_sessions_project_dir_not_the_cwd(
    server, own_clients, tmp_path, monkeypatch
):
    fake, client = server
    repo = tmp_path / "repo"
    (repo / "src").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    (repo / ".gitignore").write_text("node_modules")
    monkeypatch.setattr(
        "sovara_claude_code._commands.accessible_projects", lambda: [{"name": "Lending team"}]
    )
    # Hooks get CLAUDE_PROJECT_DIR; the Bash tool doesn't, and Claude may have cd'd elsewhere.
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(repo))
    handle(_event("SessionStart", source="startup"), client)
    monkeypatch.delenv("CLAUDE_PROJECT_DIR")
    monkeypatch.chdir(repo / "src")
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")

    assert main(["use-project", "Lending", "team", "--save", "team"]) == 0
    assert (repo / ".claude" / "settings.json").exists()
    assert not (repo / "src" / ".claude").exists()
    # A personal choice stays out of Git, once.
    for _ in range(2):
        assert main(["use-project", "Lending", "team", "--save", "local"]) == 0
    assert (repo / ".gitignore").read_text() == "node_modules"
    exclude = (repo / ".git" / "info" / "exclude").read_text()
    assert exclude.endswith("\n/.claude/settings.local.json\n")
    assert exclude.count("settings.local.json") == 1


def test_a_refused_switch_keeps_the_session_and_tells_claude(server, own_clients, monkeypatch):
    fake, client = server
    fake.refused_projects.add("Secret")
    handle(_event("SessionStart", source="startup"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")
    assert main(["use-project", "Secret", "--create"]) == 0

    output = json.loads(handle(_event("UserPromptSubmit", prompt="Next task"), client))
    context = output["hookSpecificOutput"]["additionalContext"]
    assert context.startswith("Sovara couldn't switch this session to the project Secret")
    assert context.endswith("Run the tests first.")
    state = _state.load("s1")
    assert (state["project"], state["pending_project"]) == ("my-repo", None)
    handle(_event("UserPromptSubmit", prompt="And another"), client)  # not retried
    # The switch is tried before the first prompt opens the session's own project.
    opened = [body["project_name"] for path, body in fake.requests if path == "/exec/traces"]
    assert opened == ["Secret", "my-repo"]


def test_switching_back_keeps_that_projects_trace_input(server, own_clients, monkeypatch):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="Fix the build"), client)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "s1")
    for project, prompt in [("Lending", "Lending task"), ("my-repo", "Back home")]:
        assert main(["use-project", project, "--create"]) == 0
        handle(_event("UserPromptSubmit", prompt=prompt), client)

    inputs = [
        b["payload"]["trace_input"]
        for p, b in fake.requests
        if p == "/exec/log-fields" and "trace_input" in b["payload"]
    ]
    assert inputs == ["Fix the build", "Lending task"]


def test_each_prompt_is_a_turn_ended_with_its_reply(server, tmp_path):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    for prompt, reply in [("first", "One."), ("second", "Two.")]:
        handle(_event("UserPromptSubmit", prompt=prompt), client)
        handle(_event("Stop", last_assistant_message=reply), client)

    records = [body for path, body in fake.requests if path.endswith("/record")]
    ends = [(path, body) for path, body in fake.requests if path.endswith("/end")]
    assert [record["turn_id"] for record in records] == ["turn-1", "turn-2"]
    assert ends == [
        (
            "/exec/traces/trace-1/turns/turn-1/end",
            {"turn_output": "One.", "step_uuid": records[0]["step_uuid"]},
        ),
        (
            "/exec/traces/trace-1/turns/turn-2/end",
            {"turn_output": "Two.", "step_uuid": records[1]["step_uuid"]},
        ),
    ]
    assert _state.load("s1")["turn"] is None


def test_a_reply_that_could_not_be_recorded_still_ends_the_turn(server):
    fake, client = server
    handle(_event("SessionStart", source="startup"), client)
    handle(_event("UserPromptSubmit", prompt="first"), client)
    fake.failing_records = 99

    assert handle(_event("Stop", last_assistant_message="One."), client) is None
    fake.failing_records = 0
    handle(_event("UserPromptSubmit", prompt="second"), client)

    end = next(body for path, body in fake.requests if path.endswith("/end"))
    assert end == {"turn_output": "One.", "step_uuid": None}
    # The next prompt started a fresh turn.
    assert fake.paths()[-2:] == ["/turns", "/lesson-retrievals"]
    assert _state.load("s1")["turn"] is not None
