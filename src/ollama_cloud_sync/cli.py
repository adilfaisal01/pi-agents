"""Command line entry point."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import __version__, store
from . import config as config_mod
from . import state as state_mod
from .api import ApiError, Client, Metadata
from .errors import ConfigError, StoreError, SyncError
from .reconcile import (
    ADDED,
    EXPIRING,
    PINNED,
    PRUNED,
    REPAIRED,
    UNCHANGED,
    UPDATED,
    Plan,
    is_excluded,
    reconcile,
)

EXIT_OK = 0
EXIT_DRIFT = 1
EXIT_ERROR = 2
EXIT_API = 3

KIND_GLYPH = {
    ADDED: "+",
    UPDATED: "~",
    EXPIRING: "!",
    PRUNED: "-",
    PINNED: "#",
    REPAIRED: "~",
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ollama-cloud-sync",
        description=(
            "Keep Pi's ollama-cloud provider block in models.json in sync with the "
            "models Ollama Cloud actually serves."
        ),
        epilog=(
            "exit codes: 0 ok, 1 drift (check only), 2 bad config or unreadable models.json, "
            "3 API failure"
        ),
    )
    parser.add_argument(
        "command",
        nargs="?",
        default="sync",
        choices=("sync", "check", "status"),
        help="sync (default) rewrites models.json; check reports drift without writing; "
        "status prints the last recorded run",
    )
    parser.add_argument("--config", type=Path, default=None, help="config.json to read")
    parser.add_argument("--models-json", type=Path, default=None, help="models.json to update")
    parser.add_argument("--state-dir", type=Path, default=None, help="where to keep sync state")
    parser.add_argument("--provider", default=None, help="provider key to own (ollama-cloud)")
    parser.add_argument("--base-url", default=None, help="Ollama base URL")
    parser.add_argument("--api-key", default=None, help="API key (otherwise env or env file)")
    parser.add_argument("--grace", type=int, default=None, help="syncs a vanished model is kept")
    parser.add_argument(
        "--metadata-ttl-hours",
        type=float,
        default=None,
        help="how long cached /api/show metadata stays fresh",
    )
    parser.add_argument(
        "--refresh-metadata", action="store_true", help="re-fetch /api/show for every model"
    )
    parser.add_argument(
        "--include-classifier", action="store_true", help="also list models without 'completion'"
    )
    parser.add_argument(
        "--exclude", action="append", default=None, metavar="GLOB", help="skip matching model ids"
    )
    parser.add_argument(
        "--pin", action="append", default=None, metavar="ID", help="never prune this model id"
    )
    parser.add_argument("--dry-run", action="store_true", help="show the diff, write nothing")
    parser.add_argument("--json", action="store_true", help="machine-readable summary")
    parser.add_argument("--quiet", action="store_true", help="only print the summary line")
    parser.add_argument(
        "--verbose", action="store_true", help="also list models skipped by config or capability"
    )
    parser.add_argument("--version", action="version", version=f"ollama-cloud-sync {__version__}")
    return parser


@dataclass
class MetadataFetch:
    """What the metadata pass produced, named rather than positional."""

    resolved: dict[str, Metadata]
    errors: dict[str, str]
    stale: list[str]


@dataclass
class SyncResult:
    """Everything one run computed, so writing and reporting share one source of truth."""

    plan: Plan
    state: state_mod.State
    text: str
    current: str
    served: int
    served_ids: set[str]
    errors: dict[str, str]
    stale: list[str]
    wrote: Path | None = None
    backup: Path | None = None

    @property
    def needs_write(self) -> bool:
        return self.text != self.current


def _fail(message: object) -> None:
    print(f"error: {message}", file=sys.stderr)


def _config_from_args(args: argparse.Namespace) -> config_mod.Config:
    config = config_mod.load_config(args.config)
    overrides: dict[str, Any] = {}
    if args.models_json:
        overrides["models_json"] = args.models_json.expanduser()
    if args.state_dir:
        overrides["state_dir"] = args.state_dir.expanduser()
    if args.provider:
        overrides["provider"] = args.provider
    if args.base_url:
        overrides["base_url"] = args.base_url
    if args.grace is not None:
        overrides["prune_grace"] = args.grace
    if args.metadata_ttl_hours is not None:
        overrides["metadata_ttl_hours"] = args.metadata_ttl_hours
    if args.include_classifier:
        overrides["include_classifier"] = True
    if args.exclude:
        overrides["exclude"] = (*config.exclude, *args.exclude)
    if args.pin:
        overrides["pinned"] = (*config.pinned, *args.pin)
    config = replace(config, **overrides)
    config_mod.validate_config(config)
    return config


def _resolve_metadata(
    client: Client,
    model_ids: Sequence[str],
    state: state_mod.State,
    config: config_mod.Config,
    *,
    refresh: bool,
) -> MetadataFetch:
    """Cached metadata where fresh, ``/api/show`` for the rest, stale cache as fallback.

    A model whose metadata cannot be read is only fatal when nothing can stand in
    for it; that decision belongs to the caller, which knows which ids already
    have an entry and which are excluded.
    """
    now = time.time()
    ttl = max(0.0, config.metadata_ttl_hours) * 3600
    resolved: dict[str, Metadata] = {}
    to_fetch: list[str] = []
    for model_id in model_ids:
        cached = state.cache_get(model_id)
        if not refresh and cached and (now - cached[1]) <= ttl:
            resolved[model_id] = cached[0]
        else:
            to_fetch.append(model_id)
    fetched, errors = client.fetch_metadata(to_fetch, workers=config.workers)
    resolved.update(fetched)
    for model_id, meta in fetched.items():
        state.cache_put(meta, fetched=now)
    stale: list[str] = []
    for model_id in to_fetch:
        if model_id in resolved:
            continue
        cached = state.cache_get(model_id)
        if cached is not None:
            resolved[model_id] = cached[0]
            stale.append(model_id)
    return MetadataFetch(resolved=resolved, errors=errors, stale=stale)


def _canonical(models: Sequence[Mapping[str, Any]]) -> str:
    return json.dumps(list(models), sort_keys=True, ensure_ascii=False)


def _render_models(
    config: config_mod.Config, plan: Plan, expected: Sequence[Mapping[str, Any]]
) -> tuple[str, str]:
    """Serialise the plan over a fresh read of models.json.

    Re-reading keeps an edit made while /api/show was in flight: the sync only
    ever replaces ``providers[provider].models`` in the file as it is now, and
    ``store.write`` refuses if that file moves again before the write lands.
    """
    current = _on_disk(config.models_json)
    document = store.parse(current, config.models_json)
    if _canonical(store.get_models(document, config.provider)) != _canonical(expected):
        raise StoreError(f"{config.models_json} changed while the sync was running; re-run it")
    return store.dumps(store.apply_models(document, config.provider, plan.models)), current


def _on_disk(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return ""
    except OSError as exc:
        raise StoreError(f"cannot re-read {path}: {exc}") from None


def _plan(args: argparse.Namespace, config: config_mod.Config) -> SyncResult:
    """Fetch, reconcile, and render. No writes."""
    state = state_mod.load(config.state_dir)
    api_key = config_mod.resolve_api_key(config, args.api_key)
    client = Client(api_key, config.base_url, timeout=config.timeout, retries=config.retries)
    remote = client.list_models()
    document = store.load(config.models_json)
    existing = store.get_models(document, config.provider)
    fetch = _resolve_metadata(
        client, [model.id for model in remote], state, config, refresh=args.refresh_metadata
    )
    metadata_missing = [
        model.id
        for model in remote
        if model.id not in fetch.resolved and not is_excluded(model.id, config.exclude)
    ]
    unknown_new = [
        model_id
        for model_id in metadata_missing
        if model_id not in {entry["id"] for entry in existing}
    ]
    if unknown_new:
        raise ApiError(
            "no /api/show metadata for " + ", ".join(sorted(unknown_new)) + "; "
            "refusing to fabricate entries"
        )
    plan = reconcile(
        remote,
        fetch.resolved,
        existing,
        state.misses,
        grace=config.prune_grace,
        pinned=config.pinned,
        exclude=config.exclude,
        include_classifier=config.include_classifier,
        name_overrides=config.name_overrides,
        max_tokens=config.max_tokens,
        default_context_window=config.default_context_window,
    )
    text, current = _render_models(config, plan, existing)
    return SyncResult(
        plan=plan,
        state=state,
        text=text,
        current=current,
        served=len(remote),
        served_ids={model.id for model in remote},
        errors=fetch.errors,
        stale=fetch.stale,
    )


def _render_plan(
    result: SyncResult,
    *,
    config: config_mod.Config,
    quiet: bool,
    verbose: bool,
) -> str:
    plan = result.plan
    if quiet:
        return summary_line(result, config)
    lines = [f"ollama-cloud-sync v{__version__}: {result.served} served, {len(plan.models)} listed"]
    for change in plan.changes:
        if change.kind == UNCHANGED:
            continue
        glyph = KIND_GLYPH.get(change.kind, "?")
        detail = change.detail
        if change.kind in (UPDATED, REPAIRED):
            detail = ", ".join(
                f"{field} {_short(old)} -> {_short(new)}"
                for field, (old, new) in change.fields.items()
            )
        lines.append(f"  {glyph} {change.kind:<8} {change.model_id:<28} {detail}".rstrip())
    if plan.unchanged:
        lines.append(f"    {len(plan.unchanged)} unchanged")
    if verbose:
        for model_id, reason in plan.skipped:
            lines.append(f"  . skipped  {model_id:<28} {reason}")
    for model_id in result.stale:
        lines.append(f"  ! stale    {model_id:<28} /api/show failed, using cached metadata")
    for model_id, error in sorted(result.errors.items()):
        if model_id in result.stale:
            continue
        lines.append(f"  ! error    {model_id:<28} {error.splitlines()[0][:160]}")
    if result.wrote is not None:
        backup = f" (backup {result.backup.name})" if result.backup else ""
        lines.append(f"  wrote {result.wrote}{backup}")
    return "\n".join(lines)


def summary_line(result: SyncResult, config: config_mod.Config) -> str:
    plan = result.plan
    return (
        f"{config.provider}: {result.served} served, {len(plan.models)} listed "
        f"({len(plan.added)} added, {len(plan.updated)} updated, "
        f"{len(plan.expiring)} expiring, {len(plan.pruned)} pruned)"
    )


def _short(value: Any) -> str:
    if value is None:
        return "-"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(str(item) for item in value) + "]"
    return str(value)


def _summary(result: SyncResult, config: config_mod.Config) -> dict[str, Any]:
    plan = result.plan
    return {
        "provider": config.provider,
        "served": result.served,
        "considered": len(plan.models),
        "wrote": str(result.wrote) if result.wrote else None,
        "backup": str(result.backup) if result.backup else None,
        "added": [c.model_id for c in plan.added],
        "updated": {c.model_id: {k: list(v) for k, v in c.fields.items()} for c in plan.updated},
        "expiring": {c.model_id: c.detail for c in plan.expiring},
        "pruned": [c.model_id for c in plan.pruned],
        "pinned": [c.model_id for c in plan.pinned],
        "unchanged": len(plan.unchanged),
        "skipped": [{"id": m, "reason": r} for m, r in plan.skipped],
        "metadata_errors": dict(result.errors),
        "stale_metadata": list(result.stale),
        "drift": result.needs_write,
    }


def _write(config: config_mod.Config, result: SyncResult) -> None:
    changed, result.backup = store.write(config.models_json, result.text, expected=result.current)
    if changed:
        result.wrote = config.models_json


def _persist(result: SyncResult, summary: Mapping[str, Any]) -> None:
    """Save the miss counters. A state we cannot write is a failed run, not a warning:
    silence would let the timer stay green while grace no longer advances."""
    state = result.state
    state.misses = dict(result.plan.misses)
    state.cache_retain(result.served_ids | {model["id"] for model in result.plan.models})
    state.last_sync = _utc_now()
    state.last_summary = dict(summary)
    try:
        state_mod.save(state)
    except OSError as exc:
        raise SyncError(
            f"models.json was updated but the sync state could not be saved to "
            f"{state.path} ({exc}); the next run will re-plan without it"
        ) from None


def _report(args: argparse.Namespace, config: config_mod.Config, result: SyncResult) -> None:
    if args.json:
        print(json.dumps(_summary(result, config), indent=2))
        return
    print(_render_plan(result, config=config, quiet=args.quiet, verbose=args.verbose))
    if args.command == "check":
        print(_drift_line(result))
    elif args.dry_run:
        print(
            "dry run: models.json would be rewritten"
            if result.needs_write
            else "dry run: nothing to write"
        )
    elif result.wrote is None:
        print("  models.json unchanged")


def run(args: argparse.Namespace) -> int:
    try:
        config = _config_from_args(args)
    except ConfigError as exc:
        _fail(exc)
        return EXIT_ERROR

    if args.command == "status":
        return _status(config, as_json=args.json)

    dry_run = args.command == "check" or args.dry_run
    if dry_run:
        return _sync(args, config, dry_run=True)
    try:
        with state_mod.lock(config.state_dir):
            return _sync(args, config, dry_run=False)
    except SyncError as exc:
        _fail(exc)
        return EXIT_ERROR


def _sync(args: argparse.Namespace, config: config_mod.Config, *, dry_run: bool) -> int:
    try:
        result = _plan(args, config)
    except ApiError as exc:
        _fail(exc)
        return EXIT_API
    except SyncError as exc:
        _fail(exc)
        return EXIT_ERROR

    if not dry_run:
        try:
            _write(config, result)
        except OSError as exc:
            _fail(f"could not write {config.models_json}: {exc}")
            return EXIT_ERROR
        except SyncError as exc:
            _fail(exc)
            return EXIT_ERROR

    summary = _summary(result, config)
    if not dry_run:
        try:
            _persist(result, summary)
        except SyncError as exc:
            _fail(exc)
            return EXIT_ERROR
    try:
        _report(args, config, result)
    except BrokenPipeError:
        # stdout closed early (| head): keep the verdict the run computed.
        _silence_stdout()

    if args.command == "check" and result.needs_write:
        return EXIT_DRIFT
    return EXIT_OK


def _drift_line(result: SyncResult) -> str:
    if not result.needs_write:
        return "in sync"
    plan = result.plan
    if plan.has_file_changes:
        counts = f"{len(plan.added)} added, {len(plan.updated)} updated, {len(plan.pruned)} pruned"
        return f"drift: the next sync would rewrite models.json ({counts})"
    return "drift: models.json would be rewritten (ordering or formatting only)"


def _status(config: config_mod.Config, *, as_json: bool = False) -> int:
    state = state_mod.load(config.state_dir)
    payload = {
        "state_file": str(state.path),
        "models_json": str(config.models_json),
        "provider": config.provider,
        "last_sync": state.last_sync,
        "expiring": state.misses,
        "cached_metadata": len(state.metadata),
        "last_summary": state.last_summary,
    }
    if as_json:
        print(json.dumps(payload, indent=2))
        return EXIT_OK
    if not state.last_sync:
        print(f"no sync recorded yet (state would live at {state.path})")
        return EXIT_OK
    summary = state.last_summary or {}
    print(f"last sync   {state.last_sync}")
    print(f"models.json {config.models_json}")
    print(f"provider    {config.provider}")
    print(
        f"counts      {summary.get('served', '?')} served, "
        f"{len(summary.get('added') or [])} added, "
        f"{len(summary.get('updated') or {})} updated, "
        f"{len(summary.get('pruned') or [])} pruned"
    )
    for model_id, count in sorted(state.misses.items()):
        print(f"expiring    {model_id} ({count}/{config.prune_grace})")
    return EXIT_OK


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def entrypoint(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return run(args)
    except KeyboardInterrupt:  # pragma: no cover
        return 130
    except BrokenPipeError:
        _silence_stdout()
        return EXIT_OK


def _silence_stdout() -> None:
    """Point stdout at /dev/null so the interpreter's final flush cannot raise again."""
    try:
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
    except (OSError, ValueError, AttributeError):
        pass
