import pytest

from ollama_cloud_sync.names import display_name

# Names already curated in models.json. These must not change, or the first sync
# would rewrite names the user chose.
CURATED = {
    "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
    "deepseek-v4-flash": "DeepSeek V4 Flash",
    "deepseek-v4-pro": "DeepSeek V4 Pro",
    "glm-5.3-flash": "GLM 5.3 Flash",
    "glm-5.3": "GLM 5.3",
    "glm-5.2": "GLM 5.2",
    "kimi-k3": "Kimi K3",
    "kimi-k2.6": "Kimi K2.6",
    "minimax-m3": "MiniMax M3",
    "gpt-oss:120b": "GPT-OSS 120B",
    "gpt-oss:20b": "GPT-OSS 20B",
    "nemotron-3-super": "Nemotron 3 Super",
    "gemma4:31b": "Gemma 4 31B",
    "mimo-v2.6-pro": "MiMo V2.6 Pro",
    "mimo-v2.6-flash": "MiMo V2.6 Flash",
}


@pytest.mark.parametrize(("model_id", "expected"), CURATED.items())
def test_curated_names(model_id, expected):
    assert display_name(model_id) == expected


@pytest.mark.parametrize(
    ("model_id", "expected"),
    [
        ("minimax-m3.1-flash", "MiniMax M3.1 Flash"),
        ("kimi-k3.1-pro", "Kimi K3.1 Pro"),
        ("kimi-k2.7-code", "Kimi K2.7 Code"),
        ("mistral-large-4", "Mistral Large 4"),
        ("nemotron-3-ultra", "Nemotron 3 Ultra"),
        ("muse-spark-open", "Muse Spark Open"),
        ("inkling-2-small", "Inkling 2 Small"),
        ("beam", "Beam"),
        ("clef:27b", "Clef 27B"),
    ],
)
def test_generated_names(model_id, expected):
    assert display_name(model_id) == expected


def test_non_size_tag_is_parenthesised():
    assert display_name("deepseek-v4-pro:0813") == "DeepSeek V4 Pro (0813)"
    assert display_name("deepseek-v4.1-flash:1017") == "DeepSeek V4.1 Flash (1017)"


def test_empty_id_does_not_crash():
    assert display_name("") == ""
