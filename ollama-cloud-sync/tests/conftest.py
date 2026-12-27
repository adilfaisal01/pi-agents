"""Shared fixtures: a local stub of the Ollama HTTP API."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

TEST_KEY = "test-key"

SHOW_PAYLOADS: dict[str, dict] = {
    "kimi-k3": {
        "capabilities": ["vision", "thinking", "completion", "tools"],
        "details": {"family": "kimi-k3", "parameter_size": "2812000000000"},
        "model_info": {"kimi-k3.context_length": 1048576},
        "thinking": {"values": [False, "low", "high", "max"], "default": "max"},
    },
    "gpt-oss:120b": {
        "capabilities": ["completion", "tools", "thinking"],
        "details": {"family": "gptoss", "parameter_size": "116829156672"},
        "model_info": {"gptoss.context_length": 131072},
    },
    "gpt-oss:20b": {
        "capabilities": ["completion", "tools", "thinking"],
        "details": {"family": "gptoss", "parameter_size": "20914757184"},
        "model_info": {"gptoss.context_length": 131072},
    },
    "deepseek-v4.1-flash": {
        "capabilities": ["completion", "thinking", "tools", "vision"],
        "details": {"family": "deepseek_v41"},
        "model_info": {"deepseek_v41.context_length": 1048576},
    },
    "minimax-m3": {
        "capabilities": ["completion", "tools", "thinking", "vision"],
        "details": {"family": "minimax-m3"},
        "model_info": {"minimax-m3.context_length": 512000},
    },
    "nemotron-3-ultra": {
        "capabilities": ["completion", "thinking", "tools"],
        "details": {"family": ""},
        "model_info": {".context_length": 262144},
    },
    "clef:27b": {
        "capabilities": ["decision", "vision"],
        "details": {"family": "qwen35"},
        "model_info": {"qwen35.context_length": 65536},
    },
}


class Stub:
    """Mutable behaviour switches for the stub server."""

    def __init__(self) -> None:
        self.served: list[str] = ["kimi-k3", "gpt-oss:120b", "gpt-oss:20b", "minimax-m3"]
        self.payloads: dict[str, dict] = json.loads(json.dumps(SHOW_PAYLOADS))
        self.list_status = 200
        self.fail_show: set[str] = set()
        self.show_status: int | None = None
        self.requests: list[tuple[str, str]] = []
        #: Called with the model id on every /api/show, before responding.
        self.on_show: Callable[[str], None] | None = None

    def add(self, model_id: str, payload: dict | None = None) -> None:
        if model_id not in self.served:
            self.served.append(model_id)
        if payload is not None:
            self.payloads[model_id] = payload

    def remove(self, model_id: str) -> None:
        self.served = [m for m in self.served if m != model_id]

    def show_calls(self) -> list[str]:
        return [path for method, path in self.requests if path.startswith("/api/show")]


class _Handler(BaseHTTPRequestHandler):
    stub: Stub
    api_key: str

    def log_message(self, *args):  # silence the default stderr logging
        return

    def _authorised(self) -> bool:
        return self.headers.get("Authorization") == f"Bearer {self.api_key}"

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path != "/v1/models":
            self._send(404, {"error": "not found"})
            return
        if not self._authorised():
            self._send(401, {"error": "unauthorized"})
            return
        if self.stub.list_status != 200:
            self._send(self.stub.list_status, {"error": "upstream"})
            return
        self.stub.requests.append(("GET", "/v1/models"))
        self._send(
            200,
            {
                "object": "list",
                "data": [
                    {"id": model, "object": "model", "owned_by": "ollama"}
                    for model in self.stub.served
                ],
            },
        )

    def do_POST(self) -> None:
        if self.path != "/api/show":
            self._send(404, {"error": "not found"})
            return
        if self.stub.show_status is not None:
            self._send(self.stub.show_status, {"error": "refused"})
            return
        if not self._authorised():
            self._send(401, {"error": "unauthorized"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._send(400, {"error": "bad json"})
            return
        model_id = payload.get("model")
        self.stub.requests.append(("POST", f"/api/show:{model_id}"))
        if self.stub.on_show is not None:
            self.stub.on_show(model_id)
        if model_id in self.stub.fail_show:
            self._send(500, {"error": "show exploded"})
            return
        if model_id not in self.stub.payloads:
            self._send(404, {"error": "model not found"})
            return
        self._send(200, self.stub.payloads[model_id])


@pytest.fixture
def stub() -> Stub:
    return Stub()


@pytest.fixture
def stub_server(stub: Stub):
    handler = type("Handler", (_Handler,), {"stub": stub, "api_key": TEST_KEY})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
def models_json(tmp_path):
    """A minimal models.json shaped like the real one: a curated neighbour plus the target."""
    path = tmp_path / "models.json"
    path.write_text(
        json.dumps(
            {
                "providers": {
                    "ollama": {
                        "name": "Ollama (local proxy)",
                        "baseUrl": "http://localhost:11434/v1",
                        "api": "openai-completions",
                        "apiKey": "ollama",
                        "models": [{"id": "qwen3.5:4b", "name": "Qwen3.5 4B (local)"}],
                    },
                    "ollama-cloud": {
                        "name": "Ollama Cloud (direct)",
                        "baseUrl": "https://ollama.com/v1",
                        "api": "openai-completions",
                        "apiKey": "${OLLAMA_API_OPENCODE_KEY}",
                        "compat": {
                            "supportsDeveloperRole": False,
                            "supportsReasoningEffort": True,
                        },
                        "models": [
                            {
                                "id": "kimi-k3",
                                "name": "Kimi K3",
                                "contextWindow": 1048576,
                                "maxTokens": 32768,
                                "reasoning": True,
                                "input": ["text", "image"],
                            },
                            {
                                "id": "minimax-m3",
                                "name": "MiniMax M3",
                                "contextWindow": 512000,
                                "maxTokens": 32768,
                                "reasoning": True,
                                "input": ["text", "image"],
                                "samplingParams": {"temperature": 0.7},
                            },
                        ],
                    },
                }
            },
            indent=2,
        )
        + "\n"
    )
    return path


@pytest.fixture
def run_sync(monkeypatch, stub_server, models_json, tmp_path):
    """Call the CLI in-process against the stub; returns the exit code."""
    from ollama_cloud_sync import cli

    monkeypatch.setenv("OLLAMA_CLOUD_SYNC_API_KEY", TEST_KEY)
    # Never read the host machine's real config.json.
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))

    def run(*args: str) -> int:
        argv = [
            "--base-url",
            stub_server,
            "--models-json",
            str(models_json),
            "--state-dir",
            str(tmp_path / "state"),
            *args,
        ]
        return cli.entrypoint(argv=argv)

    return run
