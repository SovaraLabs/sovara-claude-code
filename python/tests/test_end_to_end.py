"""Real Claude Code sessions recorded by each runtime's hooks against a real exec server.

Claude Code (``claude`` on PATH) runs with a scripted Anthropic-compatible model, so no paid
model is called. The exec server is ``tests.integration_backend`` from the sovara checkout named
by ``SOVARA_REPO``, with ``uv sync`` done and the dev Postgres running. Without either, the
tests are skipped.

    SOVARA_REPO=~/sovara uv run pytest tests/test_end_to_end.py

The TypeScript runtime runs ``typescript/dist/cli.js``: build it first (``npm run build``).
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
import threading
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import pytest

REPO = os.environ.get("SOVARA_REPO", "").strip()
CLAUDE = shutil.which("claude")
CLI_JS = Path(__file__).resolve().parents[2] / "typescript" / "dist" / "cli.js"
PROMPTS = ("List the files.", "Now say hi.")

pytestmark = pytest.mark.skipif(
    not REPO or CLAUDE is None, reason="needs SOVARA_REPO (a sovara checkout) and claude"
)

# Runs tests.integration_backend with test routes it lacks: the trace's name (with its turns,
# in the shape GET /e2e/recordings will return them, for a backend that does not yet), and
# lessons turned on by the caller's own trace identifier.
BACKEND = """
import json
import tests.integration_backend as backend

build = backend.build_app


def build_app():
    app = build()
    from sqlalchemy import select
    from sovara_server_common.database.engine import session_scope
    from sovara_server_common.database.models import Trace, TraceTurn

    def canonical(session, trace):
        found = select(Trace.trace_id).where(Trace.external_trace_ref == trace)
        return session.scalar(found) or trace

    async def wrapped(scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] == "http" and path.startswith("/e2e/traces/"):
            with session_scope() as session:
                trace_id = canonical(session, path.removeprefix("/e2e/traces/"))
                rows = session.scalars(
                    select(TraceTurn)
                    .where(TraceTurn.trace_id == trace_id)
                    .order_by(TraceTurn.turn_no)
                ).all()
                name = session.scalar(select(Trace.name).where(Trace.trace_id == trace_id))
                turns = [
                    {
                        "turn_id": row.turn_id,
                        "turn_input": row.turn_input,
                        "turn_output": row.turn_output,
                        "turn_no": row.turn_no,
                        "turn_output_step_uuid": row.turn_output_step_uuid,
                        "ended_at": row.ended_at and row.ended_at.isoformat(),
                    }
                    for row in rows
                ]
                body = json.dumps({"name": name, "turns": turns}).encode()
            headers = [(b"content-type", b"application/json")]
            await send({"type": "http.response.start", "status": 200, "headers": headers})
            await send({"type": "http.response.body", "body": body})
            return
        if scope["type"] == "http" and path.endswith("/lessons"):
            trace = path.removeprefix("/e2e/recordings/").removesuffix("/lessons")
            with session_scope() as session:
                trace_id = canonical(session, trace)
            scope = {**scope, "path": f"/e2e/recordings/{trace_id}/lessons", "raw_path": None}
        await app(scope, receive, send)

    return wrapped


backend.build_app = build_app
backend.main()
"""


def _sse(blocks: list[dict[str, Any]], stop: str) -> bytes:
    events = [
        {
            "type": "message_start",
            "message": {
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": "scripted",
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        }
    ]
    for index, block in enumerate(blocks):
        if block["type"] == "text":
            start = {"type": "text", "text": ""}
            delta = {"type": "text_delta", "text": block["text"]}
        else:
            start = {**block, "input": {}}
            delta = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
        events += [
            {"type": "content_block_start", "index": index, "content_block": start},
            {"type": "content_block_delta", "index": index, "delta": delta},
            {"type": "content_block_stop", "index": index},
        ]
    events += [
        {
            "type": "message_delta",
            "delta": {"stop_reason": stop, "stop_sequence": None},
            "usage": {"output_tokens": 1},
        },
        {"type": "message_stop"},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def _prompt(messages: list[dict[str, Any]]) -> str:
    """Return the latest prompt: the last text block of a user message, outside reminders."""
    for message in reversed(messages):
        content = message.get("content")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
        texts = [
            b["text"]
            for b in blocks or []
            if b.get("type") == "text" and not b["text"].startswith("<")
        ]
        if message.get("role") == "user" and texts:
            return texts[-1]
    return ""


class ScriptedModel(BaseHTTPRequestHandler):
    """Answer the Messages API: each prompt runs one Bash call, then replies "Done: <prompt>".

    Requests without tools (Claude Code's own side requests) get "ok".
    """

    def log_message(self, *args: Any) -> None:
        return

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if "count_tokens" in self.path:
            self._send("application/json", json.dumps({"input_tokens": 1}).encode())
            return
        messages = body.get("messages") or []
        prompt = _prompt(messages)
        # Claude Code reshapes earlier messages between requests, so the model remembers which
        # prompts already ran their call instead of reading it from the conversation.
        answered = prompt in self.server.answered  # type: ignore[attr-defined]
        if body.get("tools") and not answered:
            command = {"command": "ls", "description": "List files"}
            blocks = [
                {
                    "type": "tool_use",
                    "id": f"toolu_{len(messages)}",
                    "name": "Bash",
                    "input": command,
                }
            ]
            stop = "tool_use"
            self.server.answered.add(prompt)  # type: ignore[attr-defined]
        else:
            text = f"Done: {prompt}" if body.get("tools") else "ok"
            blocks, stop = [{"type": "text", "text": text}], "end_turn"
        if body.get("stream"):
            self._send("text/event-stream", _sse(blocks, stop))
            return
        message = {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "scripted",
            "content": blocks,
            "stop_reason": stop,
            "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
        self._send("application/json", json.dumps(message).encode())

    def _send(self, content_type: str, data: bytes) -> None:
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@pytest.fixture(scope="module")
def backend() -> Iterator[str]:
    process = subprocess.Popen(
        ["uv", "run", "--no-sync", "python", "-c", BACKEND],
        cwd=REPO,
        stdout=subprocess.PIPE,
        text=True,
    )
    assert process.stdout is not None
    url = process.stdout.readline().strip()
    try:
        assert url.startswith("http://"), "tests.integration_backend did not start"
        yield url
    finally:
        process.terminate()
        process.wait(timeout=30)


@pytest.fixture
def model() -> Iterator[str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), ScriptedModel)
    server.answered = set()  # type: ignore[attr-defined]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()


def _hook_command(runtime: str) -> str:
    if runtime == "python":
        return f"{shlex.quote(sys.executable)} -m sovara_claude_code hook"
    if not CLI_JS.exists():
        pytest.skip("build the TypeScript package first: npm run build")
    return f"node {shlex.quote(str(CLI_JS))} hook"


def _read_until(process: subprocess.Popen, kind: str) -> dict[str, Any]:
    assert process.stdout is not None
    for line in process.stdout:
        message = json.loads(line)
        if message.get("type") == kind:
            return message
    raise AssertionError(f"Claude Code exited before {kind}")


def _run_session(tmp_path: Path, backend: str, model: str, runtime: str) -> str:
    """Run one Claude Code session with two prompts, each after the last reply; return its ID."""
    events = ("SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd")
    hook = [{"hooks": [{"type": "command", "command": _hook_command(runtime), "timeout": 15}]}]
    settings = tmp_path / "settings.json"
    settings.write_text(json.dumps({"hooks": dict.fromkeys(events, hook)}))
    project = tmp_path / "project"
    project.mkdir()
    session_id = str(uuid.uuid4())
    trace = f"claude-code:{session_id}"
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tmp_path / "home"),
        "CLAUDE_CONFIG_DIR": str(tmp_path / "home" / ".claude"),
        "ANTHROPIC_BASE_URL": model,
        "ANTHROPIC_API_KEY": "sk-test",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "SOVARA_EXEC_SERVER_URL": backend,
        "SOVARA_AGENT_TOKEN": "test-token",
        "SOVARA_PROJECT": f"claude-code-e2e-{runtime}",
    }
    process = subprocess.Popen(
        [
            str(CLAUDE),
            "-p",
            "--input-format=stream-json",
            "--output-format=stream-json",
            "--verbose",
            f"--settings={settings}",
            "--allowedTools=Bash",
            "--model=claude-sonnet-4-5",
            f"--session-id={session_id}",
        ],
        cwd=project,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    assert process.stdin is not None
    # A host that stops answering fails the test instead of hanging it.
    watchdog = threading.Timer(180, process.kill)
    watchdog.start()
    try:
        # Claude Code runs SessionStart before it reads a prompt.
        started = {"subtype": "hook_response", "hook_event": "SessionStart"}
        while not started.items() <= _read_until(process, "system").items():
            continue
        for prompt in PROMPTS:
            message = {"type": "user", "message": {"role": "user", "content": prompt}}
            process.stdin.write(json.dumps(message) + "\n")
            process.stdin.flush()
            assert _read_until(process, "result")["subtype"] == "success"
            if prompt == PROMPTS[0]:
                # The first prompt opened the recording; the second prompt gets lessons.
                httpx.post(f"{backend}/e2e/recordings/{trace}/lessons").raise_for_status()
        process.stdin.close()  # Claude Code exits and runs SessionEnd.
        assert process.wait(timeout=60) == 0
    finally:
        watchdog.cancel()
        process.kill()
    return trace


@pytest.mark.parametrize("runtime", ["python", "typescript"])
def test_each_prompt_is_a_turn_ended_with_its_reply(tmp_path, backend, model, runtime):
    trace = _run_session(tmp_path, backend, model, runtime)

    recorded = httpx.get(f"{backend}/e2e/recordings/{trace}", timeout=60).raise_for_status()
    stored = recorded.json()
    named = httpx.get(f"{backend}/e2e/traces/{trace}").raise_for_status().json()
    # TODO: drop the fallback once feat/judges returns turns from GET /e2e/recordings.
    turns = stored["turns"] if "turns" in stored else named["turns"]

    assert named["name"] == PROMPTS[0]
    assert [turn["turn_no"] for turn in turns] == sorted(turn["turn_no"] for turn in turns)
    assert [recording["status"] for recording in stored["recordings"]] == ["completed"]
    assert [turn["turn_input"] for turn in turns] == list(PROMPTS)
    assert [turn["turn_output"] for turn in turns] == [f"Done: {prompt}" for prompt in PROMPTS]
    assert all(turn["ended_at"] for turn in turns)
    for turn in turns:
        steps = [step for step in stored["steps"] if step["turn_id"] == turn["turn_id"]]
        # Each turn holds its Bash call, then Claude's reply, which produced the turn's output.
        assert [step["step_type"] for step in steps] == ["tool_call", "llm_call"]
        assert turn["turn_output_step_uuid"] == steps[-1]["step_uuid"]
    assert all(step["turn_id"] is not None for step in stored["steps"])
    # The second reply's step applied the lesson Claude Code added to the second prompt.
    applied = {row["step_uuid"]: row["applied_lessons"] for row in stored["lesson_retrievals"]}
    assert applied.get(turns[1]["turn_output_step_uuid"])
