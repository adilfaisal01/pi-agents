# Backlog and known limits

Advisories from the two-lane review that were deliberately not fixed, and limits
that are inherent to the design. Everything here is a known trade-off, not an
oversight.

## Design limits

1. **`store.write` is not a compare-and-swap.** It re-reads `models.json` and
   refuses when the content differs from what the plan was rendered against, but
   the read and the `os.replace` are separate syscalls: an edit landing in the
   few milliseconds between them is lost. Closing this properly needs a lock on
   `models.json` that Pi itself would also have to honour (it does not). The
   backup file still holds the pre-run content.
2. **The shell entry points each carry their own symlink-resolution preamble**
   (`bin/ollama-cloud-sync`, `install.sh`, `check.sh`). Duplicated on purpose:
   each must work when copied or symlinked on its own, without a shared library
   next to it. They must stay in step by hand.
3. **`check.sh` filters `systemd-analyze verify` output by unit name.** On a
   machine with other user units the verifier reports their problems and its
   exit status covers the whole set, so a per-unit exit code would fail this
   gate for someone else's service file.
4. **`names._token` re-checks whole-token rules before splitting.** A version
   token (`v4.1`, `k3.1`) must not be split into `V 4.1`, so the whole-token
   check cannot be folded into `_piece`.
5. **`reconcile()` mirrors `Config` through eleven parameters.** One call site
   today; if a second caller appears, pass `Config` (or a small options object)
   instead.
6. **No `thinkingLevelMap` is generated.** `/api/show` reports the provider's
   own thinking values, which do not tell us how Pi's `off`/`minimal`/`low`/
   `medium`/`high`/`xhigh`/`max` map onto them. Guessing would change request
   behaviour, so the field is left to hand-tuning.
7. **The metadata cache is keyed by id only.** If Ollama serves a different
   model under an id it used before, a stale context window can survive up to
   `metadata_ttl_hours` (default 7 days). `--refresh-metadata` forces a re-read.
8. **`prune_grace` counts syncs, not days.** `check` and `--dry-run` never
   advance the counter, so three missed syncs means three actual runs.
9. **`--include-classifier` lists models without the `completion` capability.**
   `models.json` has no classifier flag, so such an entry is offered to Pi as a
   chat model and a request will fail. The flag exists for inspection.
10. **The `ollama` provider block (local proxy) is not touched by design.**
    Its `:cloud` mirror entries can go stale; only `ollama-cloud` is owned.

## Accepted advisories

* `Config` re-states a few defaults that also live in `api`/`reconcile`; they
  are imported from their owning modules where practical, and the remaining
  literals are listed in one place.
* `check.sh` verifies the units through a `%h`-substituted copy, because
  `systemd-analyze verify --user` does not expand `%h`.
* The install script writes the API key to a `0600` env file so the systemd unit
  does not depend on a shell rc file. That is a plaintext secret on disk, in the
  same trust domain as `~/.zshrc` where it already lives.

## From the final gate round (quality lane timed out; correctness lane clean)

* `reconcile.preserve` reports a *repaired* preserved entry as kind `repaired`,
  so an expiring/pinned entry that also needed a token-count repair does not
  appear in `Plan.expiring`/`Plan.pinned`, and the drift line reads
  `(0 added, 0 updated, 0 pruned)` while the file does change. `has_file_changes`
  and `--json drift` stay correct; only the category counts are blind. The fix is
  to keep the original kind and attach the field diff to it.
* `check.sh` verifies only the timer unit, so `systemd-analyze` loads the sibling
  service for directive checks but never the `ExecStart` executable check: a
  typo'd `ExecStart` passes the gate (install.sh catches it at install time).
  Verify the service file directly as well.

## Smaller accepted items

* `resolve_api_key` treats an all-caps `NAME=value` line as an assignment, so a
  bare key spelled `ollama_cloud_sync_api_key=...` (lowercase) is read literally
  and fails at the API. Shell variables are case-sensitive and the documented
  name is uppercase; the error is a 401 rather than a wrong key.
* `Metadata` fields added without an entry in `_FIELD_COERCERS` are passed
  through uncoerced, so a corrupt state file can hand a new field back with the
  wrong type. The round-trip test covers today's fields only.
* The `run_sync` fixture writes its state file path in tests with a literal
  `state/` component; moving the fixture's state dir means touching those tests.
* `check.sh` and `install.sh` still resolve their own symlinks (see item 2).
