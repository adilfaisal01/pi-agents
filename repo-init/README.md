# repo-init — `/init`, write a repo's `AGENTS.md`

`/init` gives a repository the one piece of context pi reads automatically: an
`AGENTS.md` at its root. It explores the repo first — build config, test and lint
commands, CI, entry points, any existing context file — and then writes the file from
what it actually read.

```text
/init                  # the house digest (same as /init house)
/init house            # the house digest, explicitly
/init claude           # Claude-Code-style discovery
```

## Two styles, one file

| invocation | sections | file |
| --- | --- | --- |
| `/init`, `/init house` | fixed house sections: *Read these before changing anything*, *Verify before claiming*, *Rules*, *Traps* | `AGENTS.md` |
| `/init claude` | the model chooses the sections that fit the repo (overview, build/test commands, architecture, conventions, tasks) | `AGENTS.md` |

Both write the **same** `AGENTS.md` at the git top level. Neither writes `CLAUDE.md`, a
`projects-memory/` store, or an Obsidian vault entry — the template's scope is the one
file that pi loads as context.

The switch is the template's first argument, declared in its frontmatter as
`argument-hint: "[house|claude]"` and consumed by `${1:-house}`. `/init` with no argument,
an empty argument, or any value other than `claude` (a typo, say) runs the house style;
only the exact string `claude` selects the other spec.

## What it deliberately is not

- **Not an extension command.** It is a pi *prompt template*:
  `prompts/init.md` becomes `/init`, and pi expands it into a user message before the
  text enters the agent. No executable behavior, no TUI, no state.
- **Not a second context file.** The point of `AGENTS.md` is that pi loads it without
  being asked; a `CLAUDE.md` beside it would be a second source of truth to keep in
  step.
- **Not a memory writer.** It does not create the per-project `MEMORY.md` or a vault
  note. Those are durable stores with their own conventions; this writes repo context
  only.

## Behaviour worth knowing

- **It needs a write-capable mode.** The template asks the agent to use `edit`/`write`.
  `oracle` — the default on a fresh session — drops both tools, and `plan` scopes writes
  to `docs/**`, so `/init` is refused there. Run it in `build`, `yolo` or `forge`.
- **An existing `AGENTS.md` is updated, not replaced.** The template reads it first and
  keeps what is still true. Re-running `/init` after a refactor is the intended way to
  refresh it.
- **Content is model-generated, so it is only as good as the reading.** The template
  demands real paths and real commands and forbids inventing sections, but it cannot
  mechanically prove a claim; review the diff the first few times you run it in a repo
  you care about.
- **The specs are inline.** A template installed from a git tag lives under
  `~/.pi/agent/git/.../repo-init/prompts/`, while the agent runs in whatever repo you
  invoked it from, so a companion style file could not be resolved by relative path.
  Both specs live in `init.md`.

## Install

It ships with the package; nothing to add:

```bash
pi install git:github.com/adilfaisal01/pi-agents@v0.2.10
```

Run `/reload` after installing or editing the template in an active session. The
manifest declares `repo-init/prompts` under `pi.prompts`, so `scripts/check-manifest.mjs`
fails the release if the template is missing from the tarball.

## Verify

There is no selftest here: the resource is one Markdown file with no executable
behaviour. `scripts/check-manifest.mjs` proves it is declared and packed;
`scripts/check-package.sh` runs that check with the rest of the release gate.

To try it end to end, install the checkout, `/reload`, switch to a write-capable mode,
and run `/init` in a scratch repository.
