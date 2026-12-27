# pi-agents

One workspace for the Pi agent tools: per-mode permissions, a two-model code review, the
`subagent` dispatch tool, a review gate, a lane-provisioning helper, a todo-driven task
queue, an ollama-cloud model sync, and `/init`.

| Directory | What it is |
| --- | --- |
| [`v-model-agents/`](v-model-agents/) | Agent modes as a pi package (oracle / plan / build / test / yolo), plus the optional V-model discipline: rows-and-waves gate, freeze/pin, lock-check |
| [`code-review-swarm/`](code-review-swarm/) | Two-model parallel code review; emits one SEV1–SEV4 table |
| [`pi-subagent/`](pi-subagent/) | The `subagent` tool extension (isolated child `pi` processes, per-agent model pins, a `subagent-models.json` role→model map, a write-scope post-check) |
| [`pi-tui-prompt-box/`](pi-tui-prompt-box/) | The boxed prompt input, forked from [pi-tui-prompt-box](https://github.com/dimk90/pi-tui-prompt-box) 0.3.0 to show the agent mode and its colour (see its `README.md`) — shipped by this package, not installed separately |
| [`task-queue/`](task-queue/README.md) | `/queue <task>`: the slash-command form of `Alt+Enter`. Queues a task as pi's native follow-up and asks the agent to add it to its todo list — a thin alias, not a second queue |
| [`ollama-sync/`](ollama-sync/README.md) | `/ollama-sync status\|check\|sync`: the slash-command face of the vendored `ollama-cloud-sync` CLI |
| [`ollama-cloud-sync/`](ollama-cloud-sync/README.md) | Python CLI + daily systemd timer: keeps the `ollama-cloud` block of `models.json` equal to the models Ollama Cloud serves |
| [`repo-init/`](repo-init/README.md) | `/init` — writes a repo's `AGENTS.md`. `/init` (or `/init house`) emits the house digest: read-first, verify commands, rules, traps. `/init claude` emits Claude-Code-style discovery with model-chosen sections. Both write the same file; a prompt template, not an extension |
| [`review-lanes/`](review-lanes/) | Lane provisioning: a checkout at a commit, and proof the code it ran came from there |
| [`review-gate/`](review-gate/) | `swarm-gate`: turns the swarm into an exit code, with a loop guard and a round budget |

Five are imported repositories, preserved with their own history (git subtree);
`review-gate/`, `task-queue/`, `repo-init/`, `ollama-sync/` and the package-level scripts
and manifest were written in this tree; and `pi-tui-prompt-box/` is a fork of a third-party
package, changed in place. Every script derives its own paths, so nothing depends on where
the checkout lives. Provenance and imported commits: [NOTICES.md](NOTICES.md).

## Requirements

- `pi` on `PATH`, with at least one provider configured (the review needs two model ids)
- `bash`, `git`, `python3` ≥ 3.10 for the gate, the self-tests and `ollama-cloud-sync`
- `pytest` only for the `ollama-cloud-sync` Python suite (the package gate skips it when absent)
- `node` ≥ 23 for the mode self-tests (optional — pi loads the extension itself)
- `uv` only for `review-lanes --install`

## Install

### From git — the supported channel

```bash
pi install git:github.com/adilfaisal01/pi-agents@v0.3.4
```

That is one package, and one entry in `pi list`: the extensions (the modes, the `subagent`
tool, the prompt box, `/queue` and `/ollama-sync`), both skills, the `/review` and `/init`
templates, and the two review lane agents. Nothing is installed by path,
including `pi-tui-prompt-box/` — the fork is declared in the manifest like the rest. It is
cloned to
`~/.pi/agent/git/github.com/adilfaisal01/pi-agents` and pinned to the tag — `pi update
--extensions` reconciles the checkout but does not move a configured ref, so changing that
number **is** the upgrade.

The two shell tools live in that checkout. A git install puts nothing on `PATH`, so name
the scripts:

```bash
~/.pi/agent/git/github.com/adilfaisal01/pi-agents/review-gate/bin/swarm-gate
~/.pi/agent/git/github.com/adilfaisal01/pi-agents/review-lanes/bin/review-lanes -h
```

Two things worth knowing after an install:

- **The model pins are files in the installed package** (under
  `…/git/github.com/adilfaisal01/pi-agents/code-review-swarm/agents/`), and moving the ref
  replaces them. For a change that survives an update, copy the two lane files into
  `~/.pi/agent/agents/`, edit them there — the `subagent` tool prefers user agents by name
  — and run `swarm-gate --agents ~/.pi/agent/agents`.
- **`swarm-gate` needs `python3`, `git` and `pi`.** With `pi` off `PATH` it exits `5` before
  any lane is dispatched: the same code the contract reserves for "a lane is unusable",
  reused here for a pre-dispatch refusal — which also blocks `--history` and `--note` (a
  known limit, see `review-gate/BACKLOG.md`). `--dry-run` still plans the lanes without
  `pi`. **`review-lanes` needs `git` and `python3`** — it runs a Python snippet to assert
  where a package resolves from — and `uv` only for `--install`.

### From npm — frozen at 0.1.1

`npm:@adilfaisal01/pi-agents` still installs, at **0.1.1**, which is what the
[Pi package gallery](https://pi.dev/packages) would list. Nothing newer goes there: the
registry's OTP and trusted-publisher policy turned every release into a manual ritual, and
a git tag does the same job without one. Treat npm as history; the tag above is the
version this repo is at.

### From a checkout

One entry, the repository root — the same manifest the tag ships:

```bash
pi install "$PWD"                       # modes + subagent + prompt box + /queue + /ollama-sync + skills + /review + /init
```

A checkout install loads the files as they are on disk, so an edit is live after `/reload`;
the tagged install is a clone that only moves when `pi update --extensions` runs. Installing
the subdirectories (`v-model-agents/`, `code-review-swarm/`, `pi-subagent/`,
`pi-tui-prompt-box/`) as separate entries still works — Pi identifies a local package by its
resolved absolute path, so they do not collide with the root — but you get four `pi list`
entries for one workspace, and each extension loads once per entry that declares it.

`pi install` records the declaration in `~/.pi/agent/settings.json`. Pass a path you are
happy to keep: `"$PWD"` becomes an absolute entry. Pi also accepts a
relative local path, resolved from the settings file that contains it — absolute is just
the form that cannot be misread when the file moves.

Agent definitions need no install step either. The root manifest declares `pi.agents`, the
`subagent` tool reads that key out of the package manifest at its own location, so
`review-correctness` and `review-quality` are discovered as *package* agents from the clone
or the checkout. `code-review-swarm/scripts/install.sh` and the
`~/.pi/agent/agents/` symlinks it writes exist for the other case — `code-review-swarm/`
installed on its own, without the bundle and without that extension — and a symlink placed
there outranks the package copy of the same name.

Scripts, not packages — symlink them onto `PATH`:

```bash
ln -s "$PWD/review-lanes/bin/review-lanes" ~/.local/bin/review-lanes
ln -s "$PWD/review-gate/bin/swarm-gate"    ~/.local/bin/swarm-gate
```

Both shims resolve their own symlink, so the checkout stays the single source of truth.

## Set the two review models

The review lanes pin `model: <provider>/<id>` in
`code-review-swarm/agents/review-{correctness,quality}.md`, and the ids shipped there are
examples from one setup. A package cannot know which providers you have, and the tooling
refuses to guess: `review-gate` errors on a lane with no pinned model, and a child process
handed an id you do not have fails with the provider's `404 model … not found`. Do this
once, before the first review:

```bash
pi --list-models | head -20                                    # provider/id pairs you have
$EDITOR code-review-swarm/agents/review-correctness.md         # the model: line
$EDITOR code-review-swarm/agents/review-quality.md             # a second, different id
code-review-swarm/scripts/install.sh check                     # fails until both resolve
```

Two *different* ids is the point: two prompts on one model share blind spots. Both checks
warn — rather than fail, since a single-model run is a documented fallback — when the two
lanes pin the same id.

## Optional: a todo tool

This workspace does not bundle one, and **no prompt here consults a list**: yolo mode runs
`swarm-gate` "when the change is finished", whether or not a todo exists. A todo tool is
per-session scratch space the model writes to — not a trigger.

It is still the natural place to keep the fix items the gate hands back — `review-gate`'s
README turns every SEV1/SEV2 row into a *fix todo* on exit `1` — and that list is easier to
follow when the model has somewhere to write it.

If you don't already have one,
[`@juicesharp/rpiv-todo`](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-todo)
(MIT, third-party, not vendored here) gives the model a `todo` tool, rendered as a live
overlay that survives `/reload` and compaction:

```bash
pi install npm:@juicesharp/rpiv-todo
```

It is not part of `@adilfaisal01/pi-agents`, so the install above does not pull it in, and
installing it changes nothing on its own — you (or a prompt you write) drive the loop, and
the gate fires on a finished change either way.

## Ollama Cloud model sync (`/ollama-sync`)

`ollama-cloud-sync/` keeps the `ollama-cloud` provider block in `~/.pi/agent/models.json`
equal to the models Ollama Cloud actually serves: new ids appear, vanished ids are pruned
after a grace period, and only `contextWindow`, `reasoning` and `input` are regenerated, so
hand-tuned fields (`maxTokens`, `samplingParams`, `inputLimits`, …) survive. A daily systemd
user timer is what makes it automatic.

```bash
./ollama-cloud-sync/install.sh   # one-time: link the CLI, write the 0600 key file, enable the timer
ollama-cloud-sync status         # last recorded run
ollama-cloud-sync check          # exit 1 when models.json is stale (writes nothing)
ollama-cloud-sync sync           # reconcile now
```

Inside pi, the same three commands are a slash command:

```text
/ollama-sync                 # status (read-only; the bare command never writes)
/ollama-sync check           # dry run, exit 1 on drift
/ollama-sync sync            # reconcile and rewrite models.json
/ollama-sync sync --dry-run  # show what a sync would change
```

A git install puts nothing on `PATH`, and the package ships the Python source rather than
an installed CLI: `/ollama-sync` runs `python3 -m ollama_cloud_sync` directly with
`ollama-cloud-sync/src` on `PYTHONPATH`, whether or not `install.sh` has run. The one-time
`install.sh` is still what turns on the timer and writes `~/.config/ollama-cloud-sync/env`
(mode 0600); the pi package never auto-enables a systemd unit. The wrapper never holds the
API key — the subprocess inherits pi's environment and the CLI falls back to that env file
(or `OLLAMA_CLOUD_SYNC_API_KEY` / `OLLAMA_API_OPENCODE_KEY`). Until a key is available,
the command reports exit 3 (API failure).

`install.sh` runs a dry run first and refuses to enable the timer if it fails, so a bad key
surfaces immediately. Uninstall steps and the CLI's own flags/config (`--dry-run`, `--json`,
`--exclude`, `--pin`, `--grace`, `prune_grace`, `name_overrides`, …) are in
[`ollama-cloud-sync/README.md`](ollama-cloud-sync/README.md); the wrapper and its argument
grammar are in [`ollama-sync/README.md`](ollama-sync/README.md).

## Verifying a checkout

Everything below runs without dispatching a model:

```bash
bash v-model-agents/check.sh                 # modes typecheck + assertions, then the V-model gate self-tests
bash code-review-swarm/scripts/selftest.sh   # frontmatter, lane contracts, both model ids resolve
bash review-lanes/check.sh                   # syntax + lane self-test in a throwaway repo
bash review-gate/check.sh                    # stub-lane suite: policy, exit codes, ledger, cross-file contracts
bash task-queue/check.sh                     # /queue: delivery mode, the todo instruction, and that it stays an alias
bash ollama-sync/check.sh                    # /ollama-sync: argv grammar, PYTHONPATH, exit-code mapping
bash ollama-cloud-sync/check.sh              # Python suite + ruff + systemd units (pytest-gated in check-package.sh)
bash scripts/check-package.sh                # everything above, plus manifest and packed-tarball checks
```

None of them dispatches a model. `selftest.sh` and `install.sh check` ask
`pi --list-models` whether each lane's id resolves: a registry query, no provider request,
though pi may still refresh its own catalogue (set `PI_OFFLINE=1` for a strictly offline
run). Both need `pi` on `PATH` and both fail until you have set the two models above.
`--live` is the one flag that dispatches the lanes, and that costs two model calls.
