---
description: Write this repo's AGENTS.md — a house digest by default, or Claude-Code-style discovery with `/init claude`
argument-hint: "[house|claude]"
---
Write this repository's `AGENTS.md`.

Style: `${1:-house}` — if that is exactly `claude`, follow **CLAUDE STYLE** below; for
`house`, an empty value, or anything else, follow **HOUSE STYLE**. Pick one spec and follow
it. Do not blend the two.

## Explore first (both styles)

Before writing a word, learn how this repository actually works. The repository root is the
git top level (`git rev-parse --show-toplevel`); write there, not in a subdirectory.

- Build config and scripts: `package.json` (`scripts`), `Cargo.toml`, `pyproject.toml`,
  `Makefile`, `justfile`, `CMakeLists.txt`, `go.mod` — whatever exists.
- How it verifies itself: the test, lint, typecheck and format commands, read from that
  config, from the CI workflow files under `.github/workflows/`, and from the README.
- Entry points and layout: what the main module, package or binary is, and which
  directories hold the real code as opposed to fixtures, generated output or vendored
  copies.
- Any existing `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` or `CLAUDE.MD` — read it in full.

Use real paths, real commands, real file names. A claim you did not read is a claim to
delete, not to soften.

## HOUSE STYLE (default)

Write one `AGENTS.md` at the repository root, about 2 KB. Use these sections in this order,
and drop any that would be empty:

### Read these before changing anything

The one or two documents a newcomer must read first — by name, with a line on what each is
for. If there are none, say what this repo has instead.

### Verify before claiming

The exact commands that prove a change works — build, test, lint, typecheck — with the
working directory when it is not the root. A stranger should be able to copy one line and
know whether the work is good.

### Rules

The conventions this repo actually enforces or depends on: commit and branch naming, where
generated files go, what must not be edited by hand, what a reviewer will reject.

### Traps

The non-obvious things that cost someone an hour: a build that silently does not rebuild, a
test that needs a service running, a path that exists in only one environment, a command
that looks like it worked. Only traps you can point at in a file you read.

## CLAUDE STYLE (`/init claude`)

Write one `AGENTS.md` at the repository root — the same filename as the house style, not
`CLAUDE.md`. Do not impose the house headings. Choose the sections that fit this particular
repo from the evidence you gathered (for example: an overview, build and test commands,
architecture and key files, code conventions, common tasks) and leave out anything you
cannot back with a file you read. Keep it as long as the repo needs to be useful, and no
longer.

## Both styles

- **An existing file is updated, not replaced.** Read it first: keep what is still true, fix
  what has drifted, add what is missing. Never overwrite it wholesale, and never delete a
  section you did not verify is wrong.
- **Write only `AGENTS.md`.** Do not create `projects-memory/`, do not touch an Obsidian
  vault, do not write a second context file.
- **No machine-specific paths.** No `/home/...`, no `/mnt/...`, no usernames, no host names.
  Paths are relative to the repository root.
- **If `edit`/`write` are unavailable in the current mode, say so and stop.** Do not write
  the file through a shell redirect to get around the mode.

When you are done, say which style you used and list the headings you wrote.
