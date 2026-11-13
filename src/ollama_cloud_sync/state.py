"""Sync state: the miss counter that drives pruning, plus the metadata cache."""

from __future__ import annotations

import fcntl
import json
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .api import Metadata
from .atomic import write_text_atomic
from .errors import LockBusy, SyncError
from .util import is_int

STATE_FILE = "state.json"
LOCK_FILE = ".lock"
STATE_VERSION = 1


@dataclass
class State:
    path: Path
    misses: dict[str, int] = field(default_factory=dict)
    metadata: dict[str, dict[str, Any]] = field(default_factory=dict)
    last_sync: str | None = None
    last_summary: dict[str, Any] | None = None

    def cache_get(self, model_id: str) -> tuple[Metadata, float] | None:
        record = self.metadata.get(model_id)
        if not isinstance(record, dict) or not isinstance(record.get("meta"), dict):
            return None
        try:
            fetched = float(record.get("fetched") or 0)
        except (TypeError, ValueError):
            return None
        return Metadata.from_dict(model_id, record["meta"]), fetched

    def cache_put(self, meta: Metadata, *, fetched: float | None = None) -> None:
        self.metadata[meta.id] = {
            "meta": meta.to_dict(),
            "fetched": fetched if fetched is not None else _now(),
        }

    def cache_retain(self, model_ids: set[str]) -> None:
        self.metadata = {k: v for k, v in self.metadata.items() if k in model_ids}


def _now() -> float:
    return datetime.now(timezone.utc).timestamp()


def state_file(state_dir: Path) -> Path:
    return state_dir / STATE_FILE


def load(state_dir: Path) -> State:
    path = state_file(state_dir)
    state = State(path=path)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return state
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        # A corrupt state file must not wedge the sync: start over, keep serving.
        return state
    if not isinstance(raw, dict) or raw.get("version") != STATE_VERSION:
        # Unknown schema: ignore it rather than interpret v2 fields as v1.
        return state
    misses = raw.get("misses")
    if isinstance(misses, dict):
        state.misses = {str(k): int(v) for k, v in misses.items() if is_int(v) and v >= 0}
    metadata = raw.get("metadata")
    if isinstance(metadata, dict):
        state.metadata = {str(k): v for k, v in metadata.items() if isinstance(v, dict)}
    if isinstance(raw.get("last_sync"), str):
        state.last_sync = raw["last_sync"]
    if isinstance(raw.get("last_summary"), dict):
        state.last_summary = raw["last_summary"]
    return state


def save(state: State) -> None:
    payload = {
        "version": STATE_VERSION,
        "last_sync": state.last_sync,
        "last_summary": state.last_summary,
        "misses": dict(sorted(state.misses.items())),
        "metadata": {k: state.metadata[k] for k in sorted(state.metadata)},
    }
    write_text_atomic(state.path, json.dumps(payload, indent=2) + "\n")


@contextmanager
def lock(state_dir: Path) -> Iterator[None]:
    """Exclusive lock for the state directory, so a manual run and the timer never interleave."""
    path = state_dir / LOCK_FILE
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
        handle = path.open("w", encoding="utf-8")
    except OSError as exc:
        raise SyncError(f"could not use state directory {state_dir}: {exc}") from None
    with handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise LockBusy(
                f"another ollama-cloud-sync is running ({path}); wait for it or remove a stale lock"
            ) from None
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)
