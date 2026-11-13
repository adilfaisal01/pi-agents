import json

import pytest

from ollama_cloud_sync import state as state_mod
from ollama_cloud_sync.api import Metadata


def test_roundtrip(tmp_path):
    state = state_mod.load(tmp_path)
    state.misses = {"gone": 2}
    state.cache_put(Metadata(id="kimi-k3", context_window=1048576, thinking=True), fetched=1000.0)
    state.last_sync = "2026-11-13T00:00:00+00:00"
    state.last_summary = {"served": 3}
    state_mod.save(state)

    reloaded = state_mod.load(tmp_path)
    assert reloaded.misses == {"gone": 2}
    assert reloaded.last_sync == "2026-11-13T00:00:00+00:00"
    assert reloaded.last_summary == {"served": 3}
    cached = reloaded.cache_get("kimi-k3")
    assert cached is not None
    assert cached[0].context_window == 1048576 and cached[1] == 1000.0


def test_unknown_state_version_is_ignored(tmp_path):
    (tmp_path / state_mod.STATE_FILE).write_text(
        json.dumps({"version": 99, "misses": {"gone": 2}, "metadata": {}})
    )
    state = state_mod.load(tmp_path)
    assert state.misses == {}, "a future schema must not be read as v1"


def test_corrupt_state_is_ignored(tmp_path):
    (tmp_path / state_mod.STATE_FILE).write_text("{not json")
    state = state_mod.load(tmp_path)
    assert state.misses == {} and state.metadata == {}


@pytest.mark.parametrize("fetched", ["2026-01-01", None, [1], {"a": 1}])
def test_wrong_typed_fetched_is_not_fatal(tmp_path, fetched):
    payload = {
        "version": 1,
        "misses": {"x": True},
        "metadata": {"kimi-k3": {"meta": {"context_window": 1048576}, "fetched": fetched}},
    }
    (tmp_path / state_mod.STATE_FILE).write_text(json.dumps(payload))
    state = state_mod.load(tmp_path)
    assert state.misses == {}, "a bool is not a miss count"
    if fetched in (None,):
        assert state.cache_get("kimi-k3") is not None  # 0 is a usable timestamp
    elif isinstance(fetched, (int, float)):
        assert state.cache_get("kimi-k3") is not None
    else:
        assert state.cache_get("kimi-k3") is None


def test_cache_retain_drops_vanished_models(tmp_path):
    state = state_mod.load(tmp_path)
    state.cache_put(Metadata(id="a"), fetched=1.0)
    state.cache_put(Metadata(id="b"), fetched=1.0)
    state.cache_retain({"a"})
    assert list(state.metadata) == ["a"]
