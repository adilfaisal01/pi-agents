"""HTTP client behaviour: schema drift, retries, and cache-type coercion."""

import http.client
import json
import threading
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from ollama_cloud_sync.api import ApiError, Client, Metadata, parse_show


def test_base_url_needs_a_scheme():
    with pytest.raises(ApiError, match="http://"):
        Client("key", "ollama.com")


def test_empty_key_is_rejected():
    with pytest.raises(ApiError, match="no API key"):
        Client("")


def test_list_retries_protocol_errors(monkeypatch):
    calls = []

    def boom(*_args, **_kwargs):
        calls.append(1)
        raise http.client.BadStatusLine("HELLO I AM NOT HTTP")

    client = Client("key", "http://example.invalid", retries=2, sleep=lambda _s: None)
    monkeypatch.setattr(client._opener, "open", boom)
    with pytest.raises(ApiError, match="failed after 2 attempts"):
        client.list_models()
    assert len(calls) == 2


def test_show_retries_transport_errors(monkeypatch):
    def boom(*_args, **_kwargs):
        raise urllib.error.URLError("connection refused")

    client = Client("key", "http://example.invalid", retries=3, sleep=lambda _s: None)
    monkeypatch.setattr(client._opener, "open", boom)
    with pytest.raises(ApiError):
        client.show("kimi-k3")


def test_malformed_show_is_a_value_error():
    with pytest.raises(ValueError, match="capabilities is int"):
        parse_show("x", {"capabilities": 7})


def test_missing_capabilities_assumes_a_chat_model():
    meta = parse_show("x", {"model_info": {"x.context_length": 1000}})
    assert meta.completion is True
    assert meta.context_window == 1000


def test_context_length_ignores_booleans():
    meta = parse_show("x", {"model_info": {"x.context_length": True, "y.context_length": 4096}})
    assert meta.context_window == 4096


def test_string_booleans_are_read_as_written():
    meta = Metadata.from_dict("y", {"vision": "false", "thinking": "no"})
    assert meta.vision is False and meta.thinking is False


def test_from_dict_coerces_cached_types():
    meta = Metadata.from_dict(
        "x", {"context_window": "1048576", "vision": "yes", "thinking": 1, "capabilities": None}
    )
    assert meta.context_window is None
    assert meta.vision is True
    assert meta.thinking is True
    assert meta.capabilities == ()


def test_truncated_error_body_is_ignored():
    from ollama_cloud_sync.api import _read_error_body

    class Truncated(urllib.error.HTTPError):
        def read(self, *_args, **_kwargs):
            raise http.client.IncompleteRead(b"")

    exc = Truncated("http://example.invalid", 503, "unavailable", {}, None)
    assert _read_error_body(exc) == ""


def test_metadata_roundtrips_every_field():
    meta = parse_show(
        "kimi-k3.1-pro",
        {
            "capabilities": ["vision", "thinking", "completion", "tools"],
            "details": {
                "family": "kimi-k3",
                "parameter_size": "2812",
                "quantization_level": "MXFP4",
            },
            "model_info": {"kimi-k3.context_length": 1048576},
            "thinking": {"values": [False, "low", "high", "max"]},
        },
    )
    restored = Metadata.from_dict(meta.id, meta.to_dict())
    assert restored == meta
    assert isinstance(meta.to_dict()["capabilities"], list)


def test_from_dict_passes_unknown_fields_through():
    meta = Metadata.from_dict("x", {"context_window": 1000, "future_field": "kept"})
    assert meta.context_window == 1000


def _serve(handler) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def test_cross_origin_redirect_does_not_leak_the_bearer_token():
    seen: dict[str, object] = {}

    class Target(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_GET(self):
            seen["authorization"] = self.headers.get("Authorization")
            body = json.dumps({"object": "list", "data": []}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    target = _serve(Target)
    location = f"http://127.0.0.1:{target.server_address[1]}/v1/models"

    class Redirect(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_GET(self):
            self.send_response(302)
            self.send_header("Location", location)
            self.send_header("Content-Length", "0")
            self.end_headers()

    redirect = _serve(Redirect)
    try:
        client = Client("SECRET-KEY", f"http://127.0.0.1:{redirect.server_address[1]}")
        assert client.list_models() == []
        assert seen["authorization"] is None, "the API key must not follow a cross-origin redirect"
    finally:
        for server in (redirect, target):
            server.shutdown()
            server.server_close()


def test_non_utf8_body_is_an_api_error():
    class Garbage(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "4")
            self.end_headers()
            self.wfile.write(b"caf\xe9")

    server = _serve(Garbage)
    try:
        client = Client("key", f"http://127.0.0.1:{server.server_address[1]}", retries=1)
        with pytest.raises(ApiError, match="unusable body"):
            client.list_models()
    finally:
        server.shutdown()
        server.server_close()
