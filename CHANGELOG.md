# Changelog

## [0.3.4] - 2026-12-27

- **The ollama-cloud model sync is now part of the package, reachable as `/ollama-sync`.**
  `ollama-cloud-sync/` (the Python CLI + daily systemd timer that keeps the `ollama-cloud`
  block of `~/.pi/agent/models.json` equal to the models Ollama Cloud serves) is imported as
  a fifth git subtree, and a new `ollama-sync/` extension exposes its `status`, `check` and
  `sync` commands as a slash command: `/ollama-sync [status|check|sync] [--dry-run …]`. The
  bare command is `status` (read-only); `sync` reconciles. The wrapper spawns
  `python3 -m ollama_cloud_sync` from the vendored source and maps the CLI's exit codes
  (0/1/2/3) to info/warning/error notifications.
- **The systemd timer stays a manual one-time step.** The pi package never enables a
  systemd unit: `./ollama-cloud-sync/install.sh` links the CLI to `~/.local/bin`, writes the
  `0600` API-key env file and enables the daily timer. Until it (or a key in the
  environment) is present, `/ollama-sync sync` reports exit 3.
- **Manifest and gate follow.** `package.json` declares `./ollama-sync/index.ts` as the fifth
  extension and ships `ollama-cloud-sync/` (with `.ruff_cache`/`.egg-info` excluded and
  asserted absent by `check-manifest.mjs`). `scripts/check-package.sh` runs
  `ollama-sync/check.sh` and the imported `ollama-cloud-sync/check.sh`, the latter guarded on
  `pytest` being importable so a pytest-less machine skips it instead of failing the
  package gate.
- Selftest: 54 assertions for the wrapper (argv grammar, PYTHONPATH target, exit-code →
  notification mapping, headless stderr, and a real `--version` spawn of the vendored CLI).

## [0.3.3] - 2026-12-26

- **A fresh session starts in `plan`.** Opening pi lands in a mode that writes the plan
  (the `todo` list, plus `docs/**`) and leaves source alone, instead of in the read-only
  `oracle`. Every mode is still one keystroke away (`alt+a`, `Ctrl+1..5`, `/mode <name>`),
  and a resumed session keeps the mode it was in — only a brand-new session takes the
  default. A user who wants the old behaviour sets `"default": "oracle"` in
  `~/.pi/agent/agent-modes.json`; nothing else changes.
- **The change is in the profile, not just the constant.** The first cut of this edited
  only `DEFAULTS` in `index.ts`, which is the fallback for a missing or unreadable
  `config.json` — the shipped profile is `config.json`, and it still said `oracle`, so an
  install saw no difference at all. Both now say `plan`, and the selftest asserts the
  *shipped profile's* `default` separately from the session it produces, so a change that
  lands in the constant and never reaches an install fails instead of passing.
- Docs follow: the mode table in both READMEs marks `plan` as the fresh-session default
  rather than `oracle`, and `repo-init/README.md` no longer tells readers that oracle is
  what a fresh session starts in.
- Selftest: 176 assertions. The blocks that exercise one mode's guard now name that mode
  (`--agent-mode`, as a user would) instead of inheriting whatever the profile defaults to,
  so changing the default cannot silently re-point a dozen unrelated assertions at a
  different mode — which is exactly what happened when this was first attempted.

## [0.3.2] - 2026-12-11

- **`test` swaps the read-only shell for the full one.** The lane exists to run a suite, and an
  allowlist of runner names is always one repository behind: `./gradlew test`, `ctest`,
  `pnpm -r test`, a wrapper that is not a `.sh`, a tool installed for this run. Each miss is a
  hard stop inside the one mode whose whole job is to run things, and 0.3.1's runner work was
  the list growing without the misses stopping. `test` now ships `bash: "all"`, like `build`,
  and its contract says so: the shell is unrestricted because the suite has to run, and not
  changing source through it is the rule the lane keeps.
- **What this costs, stated plainly.** The `build`/`test` pair was the one boundary with a
  structural half on each side: the write scope in the tools and the allowlist in the shell.
  Now it is the write scope plus the contract. A `test` session can redirect into source
  exactly as a `build` session can redirect into a test, so the pair stops being a wall and
  becomes a refusal the model sees plus a review of the diff. Anyone who needs the old
  guarantee should keep `bash: "safe"` in their profile override — the allowlist, 0.3.1's
  runner work included, is untouched and still what `oracle` and `plan` run.
- Docs follow the profile rather than lagging it: the mode table and the "one boundary, two
  lanes" section in both READMEs, the limits section (which named the safe shell as what
  closed the pair), `prompts/test.md` (its no-shell-write and no-install rules were true only
  under the allowlist), and the fallback `DEFAULTS` in `index.ts`, so a missing `config.json`
  no longer lands a `test` session in the old policy.
- Selftest: 174 assertions (was 178). The eight "`test` refuses a shell write" cases are gone
  because the shell no longer refuses them, replaced by four that assert the redirects run and
  one that states the new property of the pair — both lanes keep the unrestricted shell, and
  the scope equality is what is left of the boundary.

## [0.3.1] - 2026-12-09

- **The read-only shell can now run a suite the way a repo runs it.** `bash: "safe"` allowed
  `pytest`, `cargo test` and `npm test` but nothing a real repository usually invokes: no
  `uv run pytest`, no `pnpm --filter api test`, no `cargo nextest run`, no `vitest`/`jest`
  outside a package script, and no wrapper script at all — so a `test` lane could not run
  the suite it exists to run. Added: a runner-unwrapping step (`uv run TOOL` and `npx TOOL`
  are unwrapped to `TOOL`, consuming only the flags those wrappers take before the command,
  so `uv run python -c '…'` still resolves to something the allowlist refuses), `cargo
  nextest run`, bare `vitest` / `jest`, `bun test`, a leading `--filter PKG` on an
  `npm`/`pnpm`/`yarn` script, and the repo's own wrapper — `bash scripts/test.sh` or
  `./scripts/run-lint.sh`, accepted only when the path names a test/spec/check/lint/verify
  word and ends in `.sh`, with chains and redirects excluded from the match.
- The veto list is unchanged and still evaluated on the whole original line, so a redirect,
  an install, `git add`/`commit`/`push`, or an auto-rewriter still refuses the line even
  when the wrapped command would have been allowed.
- Selftest: 178 assertions (was 163), including fifteen for the runner cases — the ten that
  must run, and the eight that must still be refused.

## [0.3.0] - 2026-12-09

- **The forge is gone.** `forge/` (the five skills, four role contracts, the templates, the
  `forge-gate` bin and its two check scripts), the `forge` agent mode with its prompt
  contract, and the three `docs/forge-*.md` design documents are removed, together with
  every reference to them — the manifest's `pi.skills` / `pi.agents` / `bin` / `files`
  entries and two of them from the keyword list, `scripts/check-package.sh`'s two suites,
  the README's repo map and its whole "forge architect workflow" section, `repo-init`'s
  "run it in `build`, `yolo` or `forge`", and the mode table in both READMEs. A breaking
  change for anyone installing the package: the `forge-gate` bin and the forge skills stop
  arriving with it. Consumers pinned at `@v0.2.10` are unaffected, and the material stays
  recoverable from history (`fe07708`, `4e82875`, `5751aa8`).
- **The package is now:** five modes, the two-model review with its gate, `subagent`, lane
  provisioning, the prompt box, `/queue` and `/init`. Nothing in it is spec-intake anymore.
- **The forge-specific selftest block went with it** — the machinery-deny refusals were the
  mode's own behaviour, not the package's. `/mode`'s menu still lists a mode a profile keeps
  outside the cycle, so that case is now asserted with an override-defined mode instead of
  with the shipped `forge` one, and every mode in the cycle is asserted to ship a prompt
  contract (163 assertions).
- Side effect worth naming: `scripts/check-package.sh` no longer runs the role-model probe
  that was failing on any machine without an `anthropic` provider, so `npm run check` is
  green again as shipped.

## [0.2.10] - 2026-12-09

- **`test` mode: the other half of `build`'s boundary.** `build` writes source and may never
  write a test; `test` writes a test and may never write source. The two are the *same list*
  in two places (`build`'s `writeDeny`, `test`'s `writeScope`) and the selftest asserts they
  are equal, so the lanes cannot drift. The shells mirror it: `build` keeps the unrestricted
  shell and no test writes, `test` keeps the test writes and a read-only shell. Why a mode
  and not an instruction: an agent that can edit both sides can always reach green by editing
  whichever side is easier, and a suite that moved to meet its implementation proves nothing.
- **A scope entry may be a glob.** `writeScope`/`writeDeny` entries were path prefixes only,
  which cannot name the common case — a suite colocated with the code it covers. An entry
  containing `*` or `?` is now matched as a glob (a double star spans path segments, a single
  star stays inside one), so `**/*.test.ts`, `**/*_test.*` and `**/test_*` are expressible.
  Plain entries keep prefix semantics, so no existing profile changes meaning. The test
  surface is `tests`, `spec`, `conftest.py`, `pyproject.toml`, `pytest.ini`, `tox.ini`,
  `setup.cfg`, plus those three shapes and `**/*.spec.*` — and `build` denies the colocated
  shapes too now, not only the directories.
- **`forge` leaves the cycle.** The cycle is the ordinary development lanes — `oracle` →
  `plan` → `build` → `test` → `yolo`, `Ctrl+1..5` in that order. `forge` keeps its mode, its
  prompt and its machinery guards, and is reached by name (`/mode forge`, `--agent-mode
  forge`); `/mode` lists it under `other:`. Cycle membership and existence are separate
  facts.
- **Help text derives the mode list** instead of restating it. `/mode`'s and
  `--agent-mode`'s descriptions were hand-written name lists and had already gone stale; they
  are built from the shipped profile now.
- `test` badge colour is `success` — the one mode whose token is unambiguously its own.

## [0.2.9] - 2026-11-30

- **`/init` writes a repo's `AGENTS.md`, in two styles.** One prompt template
  (`repo-init/prompts/init.md`, declared on `pi.prompts`) becomes `/init`, explores the
  repository — build config, test/lint/typecheck commands, CI, entry points, any existing
  context file — and then writes the one file pi loads automatically as context. `/init`
  (or `/init house`) emits the house digest: *Read these before changing anything*,
  *Verify before claiming* with copyable commands, *Rules*, *Traps*. `/init claude` emits
  Claude-Code-style discovery, where the model chooses the sections that fit that repo.
- **Both styles write the same `AGENTS.md`.** The `claude` variant is a content style, not
  a different filename — a `CLAUDE.md` beside the house file would be a second source of
  truth to keep in step, and neither variant touches `projects-memory/` or a vault note.
  The switch is one argument (`argument-hint: "[house|claude]"`, consumed by
  `${1:-house}`); any value other than the exact string `claude` runs the house style, so
  a typo degrades to the default rather than failing.
- **It is a template, not an extension command.** A command handler cannot call tools
  (`ctx.executeTool()` is `ExtensionToolContext`-only; this is why `/queue` carries its
  todo instruction in the message text), so a `/init` command could only dispatch text to
  the model anyway — the template is the whole mechanism, with no executable behavior.
  Both style specs are inline because an install from a git tag keeps the template under
  `~/.pi/agent/git/…/repo-init/prompts/` while the agent runs in the target repo, where a
  companion file cannot be resolved by relative path.
- **It needs a write-capable mode.** The template asks for `edit`/`write`; `oracle` (the
  default on a fresh session) drops both and `plan` scopes writes to `docs/**`, so `/init`
  is refused there. Both READMEs say so, and the template says so rather than writing the
  file through a shell redirect.

## [0.2.8] - 2026-11-29

- **`/queue <task>` — the slash-command form of `Alt+Enter`.** Pi already queues work: a
  follow-up waits for the current task, `followUpMode: "one-at-a-time"` delivers one queued task
  per completion, `Alt+Up` returns queued messages to the editor and `Escape` aborts. The new
  `task-queue` extension adds no queue — it adds a name for writing one down. `/queue <task>`
  while the agent works sends `<task>` as a follow-up, and several calls chain in order.
- **The queued message also asks for a todo item.** "Load the boxes, then drive them" is two
  jobs: the second should appear in the agent's ledger, not only in its queue. The instruction
  rides in the message text rather than being executed by the command, because a command handler
  cannot call a tool — `ctx.executeTool()` exists only on `ExtensionToolContext` (a tool's
  `execute()`), while command handlers get `ExtensionCommandContext`, which has no tool-calling
  API. So the item is created by the model when the follow-up is delivered, which is also why
  it does not sit `pending` in the overlay while it waits.
- **Deliberately not a subsystem.** No list, no ids, no state, no `agent_settled` dispatcher, no
  import from a todo package, and no `expandPromptTemplates` (a task starting with `/` is a task,
  not a command). The selftest asserts that shape: one command, zero tools, zero lifecycle
  handlers, zero session entries, `deliverAs: "followUp"` when busy.

## [0.2.7] - 2026-11-29

- **The remote guard now recognises an MCP server that consolidates its surface.** `MCP_READ_VERBS`
  only saw a verb at the front of the operation name, so a server that names a read by its resource
  and puts the verb last — `pull_request_read`, `issue_read`, `actions_get`, `actions_list` — read as
  a write and was refused in `oracle` and `plan`. A trailing `_get`/`_list`/`_read` now names a read
  as well, and a leading `<server>_` is stripped before the test.
- **That second half fixes a defect older than the consolidation.** The adapter hands the operation
  over as `github_get_pull_request` — the name `mcp({ server: "github" })` lists — so every
  `github_get_*`, `github_list_*` and `github_search_*` call through the namespace proxy was being
  refused as a write in both read-only modes. Reads only worked when the bare operation name was
  passed, which is not the name the model is shown.
- **The write side is unchanged and still fail-closed.** A write names its action in `*_write`,
  `*_create`, `*_trigger`, `*_push`, `*_merge`, `*_delete` or `*_update`, none of which ends in a read
  verb, so a write a server ships tomorrow is refused without anyone editing `index.ts`. The refusal
  sentence now names the consolidated forms too.

## [0.2.6] - 2026-11-28

- **`build` and `forge` no longer share one colour.** Both were `success`, so the badge and the
  prompt box's accent bar could not tell the two working modes apart. The five modes now map to
  five tokens: `oracle` → `accent`, `plan` → `warning`, `build` → `mdListBullet`, `yolo` →
  `error`, `forge` → `customMessageLabel`.
- **The last two borrow content tokens, because a theme is the only palette available.** A mode
  colour has to be a theme token: `Theme.fg()` resolves the name through the active theme and
  throws `Unknown theme color`, and a theme rejects custom keys under `colors`, so a hex value
  or a private token is not an option. pi ships four semantic foreground tokens and this package
  ships five modes, so `build` and `forge` take the two content tokens with the smallest visual
  footprint — markdown list bullets and custom-message labels — and the theme decides the hue.
  In pi's shipped `dark` theme both resolve to violet and read alike; a theme with a wider
  palette separates them. `v-model-agents/modes/README.md` has the recipe for defining the two
  hues as theme variables, and for taking the modes back off those tokens in
  `~/.pi/agent/agent-modes.json` if repainting bullets and labels is unwanted.

## [0.2.5] - 2026-11-28

- **Nothing in the shipped tree points at the author's machine, and an install needs no second
  step.** The fork's README told readers to install the prompt box from a hard-coded path inside
  the author's checkout — a directory that exists on one computer and nowhere else — which is
  exactly the shape 0.2.4 removed from the manifest. It now names the git install and `pi -e`
  for working on the fork.
- **The lane agents need no linking.** `code-review-swarm/scripts/install.sh` and the
  `~/.pi/agent/agents/` symlinks it writes were documented as mandatory, on the grounds that pi
  has no package resource for agent definitions. True of pi, wrong about this bundle: the root
  manifest declares `pi.agents`, `pi-subagent/agents.ts` reads that key out of the manifest at
  its own location, and the two lanes plus the four forge roles come back as *package* agents
  from whatever copy pi installed. `install.sh` is now scoped to its real case — this directory
  installed on its own, without the bundle and without the extension that reads the key — and
  both READMEs say what a symlink in `~/.pi/agent/agents/` outranks.
- `AGENTS.md` keeps its two maintainer references (the npm-release history, the two harness
  notes) by name only, with no absolute path into one machine.

## [0.2.4] - 2026-11-28

- **The prompt box ships in the package, so one install is the whole workspace.**
  `pi-tui-prompt-box/` was the one directory left out of the manifest, consumed instead as a
  second `pi install <path>` entry, so a machine that wanted the mode drawn inside its prompt
  box carried four `pi list` entries pointing into this checkout. The root manifest now
  declares `./pi-tui-prompt-box/src/index.ts` under `pi.extensions` and `files` carries its
  source, licence and README, so
  `pi install git:github.com/adilfaisal01/pi-agents@vX.Y.Z` gives both extensions, the three
  skill roots, `/review`, the two review lane agents and the four forge role contracts, with
  nothing installed by path. `scripts/check-manifest.mjs` already asserts every declared
  extension is in the packed file list, so the fork's absence from a tarball now fails the
  release check instead of surfacing as a missing prompt box after an upgrade.
- **The fork is still a fork.** `pi-tui-prompt-box/` stays outside the `git subtree` set —
  there is no upstream to merge — and `AGENTS.md` now says it ships rather than that it is
  never a release artifact. MIT terms are unchanged: the fork's `LICENSE` and its upstream
  author/repository fields travel in the tarball, and `NOTICES.md` names the source, version
  and copyright.

## [0.2.3] - 2026-11-26

- **The remote is reachable from every mode, on terms each mode states.** All five modes now carry
  `mcp__github` in their tool set, and the safe shell allowlist accepts `gh`'s read subcommands
  (`gh pr view|list|diff|checks`, `gh issue view|list`, `gh run view|list`, `gh api` on a GET) — so a
  PR's diff, an issue's text and a failed run's log are evidence a mode can read instead of
  something it asks the user for. Writing the remote is separate: `oracle` and `plan` declare
  `mcpReadOnly: ["github"]`, and the tool-call guard refuses any operation whose name is not a read
  (`get_`/`list_`/`search_`), on the namespace proxy, on a direct `mcp__github__*` tool, and on an
  `mcp`-gateway target resolved against the live registry — the bare `create_issue` and the
  `github_create_issue` form are the same call as the canonical one. `gh`'s write subcommands and
  `gh api`'s method/field flags are in the destructive list, so a read at the start of a line cannot
  carry a write through behind it. The mode contract and the switch notice state the remote policy
  alongside writes and shell; the selftest covers the allowed and refused command lists, the
  operation guard in each shape, and that the shipped profile declares the policy per mode.

## [0.2.2] - 2026-11-26

- **Distribution moved to a git tag.** `pi install git:github.com/adilfaisal01/pi-agents@vX.Y.Z`
  replaces the registry: the 0.2.1 publish ran every check and then failed on `ENEEDAUTH`, so
  npm has no trusted publisher that will accept this workflow, and a granular token is one more
  credential to rotate. Tags pin a ref, `pi update --extensions` reconciles the checkout without
  moving it, and the package manifest is untouched. `npm:@adilfaisal01/pi-agents` stays at 0.1.1
  and `.github/workflows/publish.yml` is dispatch-only, so a tag no longer produces a red run.
  `README.md` names the clone location (`~/.pi/agent/git/…`) and the fact that a git install puts
  nothing on `PATH`, so `swarm-gate` and `review-lanes` are run from that checkout.

## [0.2.1] - 2026-11-26

- **The forge suites no longer depend on the operator's machine.** `check-gate.sh` pinned its
  fixture's initial branch to `main` (it had relied on `init.defaultBranch`), and
  `check-role-models.sh` now honours `PI_MODEL_CHECK=skip`, so a publish runner whose `pi`
  answers from a registry with no credentials behind it reports a skip instead of four
  failures. Both were green locally and red in CI; the release for 0.2.0 stopped at its
  `prepublishOnly` check and never reached the registry.

## [0.2.0] - 2026-11-26

- **The plan is a todo list, and `build`/`yolo` close it as they go.** `plan` no longer writes a
  `ledger.md`: it records the plan as dated `todo` items (`YYYY-MM-DD · step`, `metadata.added`,
  the check in `description`), and the executing modes mark each item `status: completed` in the
  same turn as the verification it names, with `metadata.done` set. `plan.writeScope` drops
  `ledger.md` and keeps `docs/**` for a durable artifact the list cannot carry; `todo` is now
  listed in every mode's `tools` so the ledger survives a switch.
- **A mode switch now tells the model it happened.** `v-model-agents/modes` used to return a whole
  replacement `systemPrompt` on every run. Pi treats that as a forced prompt: every provider pays a
  full cache miss on each switch, and the projection drops every other system message —
  `toolsRemoved` included — so entering `oracle` silently deleted `edit`/`write` from the schema
  without ever saying so. The contract is now the tagged `<agent-mode>` section, which pi diffs and
  patches in place, and a switch additionally writes one `agent-modes` message naming the write and
  shell policy it just gained or lost, the tools added/removed, and the fact that the model's
  earlier claims about its permissions are superseded (`steer` mid-run, immediate when idle, so no
  turn is bought). Refusals now point at the real cycle key instead of a `Tab` binding that does
  not exist, and `DEFAULTS.cycleKey` no longer disagrees with the shipped `alt+a`. Verified against
  pi 1.6.0: a build→oracle switch persists `sections: [tools, rules, agent-mode]` with
  `toolsRemoved: [edit, write]` rather than a replaced prompt, and a resume that lands in a
  different mode than the transcript last knew announces itself as a restore. Switches are
  serialized, so a slow `pi.setModel` can no longer let an earlier switch's model land after a
  later switch's. `plan`'s contract no longer claims edit/write are removed (they are scoped,
  and its own in-scope writes work).

- **The shinro-forge architect workflow ships with the package** (`forge/`): the `clarify`,
  `spec-authoring`, `decompose`, `forge-review` and `forge-workflow` skills on `pi.skills`, and
  the `architect` / `builder` / `spec-reviewer` / `disposition` role contracts on `pi.agents`.
  A pi session gets the intake workflow without sitting inside a forge
  checkout.
- **The forge's single `reviewer` role is retired on this surface.** A pi-driven forge review is
  now the two-model code-review-swarm, with the new `forge-review` skill bridging its merged
  SEV1–SEV4 table into the sentinel-bounded JSON block `harness/review-task.sh` extracts
  (`SEV1→CRITICAL … SEV4→LOW`, `path:line (symbol) → path:line`, verdict from the SEV1 count).
  Both lanes feed the record and the `disposition` adjudicator, whose input contract now reads
  the merged table. Cost: three model calls per reviewed PR where it used to be one. The forge's
  own `.claude/agents/reviewer.md` is untouched, so the Claude path and the ollama /
  `claude-fresh` / codex backends are unaffected.
- **These are pi renders, not copies.** `ask_user_question` is named literally (the neutral
  render's "the interactive ask tool" has no referent in a pi run without the ask
  extension), and every sentence that claimed a `.claude/hooks/**` gate enforces something
  now says what actually does: the host-side harness floors, the contract's own tool list
  and `write_scope` post-check, and — named as unenforced — the round budget, the
  ask↔record coupling and the Stop floor.
- `spec-authoring`'s stale Gate-B note was corrected to match `decompose` (Gate B is wired,
  `intake.sh analyze`, nine invariants).
- **A fifth agent mode, `forge`** (`v-model-agents/modes`): autonomous task execution alongside
  oracle / plan / build / yolo. Full tools plus a guaranteed `subagent`, unrestricted shell, and a
  `writeDeny` over the machinery trees (`.claude`, `.codex`, `.agents`, `.pi`, `.github`, `.beads`,
  `.harness`, `harness`, `gate`) refused at `tool_call`. Reachable by `Ctrl+5`, cycle, or `/mode`.
  Its prompt contract is the one place a standing rule changes, and narrowly: in a forge checkout
  with an active bead it commits and pushes the **task branch** without asking (a human merges);
  everywhere else it presents the diff and waits. Review follows the same split — the harness owns
  it in a forge checkout, the two-model swarm runs automatically anywhere else. Selftest grew from
  38 to 52 assertions. Design and decisions: `docs/forge-mode-plan.md`.
- **The branch is reviewed before the PR exists, and the review is posted.** The original forge ran its
  reviewer after `gh pr create` and fire-and-forgot the result; here the whole-branch two-lane review is
  recorded first (`forge-gate review <spec> --branch`), `finish` refuses while the branch review is
  missing or has open SEV1/SEV2, and only then does the PR open — with the review in the PR body, posted
  again as a `gh pr comment`, and recorded as a `review-posted` row. `review --branch --post` re-posts
  after a fix, and refuses rather than skipping silently when no PR exists yet. One renderer
  (`render_review`) feeds the body, the comment and `report`, so the three cannot drift.
  `check-gate.sh`: 52 → 63 fixtures, including an end-to-end `finish` against a bare remote with a
  stubbed `gh` that asserts the PR is created, the review is posted, the posting is recorded, and the
  pushed branch carries the `audit:` commit.
- **`forge-gate complete` verifies evidence instead of trusting its name.** `analyze` proves only that
  an `sc_evidence` path is well-formed and in scope; until now nothing checked the file existed, so a
  spec could name evidence the build never created and the task still completed. `complete` now reads
  each path out of the task commit and refuses `missing-from-tree` (absent from the commit's tree —
  present in the worktree is not enough), a symlink in place of a file, `evidence-content-mismatch`
  (a `must_match` ERE the committed blob does not satisfy) and `evidence-content-forbidden` (a
  `must_not_match` it does). An entry with neither pattern still completes and the trail records
  `evidence-existence-only`, so "present but unverified" is a recorded state rather than an implied
  one. `check-gate.sh`: 46 → 52 fixtures.
- **Worktree isolation per task, in any repo.** `forge-gate claim` now creates two worktrees beside
  the checkout — `<repo>.forge/<slug>/` on `forge/<slug>` (the integration branch, i.e. the PR) and
  `<repo>.forge/<slug>/<T00N>/` on `forge/<slug>-<T00N>` (where the builder works) — so the forge
  harness's rule, "the shared checkout is never modified directly", holds without the harness.
  `build` executes the `dod_tests` in the task worktree; `complete` fast-forwards the integration
  branch onto the task branch (and refuses if it moved since the claim); `finish` copies
  `specs/NNN-<slug>/` onto the branch as a gate-authored `audit:` commit, so the PR carries the spec
  and the trail; new `forge-gate clean [--force]` removes the worktrees and refuses a dirty one. The
  task branch is `forge/<slug>-<T00N>` and not `forge/<slug>/<T00N>` because git refuses a ref under a
  name that is already a branch. `check-gate.sh` grew to 46 fixtures: the worktrees exist where the
  claim says, the checkout stays on its own branch, a dirty worktree blocks `clean`, and `complete`
  refuses a commit that is not on the task branch.
- **`forge` mode now runs the intake pipeline, and `forge-gate` is its deterministic tier.** The
  mode's contract is no longer "state the change set and work" outside a harness checkout — it is
  `objective → spec → Gate A (human) → numbered tasks → build each → review each → PR`, which is the
  traceability the forge exists for. New in `forge/`: `templates/spec-template.md` (the pi render of
  the spec + Task-Breakdown schema, nine invariants, normative) and `bin/forge-gate`
  (`start · analyze · ratify · claim · build · review · complete · finish · report`, python3 stdlib,
  no model, no network). The properties that carry the regulatory argument: `ratify` requires a TTY on
  stdin **and** stdout, so an agent cannot produce the Gate-A row; `build` executes each task's
  `dod_tests` selectors and records the exit code, so "green" is something the gate ran, not something
  an agent said; `complete` refuses an unreviewed task, a latest review with open SEV1/SEV2, or a
  commit that escaped the task's declared `scope` (its own `specs/NNN-<slug>/` audit paths exempt).
  Commits are allowed only on a `forge/<slug>` branch, only after `ratify` + `analyze`, and push/PR
  only via `forge-gate finish`. `forge/check-gate.sh` adds 36 adversarial fixtures (one per invariant,
  plus every refusal) as a seventh `npm run check` suite. Deferred, stated in the plan: a per-dispatch
  `scope` on `subagent` (LOCAL 7) — the gate enforces scope at completion today.
- **A `subagent-models.json` template** (`forge/subagent-models.example.json`): a
  cross-provider map for the four dispatched forge roles, plus `forge/check-role-models.sh` — a
  sixth `npm run check` suite, no model call, `skip` rather than failure where `pi` is absent. It
  asserts three things: the sample's keys are exactly the shipped roles (a map key that matches no
  agent is **silently ignored**, so a misspelled or retired role looks like a pin and does
  nothing), no `forge/agents/*.md` carries a `model:` line (the agents stay model-free, so
  `pi update` cannot clobber a pin the user owns), and every sample id resolves in this install.
  The sample is itself inert — discovery reads `subagent-models.json`, never `*.example.json`.
- **A role→model map for the subagent tool** (`pi-subagent`, LOCAL 6): `subagent-models.json`,
  keyed by agent name, in two layers — user (`~/.pi/agent/`) and project (nearest
  `<dir>/.pi/subagent-models.json`, walking up from the child's cwd). Precedence: project map →
  user map → the agent's own `model:` frontmatter → the dispatching session's model. Applied in
  `discoverAgents`, and each agent reports `modelSource`, so discovery, tests and a check script
  all see the model that will be used. This is what lets the forge's roles run on different
  models without editing installed agent files (which `pi update` replaces). Selftest: 38
  assertions, 9 of them new.

## [0.1.1] - 2026-11-18

- **Publishing moved to GitHub Actions.** `.github/workflows/publish.yml` publishes on a
  `v*` tag push, using OIDC trusted publishing when the `NPM_TOKEN` secret is unset and a
  granular token when it is set. Actions are pinned to commit SHAs; the job refuses a tag
  that disagrees with `package.json` and skips a version already on the registry.
- **The model-pin check no longer requires a model registry.** `code-review-swarm`'s
  selftest reports each lane's pin as `skip` on a runner without `pi`, instead of failing —
  a skip, not a pass, so a real typo still fails. `pi` is now required only for `--live`.
- Publishing the package now runs the full check first (`prepublishOnly` →
  `scripts/check-package.sh`): manifest, packed tarball, and all five suites.

## [0.1.0] - 2026-11-18

First published version, as one package holding the five tools that used to be separate
repositories.

- **Agent modes** (`v-model-agents/modes`): `oracle` / `plan` / `build` / `yolo`, each with
  its own tool set, shell policy, write scope and prompt contract. Ships no model ids; set
  them in `~/.pi/agent/agent-modes.json`.
- **Code review swarm** (`code-review-swarm`): two lanes on two models, one SEV1–SEV4
  table, `/review` template, per-lane checkouts via `review-lanes`.
- **Subagent tool** (`pi-subagent`): isolated child `pi` processes with per-agent model
  pins, a write-scope post-check, and — new in this release — `pi.agents` in the package
  manifest, so one package can ship an extension and its agent definitions.
- **Review gate** (`review-gate`): `swarm-gate` turns the two lanes into an exit code, with
  a loop guard and a round budget. 72 stub-lane cases, no model calls.
- **Lane provisioning** (`review-lanes`): a worktree at a commit, plus an assertion that the
  package resolved from inside it.

`swarm-gate` and `review-lanes` are installed as `bin` entries. Both need `python3` (the
gate) or `git` (the lanes), and bash.
