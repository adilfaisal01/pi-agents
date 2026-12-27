"""Pure reconciliation: served models + cached metadata + current file -> new model list.

Nothing here touches the network or the filesystem, which is where the tests bite.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from fnmatch import fnmatchcase
from typing import Any

from .api import Metadata, RemoteModel
from .errors import InvalidModelEntry
from .names import display_name
from .util import is_int

#: Fields regenerated from the API on every sync. Everything else in an entry is
#: preserved, so hand-tuned values (maxTokens, samplingParams, cost, ...) survive.
OWNED_FIELDS = ("contextWindow", "reasoning", "input")

#: Key order for generated entries -- matches the style already used in models.json.
KEY_ORDER = ("id", "name", "contextWindow", "maxTokens", "reasoning", "input")

DEFAULT_MAX_TOKENS = 32768
DEFAULT_GRACE = 3
DEFAULT_CONTEXT_WINDOW = 128000

ADDED = "added"
UPDATED = "updated"
EXPIRING = "expiring"
PRUNED = "pruned"
PINNED = "pinned"
REPAIRED = "repaired"
UNCHANGED = "unchanged"


@dataclass
class Change:
    kind: str
    model_id: str
    detail: str = ""
    fields: dict[str, tuple[Any, Any]] = field(default_factory=dict)


@dataclass
class Plan:
    models: list[dict[str, Any]]
    changes: list[Change]
    misses: dict[str, int]
    skipped: list[tuple[str, str]] = field(default_factory=list)

    def of_kind(self, kind: str) -> list[Change]:
        return [c for c in self.changes if c.kind == kind]

    @property
    def added(self) -> list[Change]:
        return self.of_kind(ADDED)

    @property
    def updated(self) -> list[Change]:
        return self.of_kind(UPDATED)

    @property
    def expiring(self) -> list[Change]:
        return self.of_kind(EXPIRING)

    @property
    def pruned(self) -> list[Change]:
        return self.of_kind(PRUNED)

    @property
    def pinned(self) -> list[Change]:
        return self.of_kind(PINNED)

    @property
    def unchanged(self) -> list[Change]:
        return self.of_kind(UNCHANGED)

    @property
    def has_file_changes(self) -> bool:
        """True when the models.json model list must be rewritten."""
        return any(c.kind in (ADDED, UPDATED, PRUNED, REPAIRED) for c in self.changes)


def build_entry(
    model_id: str,
    meta: Metadata | None,
    previous: Mapping[str, Any] | None,
    *,
    max_tokens: int = DEFAULT_MAX_TOKENS,
    default_context_window: int = DEFAULT_CONTEXT_WINDOW,
    name_overrides: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """One models.json entry: API-owned fields refreshed, everything else preserved."""
    entry: dict[str, Any] = dict(previous or {})
    entry["id"] = model_id
    override = (name_overrides or {}).get(model_id)
    if override:
        entry["name"] = override
    elif not entry.get("name"):
        entry["name"] = display_name(model_id)
    if meta is not None and meta.context_window:
        entry["contextWindow"] = meta.context_window
    else:
        entry["contextWindow"] = _positive_int(entry.get("contextWindow")) or default_context_window
    entry["maxTokens"] = _positive_int(entry.get("maxTokens")) or max_tokens
    if meta is not None and meta.capabilities:
        entry["reasoning"] = meta.thinking
        entry["input"] = ["text", "image"] if meta.vision else ["text"]
    else:
        # No usable capability data: keep what the entry already says.
        entry.setdefault("reasoning", False)
        entry.setdefault("input", ["text"])
    return _reorder(entry)


def _repair(entry: dict[str, Any]) -> dict[str, Any]:
    """Make an entry we keep as-is writable again: only the token counts are repaired."""
    if "contextWindow" in entry:
        entry["contextWindow"] = _positive_int(entry["contextWindow"]) or DEFAULT_CONTEXT_WINDOW
    if "maxTokens" in entry:
        entry["maxTokens"] = _positive_int(entry["maxTokens"]) or DEFAULT_MAX_TOKENS
    return entry


def _positive_int(value: Any) -> int | None:
    """A usable token count: a positive int, or a numeric string someone hand-edited."""
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    return value if is_int(value) and value > 0 else None


def _reorder(entry: Mapping[str, Any]) -> dict[str, Any]:
    ordered = {key: entry[key] for key in KEY_ORDER if key in entry}
    ordered.update({key: value for key, value in entry.items() if key not in ordered})
    return ordered


def is_excluded(model_id: str, patterns: Iterable[str]) -> bool:
    return any(fnmatchcase(model_id, pattern) for pattern in patterns)


def reconcile(
    remote: list[RemoteModel],
    metadata: Mapping[str, Metadata],
    existing: list[dict[str, Any]],
    misses: Mapping[str, int] | None = None,
    *,
    grace: int = DEFAULT_GRACE,
    pinned: Iterable[str] = (),
    exclude: Iterable[str] = (),
    include_classifier: bool = False,
    name_overrides: Mapping[str, str] | None = None,
    max_tokens: int = DEFAULT_MAX_TOKENS,
    default_context_window: int = DEFAULT_CONTEXT_WINDOW,
) -> Plan:
    """Compute the next model list plus a per-model change record."""
    pinned_set = set(pinned)
    exclude_list = list(exclude)
    previous_by_id = _index(existing)
    changes: list[Change] = []
    skipped: list[tuple[str, str]] = []

    kept: dict[str, dict[str, Any]] = {}
    served: set[str] = set()
    for model in sorted(remote, key=lambda m: m.id):
        model_id = model.id
        served.add(model_id)
        if is_excluded(model_id, exclude_list):
            skipped.append((model_id, "excluded by config"))
            continue
        meta = metadata.get(model_id)
        if meta is not None and not meta.completion and not include_classifier:
            skipped.append((model_id, "not a chat model (" + ", ".join(meta.capabilities) + ")"))
            continue
        previous = previous_by_id.get(model_id)
        entry = build_entry(
            model_id,
            meta,
            previous,
            max_tokens=max_tokens,
            default_context_window=default_context_window,
            name_overrides=name_overrides,
        )
        kept[model_id] = entry
        if previous is None:
            changes.append(Change(ADDED, model_id, _describe_entry(entry)))
        else:
            diff = _diff(previous, entry)
            if diff:
                changes.append(Change(UPDATED, model_id, "", diff))
            else:
                changes.append(Change(UNCHANGED, model_id))

    def preserve(model_id: str, kind: str, detail: str) -> None:
        """Keep an entry we are not regenerating, repairing unusable token counts."""
        previous = previous_by_id[model_id]
        entry = _repair(dict(previous))
        kept[model_id] = entry
        diff = _diff(previous, entry)
        if diff:
            note = f"{detail}; repaired" if detail else "repaired"
            changes.append(Change(REPAIRED, model_id, note, diff))
        else:
            changes.append(Change(kind, model_id, detail))

    next_misses: dict[str, int] = {}
    for entry in existing:
        entry_id = entry_id_of(entry)
        if entry_id in kept:
            continue
        if entry_id in pinned_set:
            preserve(entry_id, PINNED, "pinned")
            continue
        if entry_id in served or is_excluded(entry_id, exclude_list):
            # Deliberately not listed (excluded, or a classifier): skipping a
            # model means "leave it alone", never "delete it" -- including after
            # it stops being served, so an exclude list can pin an entry.
            preserve(entry_id, UNCHANGED, "")
            continue
        count = int((misses or {}).get(entry_id, 0)) + 1
        if count >= max(1, grace):
            changes.append(Change(PRUNED, entry_id, f"not served (missed {count} syncs)"))
            continue
        next_misses[entry_id] = count
        preserve(entry_id, EXPIRING, f"not served, {count}/{max(1, grace)}")

    models = [kept[key] for key in sorted(kept)]
    changes.sort(key=lambda c: (c.model_id, c.kind))
    return Plan(models=models, changes=changes, misses=next_misses, skipped=skipped)


def entry_id_of(entry: Mapping[str, Any]) -> str:
    model_id = entry.get("id")
    if not isinstance(model_id, str) or not model_id:
        raise InvalidModelEntry(f"models.json contains an entry without a string id: {entry!r}")
    return model_id


def _index(existing: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    index: dict[str, dict[str, Any]] = {}
    for entry in existing:
        model_id = entry_id_of(entry)
        if model_id in index:
            raise InvalidModelEntry(f"models.json lists {model_id!r} twice")
        index[model_id] = dict(entry)
    return index


def _diff(previous: Mapping[str, Any], entry: Mapping[str, Any]) -> dict[str, tuple[Any, Any]]:
    """Every key, both directions: a repaired maxTokens must count as an update."""
    diff: dict[str, tuple[Any, Any]] = {}
    for key in dict.fromkeys((*OWNED_FIELDS, "name", *entry, *previous)):
        old, new = previous.get(key), entry.get(key)
        if old != new:
            diff[key] = (old, new)
    return diff


def _describe_entry(entry: Mapping[str, Any]) -> str:
    bits = [str(entry.get("name") or "")]
    if entry.get("contextWindow"):
        bits.append(f"ctx {entry['contextWindow']}")
    if entry.get("input") and "image" in entry["input"]:
        bits.append("vision")
    if entry.get("reasoning"):
        bits.append("thinking")
    return ", ".join(b for b in bits if b)
