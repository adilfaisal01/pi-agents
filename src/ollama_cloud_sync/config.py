"""Configuration: defaults, ``~/.config/ollama-cloud-sync/config.json``, and key lookup."""

from __future__ import annotations

import json
import math
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from .api import DEFAULT_BASE_URL, DEFAULT_RETRIES, DEFAULT_TIMEOUT, DEFAULT_WORKERS
from .errors import ConfigError
from .reconcile import DEFAULT_CONTEXT_WINDOW, DEFAULT_GRACE, DEFAULT_MAX_TOKENS
from .store import DEFAULT_MODELS_JSON


def config_dir() -> Path:
    """XDG-aware, resolved per call so the environment is read when it matters."""
    root = os.environ.get("XDG_CONFIG_HOME") or Path("~/.config").expanduser()
    return Path(root) / "ollama-cloud-sync"


def config_file() -> Path:
    return config_dir() / "config.json"


def env_file() -> Path:
    return config_dir() / "env"


def default_state_dir() -> Path:
    """Resolved per Config instance, not at import time."""
    root = os.environ.get("XDG_STATE_HOME") or Path("~/.local/state").expanduser()
    return Path(root) / "ollama-cloud-sync"


PROVIDER = "ollama-cloud"

KEY_ENV_VARS = ("OLLAMA_CLOUD_SYNC_API_KEY", "OLLAMA_API_OPENCODE_KEY")
_ENV_NAME = re.compile(r"[A-Z_][A-Z0-9_]*")


@dataclass
class Config:
    models_json: Path = DEFAULT_MODELS_JSON
    state_dir: Path = field(default_factory=default_state_dir)
    provider: str = PROVIDER
    base_url: str = DEFAULT_BASE_URL
    prune_grace: int = DEFAULT_GRACE
    metadata_ttl_hours: float = 168.0
    max_tokens: int = DEFAULT_MAX_TOKENS
    default_context_window: int = DEFAULT_CONTEXT_WINDOW
    workers: int = DEFAULT_WORKERS
    timeout: float = DEFAULT_TIMEOUT
    retries: int = DEFAULT_RETRIES
    pinned: tuple[str, ...] = ()
    exclude: tuple[str, ...] = ()
    include_classifier: bool = False
    name_overrides: dict[str, str] = field(default_factory=dict)
    api_key_file: Path = field(default_factory=env_file)


def load_config(path: Path | None = None) -> Config:
    """Read config.json; a missing *explicit* path is an error, a missing default is not."""
    config = Config()
    explicit = path is not None
    path = path or config_file()
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        if explicit:
            raise ConfigError(f"config file {path} does not exist") from None
        return config
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigError(f"cannot read {path}: {exc}") from None
    if not isinstance(raw, dict):
        raise ConfigError(f"{path} must contain a JSON object")
    return apply_overrides(config, raw)


#: Every key config.json may set.
KNOWN_KEYS = frozenset(
    {
        "models_json",
        "state_dir",
        "provider",
        "base_url",
        "prune_grace",
        "metadata_ttl_hours",
        "max_tokens",
        "default_context_window",
        "workers",
        "timeout",
        "retries",
        "pinned",
        "exclude",
        "include_classifier",
        "name_overrides",
        "api_key_file",
    }
)


def apply_overrides(config: Config, raw: Mapping[str, Any]) -> Config:
    """Merge a dict of settings over the defaults; a misspelt key is an error."""
    unknown = sorted(set(raw) - KNOWN_KEYS)
    if unknown:
        raise ConfigError(
            f"unknown config key(s): {', '.join(unknown)} (known: {', '.join(sorted(KNOWN_KEYS))})"
        )
    updates: dict[str, Any] = {}
    if "models_json" in raw:
        updates["models_json"] = Path(_string(raw, "models_json")).expanduser()
    if "state_dir" in raw:
        updates["state_dir"] = Path(_string(raw, "state_dir")).expanduser()
    if "provider" in raw:
        updates["provider"] = _string(raw, "provider")
    if "base_url" in raw:
        updates["base_url"] = _string(raw, "base_url")
    if "prune_grace" in raw:
        updates["prune_grace"] = int(_number(raw, "prune_grace", minimum=1))
    for key in ("metadata_ttl_hours", "timeout"):
        if key in raw:
            updates[key] = float(_number(raw, key, minimum=0.001))
    for key in ("max_tokens", "default_context_window", "workers", "retries"):
        if key in raw:
            updates[key] = _integer(raw, key, minimum=1)
    for key in ("pinned", "exclude"):
        if key in raw:
            updates[key] = tuple(_string_list(raw, key))
    if "include_classifier" in raw:
        value = raw["include_classifier"]
        if not isinstance(value, bool):
            raise ConfigError("include_classifier must be true or false")
        updates["include_classifier"] = value
    if "name_overrides" in raw:
        value = raw["name_overrides"]
        if not isinstance(value, dict):
            raise ConfigError("name_overrides must be an object of id -> name")
        updates["name_overrides"] = {str(k): str(v) for k, v in value.items()}
    if isinstance(raw.get("api_key_file"), str):
        updates["api_key_file"] = Path(raw["api_key_file"]).expanduser()
    return replace(config, **updates)


def _string(raw: Mapping[str, Any], key: str) -> str:
    value = raw[key]
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{key} must be a non-empty string")
    return value


def _string_list(raw: Mapping[str, Any], key: str) -> list[str]:
    value = raw[key]
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ConfigError(f"{key} must be a list of strings")
    return value


def _number(raw: Mapping[str, Any], key: str, *, minimum: float | None = None) -> float:
    value = raw[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{key} must be a number")
    if not math.isfinite(value):
        raise ConfigError(f"{key} must be a finite number")
    if minimum is not None and value < minimum:
        raise ConfigError(f"{key} must be at least {minimum}")
    return float(value)


def _integer(raw: Mapping[str, Any], key: str, *, minimum: int | None = None) -> int:
    return int(_number(raw, key, minimum=minimum))


def validate_config(config: Config) -> None:
    """Bounds that apply however the values arrived (file or flags)."""
    if not config.base_url.startswith(("http://", "https://")):
        raise ConfigError(f"base URL must start with http:// or https://: {config.base_url!r}")
    if config.prune_grace < 1:
        raise ConfigError("prune_grace must be at least 1")
    if config.metadata_ttl_hours < 0.001:
        raise ConfigError("metadata_ttl_hours must be at least 0.001")
    if config.timeout <= 0:
        raise ConfigError("timeout must be at least 0.001")
    if config.workers < 1 or config.retries < 1:
        raise ConfigError("workers and retries must be at least 1")
    if config.max_tokens < 1 or config.default_context_window < 1:
        raise ConfigError("max_tokens and default_context_window must be at least 1")


def resolve_api_key(config: Config, explicit: str | None = None) -> str:
    """Flag, then env, then the 0600 env file the systemd unit uses."""
    if explicit is not None:
        value = explicit.strip()
        if not value:
            raise ConfigError("--api-key is empty")
        return value
    for name in KEY_ENV_VARS:
        value = os.environ.get(name)
        if value and value.strip():
            return value.strip()
    try:
        text = config.api_key_file.read_text(encoding="utf-8")
    except FileNotFoundError:
        text = ""
    except OSError as exc:
        raise ConfigError(f"cannot read {config.api_key_file}: {exc}") from None
    lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    bare: list[str] = []
    for line in lines:
        if "=" not in line:
            bare.append(line)
            continue
        key, _, value = line.partition("=")
        name = key.removeprefix("export ").strip()
        if _ENV_NAME.fullmatch(name):
            if name in KEY_ENV_VARS:
                value = value.strip().strip("'\"")
                if value:
                    return value
            continue  # a recognised-but-empty or foreign variable: not a key
        bare.append(line)  # "sk-abc==" -- the "=" belongs to the key itself
    if len(bare) == 1:
        return bare[0].strip().strip("'\"")
    raise ConfigError(
        "no API key found. Set OLLAMA_CLOUD_SYNC_API_KEY (or OLLAMA_API_OPENCODE_KEY) in the "
        f"environment, pass --api-key, or write it to {config.api_key_file}."
    )
