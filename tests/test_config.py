import json

import pytest

from ollama_cloud_sync import config as config_mod
from ollama_cloud_sync.errors import ConfigError


def test_config_dir_follows_xdg(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert config_mod.config_dir() == tmp_path / "cfg" / "ollama-cloud-sync"
    assert config_mod.env_file() == tmp_path / "cfg" / "ollama-cloud-sync" / "env"
    assert config_mod.Config().api_key_file == config_mod.env_file()


def test_missing_default_config_is_fine(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert config_mod.load_config().provider == "ollama-cloud"


def test_missing_explicit_config_is_an_error(tmp_path):
    with pytest.raises(ConfigError, match="does not exist"):
        config_mod.load_config(tmp_path / "nope.json")


def test_api_key_from_env_file(monkeypatch, tmp_path):
    monkeypatch.delenv("OLLAMA_CLOUD_SYNC_API_KEY", raising=False)
    monkeypatch.delenv("OLLAMA_API_OPENCODE_KEY", raising=False)
    key_file = tmp_path / "env"
    key_file.write_text("# comment\nexport OLLAMA_API_OPENCODE_KEY='from-file'\n")
    config = config_mod.Config(api_key_file=key_file)
    assert config_mod.resolve_api_key(config) == "from-file"


def test_api_key_bare_file(monkeypatch, tmp_path):
    monkeypatch.delenv("OLLAMA_CLOUD_SYNC_API_KEY", raising=False)
    monkeypatch.delenv("OLLAMA_API_OPENCODE_KEY", raising=False)
    key_file = tmp_path / "key"
    key_file.write_text("  bare-key  \n")
    assert config_mod.resolve_api_key(config_mod.Config(api_key_file=key_file)) == "bare-key"


def test_bare_file_with_equals_in_the_key(monkeypatch, tmp_path):
    monkeypatch.delenv("OLLAMA_CLOUD_SYNC_API_KEY", raising=False)
    monkeypatch.delenv("OLLAMA_API_OPENCODE_KEY", raising=False)
    key_file = tmp_path / "key"
    key_file.write_text("sk-abc123==\n")
    assert config_mod.resolve_api_key(config_mod.Config(api_key_file=key_file)) == "sk-abc123=="


@pytest.mark.parametrize("content", ["OLLAMA_CLOUD_SYNC_API_KEY=\n", "OLLAMA_API_KEY=secret\n"])
def test_placeholder_or_foreign_variable_is_not_a_key(monkeypatch, tmp_path, content):
    monkeypatch.delenv("OLLAMA_CLOUD_SYNC_API_KEY", raising=False)
    monkeypatch.delenv("OLLAMA_API_OPENCODE_KEY", raising=False)
    key_file = tmp_path / "env"
    key_file.write_text(content)
    with pytest.raises(ConfigError, match="no API key found"):
        config_mod.resolve_api_key(config_mod.Config(api_key_file=key_file))


def test_missing_key_lists_both_variables(monkeypatch, tmp_path):
    monkeypatch.delenv("OLLAMA_CLOUD_SYNC_API_KEY", raising=False)
    monkeypatch.delenv("OLLAMA_API_OPENCODE_KEY", raising=False)
    with pytest.raises(ConfigError) as excinfo:
        config_mod.resolve_api_key(config_mod.Config(api_key_file=tmp_path / "absent"))
    assert "OLLAMA_CLOUD_SYNC_API_KEY" in str(excinfo.value)
    assert "OLLAMA_API_OPENCODE_KEY" in str(excinfo.value)


def test_overrides_still_apply(monkeypatch, tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"prune_grace": 5, "pinned": ["kimi-k3"], "workers": 2}))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    config = config_mod.load_config(path)
    assert config.prune_grace == 5 and config.pinned == ("kimi-k3",) and config.workers == 2
    assert config.models_json.is_absolute()


def test_unreadable_key_file_reports_the_cause(monkeypatch, tmp_path):
    monkeypatch.delenv("OLLAMA_CLOUD_SYNC_API_KEY", raising=False)
    monkeypatch.delenv("OLLAMA_API_OPENCODE_KEY", raising=False)
    directory = tmp_path / "env-dir"
    directory.mkdir()
    with pytest.raises(ConfigError, match="cannot read"):
        config_mod.resolve_api_key(config_mod.Config(api_key_file=directory))
