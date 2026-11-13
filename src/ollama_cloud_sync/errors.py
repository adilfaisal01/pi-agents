"""Errors that end a run with a documented exit code."""

from __future__ import annotations


class SyncError(Exception):
    """Base for failures the CLI reports as ``error: ...`` with a non-zero exit."""


class StoreError(SyncError):
    """models.json is missing, unreadable, or shaped in a way we refuse to touch."""


class ConfigError(SyncError):
    """Configuration is unusable, or the API key cannot be found."""


class LockBusy(SyncError):
    """Another sync is already running against this state directory."""


class InvalidModelEntry(SyncError):
    """A models.json entry has no usable id, or the same id twice."""
