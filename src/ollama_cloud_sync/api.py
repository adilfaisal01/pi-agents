"""HTTP client for the Ollama Cloud model list and per-model metadata.

Two endpoints are used:

* ``GET  {base}/v1/models``  -- the models the account/plan can be served.
* ``POST {base}/api/show``   -- capabilities and context length for one model.

The list endpoint only returns ids, so ``/api/show`` is the only source of the
capability data Pi needs (vision input, thinking, context window).
"""

from __future__ import annotations

import http.client
import json
import random
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, fields
from typing import Any

from . import __version__
from .util import is_int

DEFAULT_BASE_URL = "https://ollama.com"
DEFAULT_TIMEOUT = 30.0
DEFAULT_RETRIES = 3
DEFAULT_WORKERS = 8
RETRY_STATUS = frozenset({408, 425, 429, 500, 502, 503, 504})
RETRY_BACKOFF = 0.8
USER_AGENT = f"ollama-cloud-sync/{__version__} (+pi models.json)"


class ApiError(RuntimeError):
    """The Ollama API could not be reached, or refused the request."""


class AuthError(ApiError):
    """The API key was rejected; retrying every model would only repeat the refusal."""


@dataclass(frozen=True)
class RemoteModel:
    """One entry of the served-model list."""

    id: str


@dataclass(frozen=True)
class Metadata:
    """What ``/api/show`` says about one model."""

    id: str
    context_window: int | None = None
    vision: bool = False
    thinking: bool = False
    tools: bool = False
    completion: bool = False
    family: str = ""
    parameter_size: str = ""
    quantization: str = ""
    thinking_values: tuple[Any, ...] = ()
    capabilities: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        # asdict() keeps this in step with the dataclass: no field list to maintain.
        return {
            key: list(value) if isinstance(value, tuple) else value
            for key, value in asdict(self).items()
        }

    @classmethod
    def from_dict(cls, model_id: str, raw: dict[str, Any]) -> Metadata:
        values: dict[str, Any] = {}
        for field_ in fields(cls):
            if field_.name == "id":
                values["id"] = model_id
                continue
            coerce = _FIELD_COERCERS.get(field_.name, _identity)
            values[field_.name] = coerce(raw.get(field_.name))
        return cls(**values)


class _SameOriginRedirects(urllib.request.HTTPRedirectHandler):
    """Follow redirects, but never carry the API key to another origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is None:
            return None
        old = urllib.parse.urlsplit(req.full_url)
        target = urllib.parse.urlsplit(newurl)
        if (old.scheme, old.netloc) != (target.scheme, target.netloc):
            for container in (new.headers, new.unredirected_hdrs):
                for key in [k for k in container if k.lower() == "authorization"]:
                    del container[key]
        return new


def _int_or_none(value: Any) -> int | None:
    """Only a positive, non-boolean int is a usable token count."""
    return value if is_int(value) and value > 0 else None


def _identity(value: Any) -> Any:
    """A field with no known coercer is passed through untouched."""
    return value


def _as_tuple(value: Any) -> tuple[Any, ...]:
    return tuple(value) if isinstance(value, (list, tuple)) else ()


def _as_text(value: Any) -> str:
    return "" if value is None else str(value)


def _as_bool(value: Any) -> bool:
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes"}
    return bool(value)


#: Keeps a hand-edited or older state file from carrying the wrong types back in.
#: A field with no entry here is passed through as-is (see _identity), so adding
#: one to Metadata needs no edit -- but it also gets no type guard until added.
_FIELD_COERCERS: dict[str, Any] = {
    "context_window": _int_or_none,
    "vision": _as_bool,
    "thinking": _as_bool,
    "tools": _as_bool,
    "completion": _as_bool,
    "family": _as_text,
    "parameter_size": _as_text,
    "quantization": _as_text,
    "thinking_values": _as_tuple,
    "capabilities": _as_tuple,
}


def _context_window(model_info: dict[str, Any], family: str) -> int | None:
    """Largest ``*.context_length`` value, preferring the model's own family key."""
    candidates = {
        key: value
        for key, value in model_info.items()
        if key.endswith("context_length") and is_int(value) and value > 0
    }
    if not candidates:
        return None
    own = candidates.get(f"{family}.context_length") if family else None
    return own if own else max(candidates.values())


def _as_list(value: Any) -> list[Any]:
    return list(value) if isinstance(value, (list, tuple)) else []


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def parse_show(model_id: str, payload: dict[str, Any]) -> Metadata:
    raw_capabilities = payload.get("capabilities")
    if raw_capabilities is None:
        # No capability list at all: assume it can chat, the list endpoint served it.
        capabilities: tuple[str, ...] = ()
    elif isinstance(raw_capabilities, (list, tuple)):
        capabilities = tuple(str(c) for c in raw_capabilities)
    else:
        raise ValueError(f"capabilities is {type(raw_capabilities).__name__}, not a list")
    details = _as_dict(payload.get("details"))
    thinking = _as_dict(payload.get("thinking"))
    return Metadata(
        id=model_id,
        context_window=_context_window(
            _as_dict(payload.get("model_info")), str(details.get("family") or "")
        ),
        vision="vision" in capabilities,
        thinking="thinking" in capabilities,
        tools="tools" in capabilities,
        completion="completion" in capabilities or not capabilities,
        family=str(details.get("family") or ""),
        parameter_size=str(details.get("parameter_size") or ""),
        quantization=str(details.get("quantization_level") or ""),
        thinking_values=tuple(_as_list(thinking.get("values"))),
        capabilities=capabilities,
    )


class Client:
    """Small, dependency-free Ollama API client."""

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        retries: int = DEFAULT_RETRIES,
        sleep=time.sleep,
    ) -> None:
        if not api_key:
            raise ApiError("no API key configured")
        base = base_url.rstrip("/")
        if not base.startswith(("http://", "https://")):
            raise ApiError(f"base URL must start with http:// or https://: {base_url!r}")
        self._key = api_key
        self.base_url = base
        self.timeout = timeout
        self.retries = max(1, retries)
        self._sleep = sleep
        self._opener = urllib.request.build_opener(_SameOriginRedirects)

    # -- transport ---------------------------------------------------------

    def _request(self, path: str, payload: dict[str, Any] | None = None) -> Any:
        url = f"{self.base_url}{path}"
        body = None
        headers = {
            "Authorization": f"Bearer {self._key}",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        last: str = "unknown error"
        for attempt in range(self.retries):
            if attempt:
                self._sleep(RETRY_BACKOFF * 2 ** (attempt - 1) + random.random() * 0.25)
            request = urllib.request.Request(url, data=body, headers=headers)
            try:
                with self._opener.open(request, timeout=self.timeout) as response:
                    raw = response.read()
            except urllib.error.HTTPError as exc:
                detail = _read_error_body(exc)
                if exc.code in (401, 403):
                    raise AuthError(
                        f"{url} rejected the API key (HTTP {exc.code}){detail}"
                    ) from None
                if exc.code in RETRY_STATUS:
                    last = f"HTTP {exc.code}{detail}"
                    continue
                raise ApiError(f"{url} failed: HTTP {exc.code}{detail}") from None
            except (
                urllib.error.URLError,
                http.client.HTTPException,
                TimeoutError,
                OSError,
            ) as exc:
                last = f"{type(exc).__name__}: {exc}"
                continue
            try:
                return json.loads(raw)
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                raise ApiError(f"{url} returned an unusable body: {exc}") from None
        raise ApiError(f"{url} failed after {self.retries} attempts ({last})")

    # -- endpoints ---------------------------------------------------------

    def list_models(self) -> list[RemoteModel]:
        payload = self._request("/v1/models")
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
            raise ApiError("GET /v1/models did not return an OpenAI-style {data: [...]} list")
        models: list[RemoteModel] = []
        seen: set[str] = set()
        for item in payload["data"]:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                raise ApiError(f"GET /v1/models returned a malformed entry: {item!r}")
            if item["id"] in seen:
                continue
            seen.add(item["id"])
            models.append(RemoteModel(id=item["id"]))
        return models

    def show(self, model_id: str) -> Metadata:
        payload = self._request("/api/show", {"model": model_id})
        if not isinstance(payload, dict):
            raise ApiError(f"POST /api/show for {model_id} did not return an object")
        return parse_show(model_id, payload)

    def fetch_metadata(
        self, model_ids: list[str], *, workers: int = DEFAULT_WORKERS
    ) -> tuple[dict[str, Metadata], dict[str, str]]:
        """Fetch ``/api/show`` for many ids; per-model failures are returned, not raised."""
        found: dict[str, Metadata] = {}
        errors: dict[str, str] = {}

        def one(model_id: str) -> tuple[str, Metadata | None, str | None]:
            try:
                return model_id, self.show(model_id), None
            except AuthError:
                raise
            except ApiError as exc:
                return model_id, None, str(exc)
            except ValueError as exc:
                # parse_show raises ValueError for schema drift: one model, not
                # the whole run. Anything else is our bug and must be visible.
                return model_id, None, f"malformed /api/show response: {exc}"

        if not model_ids:
            return found, errors
        with ThreadPoolExecutor(max_workers=max(1, min(workers, len(model_ids)))) as pool:
            for model_id, meta, error in pool.map(one, model_ids):
                if meta is not None:
                    found[model_id] = meta
                elif error is not None:
                    errors[model_id] = error
        return found, errors


def _read_error_body(exc: urllib.error.HTTPError) -> str:
    try:
        body = exc.read().decode("utf-8", "replace").strip()
    except (OSError, http.client.HTTPException, ValueError):
        return ""  # a truncated error body is not worth failing the run over
    if not body:
        return ""
    return f": {body[:300]}"
