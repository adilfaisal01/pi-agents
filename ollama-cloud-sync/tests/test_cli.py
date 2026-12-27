"""End-to-end runs of the CLI against the stub Ollama API."""

from __future__ import annotations

import json
import os

import pytest

from ollama_cloud_sync import cli


def read(path):
    return json.loads(path.read_text())


def models_of(path, provider="ollama-cloud"):
    return read(path)["providers"][provider]["models"]


def ids(path, provider="ollama-cloud"):
    return [entry["id"] for entry in models_of(path, provider)]


def test_sync_writes_only_the_missing_models(run_sync, models_json, stub):
    code = run_sync("sync")
    assert code == cli.EXIT_OK
    document = read(models_json)
    assert ids(models_json) == ["gpt-oss:120b", "gpt-oss:20b", "kimi-k3", "minimax-m3"]
    # untouched neighbours
    assert document["providers"]["ollama"]["models"] == [
        {"id": "qwen3.5:4b", "name": "Qwen3.5 4B (local)"}
    ]
    assert document["providers"]["ollama-cloud"]["apiKey"] == "${OLLAMA_API_OPENCODE_KEY}"
    entry = next(e for e in models_of(models_json) if e["id"] == "gpt-oss:120b")
    assert entry == {
        "id": "gpt-oss:120b",
        "name": "GPT-OSS 120B",
        "contextWindow": 131072,
        "maxTokens": 32768,
        "reasoning": True,
        "input": ["text"],
    }


def test_second_run_is_a_no_op(run_sync, models_json):
    assert run_sync("sync") == cli.EXIT_OK
    before = models_json.read_bytes()
    stamp = models_json.stat().st_mtime_ns
    assert run_sync("sync") == cli.EXIT_OK
    assert models_json.read_bytes() == before
    assert models_json.stat().st_mtime_ns == stamp


def test_dry_run_writes_nothing(run_sync, models_json):
    before = models_json.read_bytes()
    assert run_sync("sync", "--dry-run") == cli.EXIT_OK
    assert models_json.read_bytes() == before


def test_check_reports_drift_then_clean(run_sync, models_json, stub):
    assert run_sync("check") == cli.EXIT_DRIFT
    assert run_sync("sync") == cli.EXIT_OK
    assert run_sync("check") == cli.EXIT_OK
    stub.add(
        "mistral-large-4",
        {
            "capabilities": ["completion", "thinking", "tools", "vision"],
            "details": {"family": "mistral4"},
            "model_info": {"mistral4.context_length": 1048576},
        },
    )
    assert run_sync("check") == cli.EXIT_DRIFT
    assert "mistral-large-4" not in ids(models_json)


def test_removed_model_expires_then_prunes(run_sync, models_json, stub):
    assert run_sync("sync") == cli.EXIT_OK
    stub.remove("gpt-oss:20b")
    for expected in (1, 2):
        assert run_sync("sync") == cli.EXIT_OK
        assert "gpt-oss:20b" in ids(models_json)
        state = json.loads((models_json.parent / "state" / "state.json").read_text())
        assert state["misses"]["gpt-oss:20b"] == expected
    assert run_sync("sync") == cli.EXIT_OK
    assert "gpt-oss:20b" not in ids(models_json)


def test_pinned_model_survives(run_sync, models_json, stub):
    assert run_sync("sync") == cli.EXIT_OK
    stub.remove("gpt-oss:20b")
    for _ in range(4):
        assert run_sync("sync", "--pin", "gpt-oss:20b") == cli.EXIT_OK
    assert "gpt-oss:20b" in ids(models_json)


def test_metadata_is_cached_until_ttl_expires(run_sync, models_json, stub):
    assert run_sync("sync") == cli.EXIT_OK
    calls_after_first = len(stub.show_calls())
    stub.payloads["minimax-m3"]["model_info"]["minimax-m3.context_length"] = 2000000
    assert run_sync("sync") == cli.EXIT_OK
    assert len(stub.show_calls()) == calls_after_first  # served from cache
    assert run_sync("sync", "--refresh-metadata") == cli.EXIT_OK
    assert len(stub.show_calls()) > calls_after_first
    entry = next(e for e in models_of(models_json) if e["id"] == "minimax-m3")
    assert entry["contextWindow"] == 2000000


def test_show_failure_falls_back_to_cached_metadata(run_sync, models_json, stub, capsys):
    assert run_sync("sync") == cli.EXIT_OK
    stub.fail_show.add("kimi-k3")
    assert run_sync("sync", "--refresh-metadata", "--verbose") == cli.EXIT_OK
    entry = next(e for e in models_of(models_json) if e["id"] == "kimi-k3")
    assert entry["contextWindow"] == 1048576
    assert "kimi-k3" in capsys.readouterr().out


def test_classifier_is_skipped_by_default(run_sync, models_json, stub):
    stub.add("clef:27b", stub.payloads["clef:27b"])
    assert run_sync("sync") == cli.EXIT_OK
    assert "clef:27b" not in ids(models_json)
    assert run_sync("sync", "--include-classifier") == cli.EXIT_OK
    assert "clef:27b" in ids(models_json)


def test_bad_api_key_exits_3(run_sync, models_json, monkeypatch, capsys):
    monkeypatch.setenv("OLLAMA_CLOUD_SYNC_API_KEY", "wrong-key")
    assert run_sync("sync") == cli.EXIT_API
    assert "rejected the API key" in capsys.readouterr().err


def test_upstream_error_exits_3(run_sync, models_json, stub, capsys):
    stub.list_status = 503
    assert run_sync("sync") == cli.EXIT_API
    assert "503" in capsys.readouterr().err


def test_missing_provider_exits_2(run_sync, models_json, capsys):
    document = read(models_json)
    document["providers"].pop("ollama-cloud")
    models_json.write_text(json.dumps(document, indent=2) + "\n")
    assert run_sync("sync") == cli.EXIT_ERROR
    assert "add it by hand" in capsys.readouterr().err


def test_json_summary_is_machine_readable(run_sync, models_json, capsys):
    assert run_sync("sync", "--json") == cli.EXIT_OK
    summary = json.loads(capsys.readouterr().out)
    assert summary["served"] == 4
    assert summary["added"] == ["gpt-oss:120b", "gpt-oss:20b"]
    assert "kimi-k3" not in summary["updated"], "unchanged model must not be reported"
    assert summary["drift"] is True
    assert summary["wrote"] == str(models_json)


def test_status_reads_state_without_network(run_sync, models_json, stub, capsys):
    assert run_sync("sync") == cli.EXIT_OK
    stub.requests.clear()
    assert run_sync("status") == cli.EXIT_OK
    out = capsys.readouterr().out
    assert "last sync" in out
    assert stub.requests == []


def test_state_file_is_valid_and_prunes_metadata(run_sync, models_json, stub):
    assert run_sync("sync") == cli.EXIT_OK
    state = json.loads((models_json.parent / "state" / "state.json").read_text())
    assert state["version"] == 1
    assert set(state["metadata"]) == set(ids(models_json))
    assert state["last_summary"]["drift"] is True


def test_quiet_prints_only_the_summary(run_sync, models_json, capsys):
    assert run_sync("sync", "--quiet") == cli.EXIT_OK
    lines = [line for line in capsys.readouterr().out.splitlines() if line.strip()]
    assert len(lines) == 1, "quiet mode must print the summary line and nothing else"
    assert lines[0].startswith("ollama-cloud:")


# --- regression tests for the review-gate findings ------------------------


def _append_cloud_entry(path, entry):
    document = read(path)
    document["providers"]["ollama-cloud"]["models"].append(entry)
    path.write_text(json.dumps(document, indent=2) + "\n")


def test_served_but_skipped_entry_is_kept_not_deleted(run_sync, models_json, stub):
    # A hand-added classifier entry that /api/show reports as non-chat.
    _append_cloud_entry(
        models_json,
        {"id": "clef:27b", "name": "Clef 27B", "contextWindow": 65536, "maxTokens": 32768},
    )
    stub.add("clef:27b", stub.payloads["clef:27b"])
    before = read(models_json)["providers"]["ollama-cloud"]["models"]
    assert run_sync("sync") == cli.EXIT_OK
    after = read(models_json)["providers"]["ollama-cloud"]["models"]
    kept = next(e for e in after if e["id"] == "clef:27b")
    original = next(e for e in before if e["id"] == "clef:27b")
    assert kept == original, "skipping a model must never rewrite or drop it"
    # The file still drifts here because the other models are added, so check
    # must be re-run after a second sync.
    assert run_sync("sync") == cli.EXIT_OK
    assert run_sync("check") == cli.EXIT_OK


def test_excluded_entry_is_kept(run_sync, models_json, stub):
    _append_cloud_entry(models_json, {"id": "mistral-large-4", "name": "Mistral Large 4"})
    stub.add(
        "mistral-large-4",
        {
            "capabilities": ["completion", "tools", "vision", "thinking"],
            "details": {"family": "mistral4"},
            "model_info": {"mistral4.context_length": 1048576},
        },
    )
    assert run_sync("sync", "--exclude", "mistral-*") == cli.EXIT_OK
    assert run_sync("sync", "--exclude", "mistral-*") == cli.EXIT_OK
    kept = next(e for e in models_of(models_json) if e["id"] == "mistral-large-4")
    assert kept == {"id": "mistral-large-4", "name": "Mistral Large 4"}
    assert run_sync("check", "--exclude", "mistral-*") == cli.EXIT_OK


def test_check_sees_formatting_drift(run_sync, models_json):
    assert run_sync("sync") == cli.EXIT_OK
    document = read(models_json)
    document["providers"]["ollama-cloud"]["models"].reverse()
    models_json.write_text(json.dumps(document, indent=4) + "\n")
    assert run_sync("check") == cli.EXIT_DRIFT
    assert run_sync("sync") == cli.EXIT_OK
    assert run_sync("check") == cli.EXIT_OK


def test_malformed_show_response_is_a_per_model_error(run_sync, models_json, stub, capsys):
    stub.payloads["kimi-k3"] = {"capabilities": 7, "details": [], "thinking": [], "model_info": {}}
    assert run_sync("sync", "--refresh-metadata") == cli.EXIT_OK
    entry = next(e for e in models_of(models_json) if e["id"] == "kimi-k3")
    assert entry["contextWindow"] == 1048576, "previous metadata must survive a bad response"
    out = capsys.readouterr().out
    assert "kimi-k3" in out and "malformed" in out


def test_verbose_controls_skipped_lines(run_sync, models_json, stub, capsys):
    stub.add("clef:27b", stub.payloads["clef:27b"])
    assert run_sync("sync", "--dry-run") == cli.EXIT_OK
    assert "skipped" not in capsys.readouterr().out
    assert run_sync("sync", "--dry-run", "--verbose") == cli.EXIT_OK
    assert "clef:27b" in capsys.readouterr().out


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores a read-only directory")
def test_write_failure_exits_2(run_sync, models_json, tmp_path, capsys):
    elsewhere = tmp_path.parent / (tmp_path.name + "-state")
    mode = models_json.parent.stat().st_mode
    models_json.parent.chmod(0o555)
    try:
        assert run_sync("sync", "--state-dir", str(elsewhere)) == cli.EXIT_ERROR
    finally:
        models_json.parent.chmod(mode)
    assert "could not write" in capsys.readouterr().err


def test_missing_explicit_config_exits_2(run_sync, tmp_path, capsys):
    assert run_sync("sync", "--config", str(tmp_path / "nope.json")) == cli.EXIT_ERROR
    assert "does not exist" in capsys.readouterr().err


def test_config_error_exits_2(run_sync, tmp_path, capsys):
    bad = tmp_path / "bad.json"
    bad.write_text("{not json")
    assert run_sync("sync", "--config", str(bad)) == cli.EXIT_ERROR
    assert "cannot read" in capsys.readouterr().err

    mistyped = tmp_path / "mistyped.json"
    mistyped.write_text(json.dumps({"workers": "eight"}))
    assert run_sync("sync", "--config", str(mistyped)) == cli.EXIT_ERROR
    assert "workers must be a number" in capsys.readouterr().err


def test_empty_api_key_exits_2(run_sync, capsys):
    assert run_sync("sync", "--api-key", "   ") == cli.EXIT_ERROR
    assert "--api-key is empty" in capsys.readouterr().err


def test_schemeless_base_url_exits_2(run_sync, capsys):
    assert run_sync("sync", "--base-url", "ollama.com") == cli.EXIT_ERROR
    assert "http://" in capsys.readouterr().err


def test_lock_contention_exits_2(run_sync, tmp_path, capsys):
    from ollama_cloud_sync import state as state_mod

    state_dir = tmp_path / "state"
    with state_mod.lock(state_dir):
        assert run_sync("sync") == cli.EXIT_ERROR
    assert "another ollama-cloud-sync is running" in capsys.readouterr().err


def test_repaired_max_tokens_is_reported_as_an_update(run_sync, models_json):
    document = read(models_json)
    entry = next(e for e in document["providers"]["ollama-cloud"]["models"] if e["id"] == "kimi-k3")
    entry["maxTokens"] = "32768"
    models_json.write_text(json.dumps(document, indent=2) + "\n")
    assert run_sync("check") == cli.EXIT_DRIFT
    assert run_sync("sync", "--json") == cli.EXIT_OK
    entry = next(e for e in models_of(models_json) if e["id"] == "kimi-k3")
    assert entry["maxTokens"] == 32768


def test_edit_of_another_provider_survives_the_run(run_sync, models_json, stub):
    def edit_during_run(_model_id):
        stub.on_show = None
        document = read(models_json)
        document["providers"]["ollama"]["models"].append({"id": "lfm3:1.7b"})
        models_json.write_text(json.dumps(document, indent=2) + "\n")

    stub.on_show = edit_during_run
    assert run_sync("sync") == cli.EXIT_OK
    kept = read(models_json)["providers"]["ollama"]["models"]
    assert {"id": "lfm3:1.7b"} in kept, "the concurrent edit must not be reverted"


def test_concurrent_edit_of_our_provider_aborts(run_sync, models_json, stub, capsys):
    def edit_during_run(_model_id):
        stub.on_show = None
        _append_cloud_entry(models_json, {"id": "hand-added", "name": "Hand Added"})

    stub.on_show = edit_during_run
    assert run_sync("sync") == cli.EXIT_ERROR
    assert "changed while the sync was running" in capsys.readouterr().err
    assert any(e["id"] == "hand-added" for e in models_of(models_json))


def test_excluded_entry_is_never_pruned(run_sync, models_json, stub):
    payload = {
        "capabilities": ["completion", "tools", "vision", "thinking"],
        "details": {"family": "mistral4"},
        "model_info": {"mistral4.context_length": 1048576},
    }
    stub.add("mistral-large-4", payload)
    _append_cloud_entry(models_json, {"id": "mistral-large-4", "name": "Mistral Large 4"})
    for _ in range(2):
        assert run_sync("sync", "--exclude", "mistral-*") == cli.EXIT_OK
    stub.remove("mistral-large-4")
    for _ in range(4):
        assert run_sync("sync", "--exclude", "mistral-*") == cli.EXIT_OK
    assert any(e["id"] == "mistral-large-4" for e in models_of(models_json))


def test_metadata_without_capabilities_keeps_curated_fields(run_sync, models_json, stub):
    stub.payloads["kimi-k3"] = {
        "details": {"family": "kimi-k3"},
        "model_info": {"kimi-k3.context_length": 1048576},
    }
    assert run_sync("sync", "--refresh-metadata") == cli.EXIT_OK
    entry = next(e for e in models_of(models_json) if e["id"] == "kimi-k3")
    assert entry["reasoning"] is True and entry["input"] == ["text", "image"]


def test_total_metadata_failure_exits_3_without_writing(run_sync, models_json, stub, capsys):
    # Two of the four served models are new, so their metadata cannot be guessed.
    stub.show_status = 500
    before = models_json.read_text()
    assert run_sync("sync", "--refresh-metadata") == cli.EXIT_API
    assert "refusing to fabricate" in capsys.readouterr().err
    assert models_json.read_text() == before


def test_readable_models_still_sync_when_one_id_never_resolves(run_sync, models_json, stub):
    # A model already in models.json whose /api/show stops working keeps its entry
    # rather than failing the whole run.
    assert run_sync("sync") == cli.EXIT_OK
    stub.fail_show.add("minimax-m3")
    for _ in range(2):
        assert run_sync("sync", "--refresh-metadata", "--quiet") == cli.EXIT_OK
    entry = next(e for e in models_of(models_json) if e["id"] == "minimax-m3")
    assert entry["contextWindow"] == 512000


def test_show_auth_failure_aborts_without_writing_guesses(run_sync, models_json, stub, capsys):
    stub.show_status = 401
    before = models_json.read_text()
    assert run_sync("sync", "--refresh-metadata") == cli.EXIT_API
    assert "rejected the API key" in capsys.readouterr().err
    assert models_json.read_text() == before


def test_other_providers_unmodelled_entries_do_not_block(run_sync, models_json, capsys):
    document = read(models_json)
    document["providers"]["other"] = {
        "baseUrl": "http://localhost:9/v1",
        "models": [{"id": "a", "input": ["audio"]}],
    }
    models_json.write_text(json.dumps(document, indent=2) + "\n")
    assert run_sync("sync") == cli.EXIT_OK, capsys.readouterr().err
    assert read(models_json)["providers"]["other"]["models"] == [{"id": "a", "input": ["audio"]}]


def test_out_of_range_config_exits_2(run_sync, tmp_path, capsys):
    for payload, message in (
        ({"timeout": -1}, "timeout must be at least"),
        ({"max_tokens": -5}, "max_tokens must be at least"),
        ({"prune_grace": 0}, "prune_grace must be at least"),
    ):
        path = tmp_path / "config.json"
        path.write_text(json.dumps(payload))
        assert run_sync("sync", "--config", str(path)) == cli.EXIT_ERROR
        assert message in capsys.readouterr().err


def test_duplicate_ids_from_the_api_are_collapsed(run_sync, models_json, stub, capsys):
    stub.served = ["kimi-k3", "kimi-k3", "minimax-m3"]
    assert run_sync("sync", "--json") == cli.EXIT_OK
    summary = json.loads(capsys.readouterr().out)
    assert summary["served"] == 2
    assert summary["added"] == []


def test_unreadable_new_model_aborts_instead_of_fabricating(run_sync, models_json, stub, capsys):
    stub.add(
        "mistral-large-4",
        {
            "capabilities": ["completion", "thinking", "tools", "vision"],
            "details": {"family": "mistral4"},
            "model_info": {"mistral4.context_length": 1048576},
        },
    )
    stub.fail_show.add("mistral-large-4")
    before = models_json.read_text()
    assert run_sync("sync", "--refresh-metadata") == cli.EXIT_API
    assert "refusing to fabricate" in capsys.readouterr().err
    assert models_json.read_text() == before


def test_unreadable_existing_model_falls_back_to_its_entry(run_sync, models_json, stub):
    stub.fail_show.add("minimax-m3")
    assert run_sync("sync", "--refresh-metadata", "--quiet") == cli.EXIT_OK
    entry = next(e for e in models_of(models_json) if e["id"] == "minimax-m3")
    assert entry["contextWindow"] == 512000 and entry["samplingParams"] == {"temperature": 0.7}


def test_broken_pipe_keeps_the_verdict(run_sync, models_json, monkeypatch, stub):
    class ClosedPipe:
        def write(self, _text):
            raise BrokenPipeError(32, "Broken pipe")

        def flush(self):
            raise BrokenPipeError(32, "Broken pipe")

        def fileno(self):
            raise OSError("no fileno")

    monkeypatch.setattr("sys.stdout", ClosedPipe())
    # models.json is stale in this fixture, so check must still say "drift".
    assert run_sync("check") == cli.EXIT_DRIFT
    assert run_sync("sync") == cli.EXIT_OK


def test_preserved_entry_with_a_hand_edited_number_is_repaired_not_fatal(
    run_sync, models_json, stub, capsys
):
    # Excluded, so the tool keeps it verbatim -- but a quoted maxTokens would make
    # validate() refuse the whole write forever.
    _append_cloud_entry(
        models_json,
        {"id": "old-model", "name": "Old Model", "maxTokens": "32768", "contextWindow": "8192"},
    )
    assert run_sync("sync", "--exclude", "old-*") == cli.EXIT_OK, capsys.readouterr().err
    entry = next(e for e in models_of(models_json) if e["id"] == "old-model")
    assert entry["maxTokens"] == 32768 and entry["contextWindow"] == 8192
    assert run_sync("sync", "--exclude", "old-*") == cli.EXIT_OK


def test_preserved_entry_with_an_unmodelled_field_is_left_alone(run_sync, models_json, capsys):
    # Our own block may hold a value this tool would never write; keeping it
    # verbatim must not block a sync of everything else.
    _append_cloud_entry(models_json, {"id": "odd", "name": "Odd", "input": ["audio"]})
    assert run_sync("sync") == cli.EXIT_OK, capsys.readouterr().err
    assert next(e for e in models_of(models_json) if e["id"] == "odd")["input"] == ["audio"]
    assert "gpt-oss:20b" in ids(models_json)


def test_repaired_entry_with_another_hand_edit_still_syncs(run_sync, models_json, capsys):
    # A repair and an unfixable hand edit in the same entry: the repair must not
    # drag the hand edit through validation.
    _append_cloud_entry(
        models_json,
        {"id": "old-model", "name": "Old Model", "maxTokens": "32768", "input": ["audio"]},
    )
    for _ in range(2):
        assert run_sync("sync", "--exclude", "old-*") == cli.EXIT_OK, capsys.readouterr().err
    entry = next(e for e in models_of(models_json) if e["id"] == "old-model")
    assert entry["maxTokens"] == 32768 and entry["input"] == ["audio"]


def test_unknown_config_key_exits_2(run_sync, tmp_path, capsys):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"prune_gracee": 10}))
    assert run_sync("sync", "--config", str(path)) == cli.EXIT_ERROR
    assert "unknown config key" in capsys.readouterr().err


def test_unwritable_state_is_a_failed_run(run_sync, models_json, monkeypatch, capsys):
    from ollama_cloud_sync import state as state_mod

    def boom(_state):
        raise OSError("read-only file system")

    monkeypatch.setattr(state_mod, "save", boom)
    assert run_sync("sync") == cli.EXIT_ERROR
    err = capsys.readouterr().err
    assert "sync state could not be saved" in err
    assert "gpt-oss:20b" in ids(models_json), "the models file itself was still written"
