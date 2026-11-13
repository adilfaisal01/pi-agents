"""Tiny shared type helpers."""

from __future__ import annotations

from typing import Any


def is_int(value: Any) -> bool:
    """True for real integers: in Python ``True`` is an int, and never a token count."""
    return isinstance(value, int) and not isinstance(value, bool)
