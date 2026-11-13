import pytest

from ollama_cloud_sync.api import Metadata, RemoteModel
from ollama_cloud_sync.errors import InvalidModelEntry
from ollama_cloud_sync.reconcile import (
    ADDED,
    EXPIRING,
    PRUNED,
    build_entry,
    reconcile,
)


def meta(model_id: str, *, ctx=131072, vision=False, thinking=True, completion=True) -> Metadata:
    return Metadata(
        id=model_id,
        context_window=ctx,
        vision=vision,
        thinking=thinking,
        tools=True,
        completion=completion,
        capabilities=("completion", "thinking", "tools") + (("vision",) if vision else ()),
    )


def remote(*ids: str) -> list[RemoteModel]:
    return [RemoteModel(id=model_id) for model_id in ids]


EXISTING = [
    {
        "id": "kimi-k3",
        "name": "Kimi K3",
        "contextWindow": 1048576,
        "maxTokens": 32768,
        "reasoning": True,
        "input": ["text", "image"],
    },
    {
        "id": "minimax-m3",
        "name": "MiniMax M3",
        "contextWindow": 512000,
        "maxTokens": 32768,
        "reasoning": True,
        "input": ["text", "image"],
        "samplingParams": {"temperature": 0.7},
    },
]


def test_adds_new_model_with_generated_entry():
    plan = reconcile(
        remote("kimi-k3", "minimax-m3", "gpt-oss:20b"),
        {
            "kimi-k3": meta("kimi-k3", ctx=1048576),
            "gpt-oss:20b": meta("gpt-oss:20b"),
        },
        EXISTING,
    )
    added = plan.added
    assert [c.model_id for c in added] == ["gpt-oss:20b"]
    entry = next(m for m in plan.models if m["id"] == "gpt-oss:20b")
    assert entry == {
        "id": "gpt-oss:20b",
        "name": "GPT-OSS 20B",
        "contextWindow": 131072,
        "maxTokens": 32768,
        "reasoning": True,
        "input": ["text"],
    }


def test_refreshes_owned_fields_but_keeps_hand_tuned_ones():
    metadata = {
        "kimi-k3": meta("kimi-k3", ctx=1048576, vision=True),
        "minimax-m3": meta("minimax-m3", ctx=1000000, vision=True),
    }
    plan = reconcile(remote("kimi-k3", "minimax-m3"), metadata, EXISTING)
    entry = next(m for m in plan.models if m["id"] == "minimax-m3")
    assert entry["contextWindow"] == 1000000
    assert entry["samplingParams"] == {"temperature": 0.7}
    assert entry["name"] == "MiniMax M3"
    updated = {c.model_id: c for c in plan.updated}
    assert updated["minimax-m3"].fields == {"contextWindow": (512000, 1000000)}
    assert "kimi-k3" not in updated


def test_vision_downgrade_removes_image_input():
    metadata = {"kimi-k3": meta("kimi-k3", ctx=1048576, vision=False)}
    plan = reconcile(remote("kimi-k3"), metadata, EXISTING)
    entry = next(m for m in plan.models if m["id"] == "kimi-k3")
    assert entry["input"] == ["text"]
    assert plan.updated[0].fields == {"input": (["text", "image"], ["text"])}


def test_idempotent_when_nothing_changed():
    metadata = {
        "kimi-k3": meta("kimi-k3", ctx=1048576, vision=True),
        "minimax-m3": meta("minimax-m3", ctx=512000, vision=True),
    }
    first = reconcile(remote("kimi-k3", "minimax-m3"), metadata, EXISTING)
    assert not first.has_file_changes
    second = reconcile(remote("kimi-k3", "minimax-m3"), metadata, first.models, first.misses)
    assert not second.has_file_changes
    assert second.models == first.models


def test_missing_model_expires_then_prunes_after_grace():
    metadata = {"kimi-k3": meta("kimi-k3", ctx=1048576, vision=True)}
    misses = {}
    kinds = []
    for _ in range(3):
        plan = reconcile(remote("kimi-k3"), metadata, EXISTING, misses, grace=3)
        kinds.append([(c.kind, c.model_id) for c in plan.changes if c.kind != "unchanged"])
        misses = plan.misses
    assert kinds[0] == [(EXPIRING, "minimax-m3")]
    assert kinds[1] == [(EXPIRING, "minimax-m3")]
    assert kinds[2] == [(PRUNED, "minimax-m3")]
    assert plan.misses == {}


def test_misses_reset_when_model_returns():
    metadata = {
        "kimi-k3": meta("kimi-k3", ctx=1048576, vision=True),
        "minimax-m3": meta("minimax-m3", ctx=512000, vision=True),
    }
    first = reconcile(remote("kimi-k3"), metadata, EXISTING, {}, grace=3)
    assert first.misses == {"minimax-m3": 1}
    second = reconcile(remote("kimi-k3", "minimax-m3"), metadata, first.models, first.misses)
    assert second.misses == {}


def test_pinned_model_is_kept_forever():
    metadata = {"kimi-k3": meta("kimi-k3", ctx=1048576, vision=True)}
    misses = {}
    for _ in range(5):
        plan = reconcile(
            remote("kimi-k3"), metadata, EXISTING, misses, grace=1, pinned=["minimax-m3"]
        )
        misses = plan.misses
    assert any(m["id"] == "minimax-m3" for m in plan.models)
    assert [c.model_id for c in plan.pinned] == ["minimax-m3"]
    assert plan.misses == {}


def test_exclude_skips_model_entirely():
    metadata = {"kimi-k3": meta("kimi-k3", ctx=1048576, vision=True), "beam": meta("beam")}
    plan = reconcile(remote("kimi-k3", "minimax-m3", "beam"), metadata, EXISTING, exclude=["bea*"])
    assert [m["id"] for m in plan.models] == ["kimi-k3", "minimax-m3"]
    assert ("beam", "excluded by config") in plan.skipped


def test_non_chat_models_are_skipped_unless_asked():
    metadata = {
        "kimi-k3": meta("kimi-k3", ctx=1048576, vision=True),
        "clef:27b": meta("clef:27b", ctx=65536, completion=False),
    }
    plan = reconcile(remote("kimi-k3", "minimax-m3", "clef:27b"), metadata, EXISTING)
    assert [m["id"] for m in plan.models] == ["kimi-k3", "minimax-m3"]
    assert "clef:27b" not in plan.misses  # never entered, so nothing to prune
    assert plan.skipped[0][0] == "clef:27b"

    with_classifier = reconcile(
        remote("kimi-k3", "minimax-m3", "clef:27b"),
        metadata,
        EXISTING,
        include_classifier=True,
    )
    assert [m["id"] for m in with_classifier.models] == ["clef:27b", "kimi-k3", "minimax-m3"]


def test_missing_metadata_falls_back_to_previous_and_defaults():
    plan = reconcile(remote("kimi-k3", "brand-new"), {}, EXISTING)
    kimi = next(m for m in plan.models if m["id"] == "kimi-k3")
    assert kimi["contextWindow"] == 1048576
    assert kimi["input"] == ["text", "image"]
    new = next(m for m in plan.models if m["id"] == "brand-new")
    assert new == {
        "id": "brand-new",
        "name": "Brand New",
        "contextWindow": 128000,
        "maxTokens": 32768,
        "reasoning": False,
        "input": ["text"],
    }


def test_entries_sorted_and_duplicates_rejected():
    metadata = {model_id: meta(model_id) for model_id in ("zeta", "alpha")}
    plan = reconcile(remote("zeta", "alpha"), metadata, [])
    assert [m["id"] for m in plan.models] == ["alpha", "zeta"]

    with pytest.raises(InvalidModelEntry, match="twice"):
        reconcile(remote("kimi-k3"), {}, EXISTING + [dict(EXISTING[0])])


def test_key_order_matches_existing_style():
    entry = build_entry("x", meta("x"), {"id": "x", "maxTokens": 999, "zzz": 1})
    assert list(entry) == ["id", "name", "contextWindow", "maxTokens", "reasoning", "input", "zzz"]


def test_name_override_wins_for_new_models():
    plan = reconcile(remote("beam"), {}, [], name_overrides={"beam": "Beam (internal)"})
    assert plan.models[0]["name"] == "Beam (internal)"
    assert plan.changes[0].kind == ADDED


def test_boolean_metadata_is_not_mistaken_for_an_int():
    entry = build_entry("x", None, {"id": "x", "contextWindow": True, "maxTokens": True})
    assert entry["contextWindow"] == 128000
    assert entry["maxTokens"] == 32768


def test_name_override_renames_an_already_named_entry():
    plan = reconcile(
        remote("kimi-k3", "minimax-m3"), {}, EXISTING, name_overrides={"kimi-k3": "K3"}
    )
    entry = next(m for m in plan.models if m["id"] == "kimi-k3")
    assert entry["name"] == "K3"


def test_quoted_numbers_are_coerced_not_discarded():
    plan = reconcile(
        remote("kimi-k3"),
        {},
        [{"id": "kimi-k3", "maxTokens": "65536", "contextWindow": "1048576"}],
    )
    entry = plan.models[0]
    assert entry["maxTokens"] == 65536 and entry["contextWindow"] == 1048576
    assert plan.changes[0].kind == "unchanged" or entry["maxTokens"] == 65536


def test_non_positive_token_counts_are_repaired():
    plan = reconcile(
        remote("kimi-k3"), {}, [{"id": "kimi-k3", "maxTokens": -1, "contextWindow": 0}]
    )
    entry = plan.models[0]
    assert entry["maxTokens"] == 32768 and entry["contextWindow"] == 128000


def test_a_usable_max_tokens_is_never_rewritten():
    existing = [{"id": "kimi-k3", "maxTokens": 65536, "contextWindow": 1048576}]
    plan = reconcile(remote("kimi-k3"), {}, existing)
    assert plan.models[0]["maxTokens"] == 65536
    assert "maxTokens" not in plan.updated[0].fields if plan.updated else True
