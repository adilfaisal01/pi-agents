"""Reading, validating and atomically rewriting ``~/.pi/agent/models.json``."""

from __future__ import annotations

import copy
import json
import os
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .atomic import write_text_atomic
from .errors import StoreError
from .util import is_int

DEFAULT_MODELS_JSON = Path("~/.pi/agent/models.json").expanduser()
BACKUP_KEEP = 5


def load(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise StoreError(f"{path} does not exist") from None
    except (OSError, UnicodeDecodeError) as exc:
        raise StoreError(f"cannot read {path}: {exc}") from None
    return parse(raw, path)


def parse(raw: str, path: Path) -> dict[str, Any]:
    """Decode models.json content that was already read from disk."""
    try:
        document = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise StoreError(f"{path} is not valid JSON: {exc}") from None
    if not isinstance(document, dict):
        raise StoreError(f"{path} must contain a JSON object")
    return document


def dumps(document: dict[str, Any]) -> str:
    return json.dumps(document, indent=2, ensure_ascii=False) + "\n"


def get_models(document: dict[str, Any], provider: str) -> list[dict[str, Any]]:
    providers = document.get("providers")
    if not isinstance(providers, dict):
        raise StoreError('models.json has no "providers" object')
    block = providers.get(provider)
    if not isinstance(block, dict):
        raise StoreError(
            f'models.json has no providers["{provider}"] section; '
            "add it by hand once so the sync knows where to write"
        )
    models = block.get("models")
    if not isinstance(models, list):
        raise StoreError(f'providers["{provider}"].models is not a list')
    for entry in models:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
            raise StoreError(
                f'providers["{provider}"].models has an entry without a string id: {entry!r}'
            )
    return models


def apply_models(
    document: dict[str, Any], provider: str, models: list[dict[str, Any]]
) -> dict[str, Any]:
    """Return a copy with only ``providers[provider].models`` replaced."""
    previous = _by_id(_models_or_empty(document, provider))
    updated = copy.deepcopy(document)
    updated["providers"][provider]["models"] = copy.deepcopy(models)
    # A field that already holds this exact value on disk is somebody else's
    # hand edit, not something this write introduced: it must not block the write.
    validate(updated, provider=provider, previous=previous)
    _assert_only_provider_models_changed(document, updated, provider)
    return updated


def _models_or_empty(document: dict[str, Any], provider: str) -> list[Any]:
    block = (document.get("providers") or {}).get(provider)
    models = block.get("models") if isinstance(block, dict) else None
    return models if isinstance(models, list) else []


def _inherited(before: Mapping[str, Any], entry: Mapping[str, Any], key: str) -> bool:
    """True when this exact value was already on disk, so this write did not introduce it."""
    return key in before and before[key] == entry.get(key)


def _by_id(models: list[Any]) -> dict[str, dict[str, Any]]:
    return {
        entry["id"]: entry
        for entry in models
        if isinstance(entry, dict) and isinstance(entry.get("id"), str)
    }


def validate(
    document: dict[str, Any],
    *,
    provider: str | None = None,
    previous: Mapping[str, Mapping[str, Any]] | None = None,
) -> None:
    """Check the document, or only one provider block when ``provider`` is given.

    A provider this tool does not own may hold entries Pi accepts and this tool
    does not model. ``previous`` is the block as it already sits on disk: a field
    whose value is unchanged from there is carried over, not introduced, so it is
    not checked. Only what this write would newly put in models.json has to
    satisfy the schema.
    """
    carried = previous or {}
    providers = document.get("providers")
    if not isinstance(providers, dict) or not providers:
        raise StoreError('refusing to write models.json without a non-empty "providers" object')
    if provider is not None:
        if provider not in providers:
            raise StoreError(f'models.json has no providers["{provider}"] section')
        providers = {provider: providers[provider]}
    for name, block in providers.items():
        if not isinstance(block, dict):
            raise StoreError(f'providers["{name}"] is not an object')
        models = block.get("models")
        if models is None:
            continue
        if not isinstance(models, list):
            raise StoreError(f'providers["{name}"].models is not a list')
        seen: set[str] = set()
        for entry in models:
            if not isinstance(entry, dict):
                raise StoreError(f'providers["{name}"].models contains a non-object entry')
            model_id = entry.get("id")
            if not isinstance(model_id, str) or not model_id:
                raise StoreError(f'providers["{name}"].models has an entry without a string id')
            if model_id in seen:
                raise StoreError(f'providers["{name}"].models lists {model_id!r} twice')
            seen.add(model_id)
            before = carried.get(model_id) or {}

            for key in ("contextWindow", "maxTokens"):
                if key in entry and not is_int(entry[key]) and not _inherited(before, entry, key):
                    raise StoreError(f"{model_id!r}.{key} must be an integer")
            if "input" in entry and not _inherited(before, entry, "input"):
                value = entry["input"]
                if not isinstance(value, list) or any(
                    item not in ("text", "image") for item in value
                ):
                    raise StoreError(f'{model_id!r}.input must be a list of "text"/"image"')
            if (
                "reasoning" in entry
                and not _inherited(before, entry, "reasoning")
                and not isinstance(entry["reasoning"], bool)
            ):
                raise StoreError(f"{model_id!r}.reasoning must be a boolean")


def _assert_only_provider_models_changed(
    before: dict[str, Any], after: dict[str, Any], provider: str
) -> None:
    trimmed_before = copy.deepcopy(before)
    trimmed_after = copy.deepcopy(after)
    try:
        trimmed_before["providers"][provider].pop("models")
        trimmed_after["providers"][provider].pop("models")
    except (KeyError, TypeError):
        raise StoreError(f'providers["{provider}"] disappeared during the update') from None
    if trimmed_before != trimmed_after:
        raise StoreError("refusing to write: the update would change more than the model list")


def write(
    path: Path,
    text: str,
    *,
    keep_backups: int = BACKUP_KEEP,
    expected: str | None = None,
) -> tuple[bool, Path | None]:
    """Write atomically, only when the content differs. Returns (wrote, backup_path).

    ``expected`` is the content the caller planned against: if the file changed
    since, the write is refused rather than silently reverting that edit. The
    check and the replace are not one atomic operation (no OS compare-and-swap
    for files), so an edit landing in the few milliseconds between them is still
    lost; see BACKLOG.md.
    """
    try:
        current = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        current = None
    if expected is not None and current != expected:
        raise StoreError(f"{path} changed while the sync was running; re-run it")
    if current == text:
        return False, None
    made_backup = backup(path, keep=keep_backups) if current is not None else None
    write_text_atomic(path, text, copy_mode_from=path)
    return True, made_backup


def backup(path: Path, *, keep: int = BACKUP_KEEP) -> Path | None:
    if not path.exists():
        return None
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S_%f")
    target = path.with_name(f"{path.name}.bak.sync.{stamp}")
    suffix = 0
    while target.exists():
        suffix += 1
        target = path.with_name(f"{path.name}.bak.sync.{stamp}-{suffix}")
    # A backup of a 0600 models.json must never be readable by anyone else, not
    # even for the instant between creation and a later chmod.
    mode = path.stat().st_mode & 0o777
    handle = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.fchmod(handle, mode)
        with os.fdopen(handle, "wb") as stream:
            stream.write(path.read_bytes())
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    _prune_backups(path, keep)
    return target


def _prune_backups(path: Path, keep: int) -> None:
    if keep <= 0:
        return
    pattern = f"{path.name}.bak.sync.*"
    backups = sorted(path.parent.glob(pattern), key=lambda p: p.name)
    for stale in backups[: max(0, len(backups) - keep)]:
        stale.unlink(missing_ok=True)
