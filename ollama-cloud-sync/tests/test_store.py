import json

import pytest

from ollama_cloud_sync import store


def doc():
    return {
        "providers": {
            "ollama": {"name": "local", "models": [{"id": "qwen3.5:4b"}]},
            "ollama-cloud": {"name": "cloud", "models": [{"id": "kimi-k3"}]},
        }
    }


def test_apply_models_only_touches_the_provider_block():
    updated = store.apply_models(doc(), "ollama-cloud", [{"id": "beam", "name": "Beam"}])
    assert updated["providers"]["ollama"] == doc()["providers"]["ollama"]
    assert updated["providers"]["ollama-cloud"]["name"] == "cloud"
    assert updated["providers"]["ollama-cloud"]["models"] == [{"id": "beam", "name": "Beam"}]
    # original document untouched
    assert doc()["providers"]["ollama-cloud"]["models"] == [{"id": "kimi-k3"}]


def test_get_models_requires_the_provider_block():
    with pytest.raises(store.StoreError, match="ollama-cloud"):
        store.get_models({"providers": {}}, "ollama-cloud")


def test_load_rejects_broken_json(tmp_path):
    path = tmp_path / "models.json"
    path.write_text("{not json")
    with pytest.raises(store.StoreError, match="not valid JSON"):
        store.load(path)


@pytest.mark.parametrize(
    ("models", "match"),
    [
        ([{"id": "a"}, {"id": "a"}], "twice"),
        ([{"name": "no id"}], "string id"),
        ([{"id": "a", "contextWindow": "big"}], "contextWindow"),
        ([{"id": "a", "maxTokens": 1.5}], "maxTokens"),
        ([{"id": "a", "contextWindow": True}], "contextWindow"),
        ([{"id": "a", "input": ["audio"]}], "input"),
        ([{"id": "a", "reasoning": "yes"}], "reasoning"),
    ],
)
def test_validate_rejects_bad_entries(models, match):
    with pytest.raises(store.StoreError, match=match):
        store.validate({"providers": {"p": {"models": models}}})


def test_write_is_skipped_when_content_is_identical(tmp_path):
    path = tmp_path / "models.json"
    text = store.dumps(doc())
    wrote, backup = store.write(path, text)
    assert wrote and backup is None
    stamp = path.stat().st_mtime_ns
    wrote, backup = store.write(path, text)
    assert not wrote and backup is None
    assert path.stat().st_mtime_ns == stamp


def test_write_makes_a_backup_and_rotates(tmp_path):
    path = tmp_path / "models.json"
    path.write_text(store.dumps(doc()))
    wrote, backup = store.write(path, json.dumps({"providers": {"x": 1}}) + "\n")
    assert wrote and backup is not None and backup.exists()
    assert json.loads(backup.read_text()) == doc()

    for index in range(8):
        store.write(path, json.dumps({"providers": {"x": index}}) + "\n")
    backups = list(tmp_path.glob("models.json.bak.sync.*"))
    assert len(backups) == store.BACKUP_KEEP
    assert not list(tmp_path.glob("models.json.[0-9]*")), "temp files must not be left behind"


def test_write_goes_through_a_symlink(tmp_path):
    real = tmp_path / "dotfiles" / "models.json"
    real.parent.mkdir()
    real.write_text(store.dumps(doc()))
    link = tmp_path / "models.json"
    link.symlink_to(real)
    updated = {"providers": {"ollama-cloud": {"models": [{"id": "beam"}]}}}
    wrote, _ = store.write(link, store.dumps(updated))
    assert wrote
    assert link.is_symlink(), "a dotfiles symlink must stay a symlink"
    assert json.loads(real.read_text()) == updated


def test_backup_keeps_a_private_file_private(tmp_path):
    path = tmp_path / "models.json"
    path.write_text(store.dumps(doc()))
    path.chmod(0o600)
    _, backup = store.write(path, '{"providers": {"x": 1}}\n')
    assert backup is not None
    assert backup.stat().st_mode & 0o777 == 0o600


def test_backup_is_created_with_the_private_mode(tmp_path, monkeypatch):
    path = tmp_path / "models.json"
    path.write_text(store.dumps(doc()))
    path.chmod(0o600)
    seen = {}
    real_fchmod = store.os.fchmod

    def spy(handle, mode):
        seen["mode"] = mode
        return real_fchmod(handle, mode)

    monkeypatch.setattr(store.os, "fchmod", spy)
    _, backup = store.write(path, '{"providers": {"x": 1}}\n')
    assert backup is not None
    assert seen["mode"] == 0o600, "the mode must be set before any byte is written"


def test_apply_models_refuses_to_change_other_providers():
    document = doc()
    tampered = json.loads(json.dumps(document))
    tampered["providers"]["ollama"]["name"] = "hacked"
    with pytest.raises(store.StoreError, match="more than the model list"):
        store._assert_only_provider_models_changed(document, tampered, "ollama-cloud")


def test_missing_provider_is_an_error(tmp_path):
    document = {"providers": {"ollama": {"models": []}}}
    with pytest.raises(store.StoreError, match="add it by hand"):
        store.get_models(document, "ollama-cloud")
