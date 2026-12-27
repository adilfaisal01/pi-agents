"""Human-readable display names for model ids.

``deepseek-v4.1-flash`` -> ``DeepSeek V4.1 Flash``
``gpt-oss:120b``        -> ``GPT-OSS 120B``
``deepseek-v4-pro:0813`` -> ``DeepSeek V4 Pro (0813)``

Only used for ids that have no curated name yet, so the names already in
``models.json`` are never rewritten.
"""

from __future__ import annotations

import re

#: Tokens whose canonical spelling is not plain capitalisation.
TOKEN_CASE = {
    "deepseek": "DeepSeek",
    "glm": "GLM",
    "gpt": "GPT",
    "mimo": "MiMo",
    "minimax": "MiniMax",
}

#: Multi-token brand prefixes that keep their hyphen.
COMPOUNDS = {"gpt-oss": "GPT-OSS"}

_VERSION = re.compile(r"[vkm]\d+(?:\.\d+)?")
_SIZE = re.compile(r"\d+[bm]")
_ALPHA_DIGIT = re.compile(r"(?<=[A-Za-z])(?=\d)")


def _piece(piece: str) -> str:
    if not piece:
        return ""
    low = piece.lower()
    if low in TOKEN_CASE:
        return TOKEN_CASE[low]
    if _VERSION.fullmatch(piece) or _SIZE.fullmatch(piece):
        return piece.upper()
    if piece.isdigit():
        return piece
    return piece[:1].upper() + piece[1:]


def _token(token: str) -> str:
    if not token:
        return ""
    low = token.lower()
    if low in TOKEN_CASE:
        return TOKEN_CASE[low]
    if _VERSION.fullmatch(token) or _SIZE.fullmatch(token):
        return token.upper()
    return " ".join(_piece(part) for part in _ALPHA_DIGIT.split(token))


def _words(base: str) -> list[str]:
    for prefix, rendered in COMPOUNDS.items():
        if base == prefix:
            return [rendered]
        if base.startswith(prefix + "-"):
            return [rendered, *(_token(t) for t in base[len(prefix) + 1 :].split("-"))]
    return [w for w in (_token(t) for t in base.split("-")) if w]


def display_name(model_id: str) -> str:
    """Render a model id as a display name."""
    base, _, tag = model_id.partition(":")
    name = " ".join(_words(base)) or model_id
    if tag:
        name += f" {tag.upper()}" if _SIZE.fullmatch(tag) else f" ({tag})"
    return name
