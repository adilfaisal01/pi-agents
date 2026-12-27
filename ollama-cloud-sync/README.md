# ollama-cloud-sync

Keeps the `ollama-cloud` provider block in `~/.pi/agent/models.json` equal to the
models Ollama Cloud actually serves.

Pi discovers custom providers by listing models by hand in `models.json`, so
`pi update --models` never learns about a newly served model: the provider block
is a static list. When Ollama ships a model, `/model` does not show it; when a
model retires, Pi keeps offering it and the request fails. This tool closes that
gap on a timer.

```
ollama-cloud-sync            # sync (default): reconcile and rewrite models.json
ollama-cloud-sync check      # exit 1 if models.json is stale, write nothing
ollama-cloud-sync status     # last recorded run, from the state file
```

## What it does

1. `GET https://ollama.com/v1/models` — the ids currently served to the account.
2. `POST https://ollama.com/api/show` for each id — capabilities (`vision`,
   `thinking`, `tools`) and `*.context_length`, i.e. the metadata Pi needs and
   the list endpoint does not return.
3. Reconciles that against `providers["ollama-cloud"].models`:
   * new id → entry added (`name`, `contextWindow`, `maxTokens`, `reasoning`, `input`);
   * served id → `contextWindow` / `reasoning` / `input` refreshed from the API,
     everything else in the entry preserved;
   * vanished id → kept for `prune_grace` syncs (default 3), then removed;
   * models without the `completion` capability (classifiers) → skipped, and an
     entry that is already listed is left exactly as it is: skipping a model
     never deletes or rewrites it.
4. Writes atomically, only when the content actually changed, with a rotating
   backup (`models.json.bak.sync.<timestamp>`).

A hand-tuned field — `maxTokens`, `samplingParams`, `inputLimits`, `cost`,
`headers`, a renamed `name` — is never touched: only `contextWindow`,
`reasoning` and `input` are regenerated, and only `name` is generated for ids
that do not have one yet. The one exception is a value that cannot be used at
all (`"maxTokens": "32768"`, `-1`, `0`): it is repaired to a positive integer, and
that repair is reported as a `repaired` change. Values this tool would never
write but does not understand (`"input": ["audio"]` in a kept entry) are carried
over untouched and never block a sync. Nothing outside
`providers["ollama-cloud"]["models"]` is written; the tool refuses to write if
the document would change anywhere else.

`check` compares the serialised document, so a reorder or reformat the next sync
would perform also counts as drift. If `providers["ollama-cloud"].models`
changes while `/api/show` is in flight, the sync aborts (exit 2) instead of
reverting the edit; edits elsewhere in the file always survive, because the file
is re-read and only that one key is replaced.

`/model` re-reads `models.json` when it opens, so no restart is needed.

## Install

```sh
cd /path/to/ollama-cloud-sync
./install.sh              # symlink into ~/.local/bin + enable the daily timer
./install.sh --no-timer   # CLI only
```

`install.sh` writes `~/.config/ollama-cloud-sync/env` (mode 0600, under
`XDG_CONFIG_HOME` when set; that override is baked into the unit so the timer
resolves the same paths) holding
`OLLAMA_API_OPENCODE_KEY`, because systemd user units do not inherit a shell
rc. It then runs `sync --dry-run` so a bad key surfaces immediately, and enables
`ollama-cloud-sync.timer` (`OnCalendar=daily`, `Persistent=true`, up to 30 min
of jitter).

```sh
systemctl --user list-timers ollama-cloud-sync.timer
systemctl --user start ollama-cloud-sync.service   # run now
journalctl --user -u ollama-cloud-sync.service -n 40
```

## Configuration

`~/.config/ollama-cloud-sync/config.json`, all keys optional:

```json
{
  "provider": "ollama-cloud",
  "prune_grace": 3,
  "pinned": ["kimi-k2.6"],
  "exclude": ["beam", "inkling-*"],
  "include_classifier": false,
  "metadata_ttl_hours": 168,
  "max_tokens": 32768,
  "name_overrides": { "beam": "Beam (internal)" }
}
```

| key | default | meaning |
| --- | --- | --- |
| `provider` | `ollama-cloud` | provider block the tool owns |
| `base_url` | `https://ollama.com` | API base |
| `prune_grace` | `3` | consecutive syncs a vanished model is kept |
| `pinned` | `[]` | ids that are never pruned |
| `exclude` | `[]` | glob patterns of ids to ignore |
| `include_classifier` | `false` | also list models without `completion` |
| `metadata_ttl_hours` | `168` | how long `/api/show` answers are trusted |
| `max_tokens` | `32768` | default output cap for new entries |
| `default_context_window` | `128000` | used when `/api/show` has no context length |
| `name_overrides` | `{}` | display name per id; beats a curated or generated name |
| `models_json`, `state_dir`, `api_key_file`, `workers`, `timeout`, `retries` | Pi/XDG paths, 8, 30, 3 | plumbing |

API key resolution: `--api-key`, then `OLLAMA_CLOUD_SYNC_API_KEY`, then
`OLLAMA_API_OPENCODE_KEY`, then `~/.config/ollama-cloud-sync/env`.

Useful flags: `--dry-run`, `--json`, `--quiet`, `--verbose` (list skipped
models), `--refresh-metadata`, `--grace N`, `--pin ID`, `--exclude GLOB`,
`--include-classifier`, `--models-json PATH`, `--state-dir PATH`.

Exit codes: `0` ok, `1` drift (`check` only), `2` bad config or unreadable
`models.json`, `3` API failure (the timer records it as failed).

## State

`~/.local/state/ollama-cloud-sync/state.json` holds the miss counters that drive
pruning, a metadata cache, and the last summary (`ollama-cloud-sync status`).
Deleting it only resets the grace period and forces `/api/show` for everything.

## Uninstall

```sh
systemctl --user disable --now ollama-cloud-sync.timer
rm ~/.config/systemd/user/ollama-cloud-sync.{service,timer}
rm ~/.local/bin/ollama-cloud-sync
rm -r ~/.config/ollama-cloud-sync ~/.local/state/ollama-cloud-sync
```

`models.json` is left as it is (revert from `models.json.bak.sync.*` if wanted).

## Development

```sh
./check.sh     # tests + ruff + systemd-analyze + shellcheck when installed
```

The HTTP layer is the only impure part; `tests/conftest.py` runs a stub Ollama
server so the suite exercises list, show, retries, grace, pruning and the write
path end to end without network or credentials.

## Known limits

See [BACKLOG.md](BACKLOG.md) for the advisories and design limits that were
reviewed and accepted (the write race window, the duplicated shell preamble,
why `thinkingLevelMap` is not generated, and so on).

## Notes

* `~/.pi/agent/models-store.json` is unrelated: it caches only the pi.dev
  catalog. Custom providers are read straight from `models.json`.
* `/api/show` reports `thinking.values`; the tool does not auto-generate
  `thinkingLevelMap`, because mapping Pi levels onto provider values from
  capability lists alone is guesswork.
* Ollama's list endpoint returns dated aliases (`deepseek-v4-pro:0813`) and
  experimental ids (`beam`) — they are listed too. Use `exclude` to trim.
