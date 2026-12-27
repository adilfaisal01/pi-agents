# pi-agents — agent and workflow tooling

One repo, per-prefix `git subtree add`: `v-model-agents/`, `code-review-swarm/`,
`pi-subagent/`, `review-lanes/`, `review-gate/`, `ollama-cloud-sync/`. One deliberate exception: `pi-tui-prompt-box/`
is a **fork** of a third-party pi package, not a subtree — there is no upstream to merge, so
local changes are made in place under its own licence (see `NOTICES.md`). It ships with the
package: the root manifest declares `./pi-tui-prompt-box/src/index.ts` and `files` carries the
source, so one install gives every extension, skill, prompt and agent this repo builds. Nothing
here is consumed as a second, path-installed package.

**Distributed as a git tag**, not a registry: consumers install
`pi install git:github.com/adilfaisal01/pi-agents@vX.Y.Z`, so a release is a version bump,
a `(docs): changelog for X.Y.Z` commit, a `vX.Y.Z` tag and a push — nothing else. The npm
package `@adilfaisal01/pi-agents` is frozen at 0.1.1; its ritual and its traps are history kept
in a maintainer note outside this repository, and `.github/workflows/publish.yml` is
dispatch-only.

## Read these before changing anything

These two documents are harness knowledge, not repo knowledge, so the maintainer keeps them
outside the checkout and reads them by name when they are needed — they are not part of this
repository and nothing here depends on them:

- `pi-runtime-notes.md` — model config and the ollama-cloud sync, subagent
  frontmatter and model rules, the MCP adapter, the corpus servers, TUI probe
  technique, pi-lens cache behaviour.
- `workflow-and-packaging.md` — v-model-agents rows/waves/freeze/pin, the
  `swarm-gate` exit codes and storage, subtree traps, and the retired npm release.
- `CHANGELOG.md` and `NOTICES.md` for what shipped.

## Verify before claiming

`v-model-agents/check.sh`, `code-review-swarm/scripts/selftest.sh [--live]`,
`review-lanes/check.sh`, `review-gate/check.sh` (72 stub cases, no model calls),
`ollama-sync/check.sh`, `ollama-cloud-sync/check.sh` (Python suite + ruff + units;
`scripts/check-package.sh` gates the last on `pytest` being importable).

## ollama-sync wraps the vendored CLI

`ollama-sync/index.ts` is a pi extension (a slash command) that spawns `python3 -m
ollama_cloud_sync` from `ollama-cloud-sync/src`; it does not re-implement the sync or import
from it. The sibling path `../ollama-cloud-sync/src` is the contract — both prefixes ship in
the same package, so it holds for a git tag install. The systemd timer is never
auto-enabled: the one-time `./ollama-cloud-sync/install.sh` links the CLI, writes the 0600
key file and enables the timer, and the README says so.

## Rules

- Standalone tooling gets its OWN repo; this one stays the workflow-discipline repo.
- Agent `.md` files live in `~/.pi/agent/agents`, not here.
- Settings packages point at three prefixes (review-lanes is a script).

## The two TUI packages talk over `pi.events`

`v-model-agents` (producer) and `pi-tui-prompt-box` (consumer) must not import each other.
Channels: `agent-modes:state` (mode payload or `null`), `agent-modes:query` (ask for the
current mode), `agent-modes:display` (`{claimant, drawing}` — the box draws it, so the footer
status steps aside). Contracts: `v-model-agents/modes/README.md` and the fork's `README.md`.

Trap: pi dispatches a lifecycle event by awaiting each extension's handlers **in install
order**, so a claim sent from one extension's `session_start` cannot be seen by an earlier
one in the same dispatch — a deferral inside one handler does not help, because the next
handler has not run yet. Hence the consumer also clears the `agent-modes` status key it
supersedes: pi keeps status keys in one namespace.
