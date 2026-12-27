# ollama-sync — `/ollama-sync`, the slash-command face of ollama-cloud-sync

`../ollama-cloud-sync/` is a Python CLI (zero dependencies) that keeps the
`ollama-cloud` provider block in `~/.pi/agent/models.json` equal to the models
Ollama Cloud actually serves. This module adds no sync of its own: it turns a
slash command into an invocation of that CLI and reports the CLI's documented
exit codes as one notification.

```
/ollama-sync                 # status — read-only (the bare command never writes)
/ollama-sync status          # status
/ollama-sync check           # dry run; exit 1 when models.json is stale
/ollama-sync sync            # reconcile and rewrite models.json
/ollama-sync sync --dry-run  # show what a sync would change, write nothing
```

Flags forwarded verbatim: `--dry-run`, `--json`, `--quiet`, `--verbose`,
`--refresh-metadata`, `--include-classifier`, `--exclude GLOB`, `--pin ID`,
`--grace N`. Anything else is rejected with the usage line.

## What it deliberately is not

- **Not a re-implementation.** The reconciliation, the API calls, the backup and
  the compare-before-write rules all stay in `ollama-cloud-sync/`. This wrapper
  parses arguments, prepends the vendored `src/` to `PYTHONPATH`, spawns
  `python3 -m ollama_cloud_sync …`, and maps the result to a notification.
- **Not an installer.** The daily systemd user timer and the `0600` env file are
  set up once by hand with `./ollama-cloud-sync/install.sh`; the pi package never
  enables a unit. Without that step the slash command still works, but the API key
  has to be in pi's environment.
- **Not a secret holder.** It never reads or stores the API key. The subprocess
  inherits pi's environment, and the CLI falls back to
  `~/.config/ollama-cloud-sync/env`.

## Behaviour worth knowing

- **Bare `/ollama-sync` is `status`**, not `sync`: typing the command in a chat
  should not rewrite a file as a surprise. Use `/ollama-sync sync` to reconcile.
- **Exit codes map to notification levels:** `0` → `info`, `1` (drift, `check`
  only) → `warning`, `2` (bad config / unreadable `models.json`) and `3` (API
  failure) → `error`. A spawn failure, timeout or signal is reported as `error`.
- **Timeout is 900 s**, matching the systemd unit's `TimeoutStartSec=900`; child
  output is capped at 4 MB and a notification at 4000 characters.
- **It needs `python3` on `PATH`** (≥ 3.10) and the vendored tree beside this one,
  which the package ships. `PI_OLLAMA_CLOUD_SYNC_SRC` overrides the location.
- **Headless sessions** (`ctx.hasUI === false`) get the same text on stderr.

## Verify

```
./check.sh            # tsc (when available) + the selftest
./check.sh --no-types # selftest only
```

`../scripts/check-package.sh` runs this as part of `npm run check`.
