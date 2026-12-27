#!/usr/bin/env node
// selftest.mjs — exercise the mode guard against the real extension, no pi required.
//
//   node selftest.mjs
//
// Implements just enough of the ExtensionAPI to drive session_start / tool_call /
// tool_result, then asserts the behaviour the docs promise. Node >= 23 runs the .ts
// entry directly (type stripping), so there is no build step and no test framework.

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Load the profile from THIS checkout, not from a live ~/.pi/agent install.
process.env.PI_AGENT_MODES_DIR = HERE;
// Hermetic: the profile also merges ~/.pi/agent/agent-modes.json, so a real user config
// on this machine would leak into the assertions (a model set for every project makes
// "no model configured" false). Point HOME at a throwaway directory before any read.
const fakeHome = mkdtempSync(path.join(tmpdir(), "agent-modes-home-"));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ok    ${name}`);
	} else {
		failures += 1;
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	}
};

// --- harness ---------------------------------------------------------------
function makePi(state) {
	const handlers = new Map();
	const shortcuts = new Map();
	const commands = new Map();
	// pi.events: the shared bus other extensions listen on; recorded so the test can read what
	// this extension published, and can play the other side of a query.
	const busHandlers = new Map();
	const events = {
		on: (channel, fn) => {
			const list = busHandlers.get(channel) ?? [];
			list.push(fn);
			busHandlers.set(channel, list);
			return () => {};
		},
		emit: (channel, data) => {
			(state.bus ??= []).push({ channel, data });
			for (const fn of busHandlers.get(channel) ?? []) fn(data);
		},
	};
	const pi = {
		events,
		on: (name, fn) => handlers.set(name, fn),
		registerFlag() {},
		registerCommand: (name, def) => commands.set(name, def),
		registerShortcut: (key, def) => shortcuts.set(key, def),
		getFlag: () => state.flag ?? "",
		getActiveTools: () => [...state.active],
		// The live registry, as the adapter registers it: one namespace proxy per server
		// plus the direct tool names the `mcp` gateway resolves a bare operation against.
		getAllTools: () => [...(state.allTools ?? [])].map((name) => ({ name })),
		setActiveTools: (tools) => {
			state.active = [...tools];
		},
		setModel: async (model) => {
			state.model = model.id;
			return true;
		},
		appendEntry: (type, data) => state.entries.push({ type, data }),
		sendMessage: (message, options) => state.messages.push({ ...message, options }),
	};
	const ctx = {
		hasUI: true,
		isIdle: () => state.idle !== false,
		sessionManager: {
			getEntries: () => state.sessionEntries,
			// Mirrors pi's projection: message entries become their message, custom
			// messages become role "custom". The distinction matters — the restore
			// notice must not count this extension's own notices as conversation.
			buildSessionProjection: () => ({
				messages: state.sessionEntries.flatMap((e) => {
					if (e.type === "message") return [e.message];
					if (e.type === "custom_message") {
						return [{ role: "custom", customType: e.customType, content: e.content }];
					}
					return [];
				}),
			}),
		},
		model: { id: "start-model" },
		modelRegistry: {
			find: (_provider, id) => (id.startsWith("missing") ? undefined : { id, provider: "test" }),
			getAvailable: () => [],
		},
		ui: {
			setStatus: (key, text) => (state.statuses ??= []).push({ key, text }),
			notify: (msg, level) => state.toasts.push({ msg, level }),
			theme: { fg: (_c, s) => s },
			select: async () => undefined,
		},
	};
	return { pi, ctx, handlers, shortcuts, events, commands };
}

// A throwaway git repo so the drift audit has a real tree to snapshot.
function makeRepo() {
	const dir = mkdtempSync(path.join(tmpdir(), "agent-modes-"));
	const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
	git("init", "-q", ".");
	git("config", "user.email", "t@invalid");
	git("config", "user.name", "t");
	git("config", "commit.gpgsign", "false");
	mkdirSync(path.join(dir, "tests"), { recursive: true });
	mkdirSync(path.join(dir, "src"), { recursive: true });
	mkdirSync(path.join(dir, "docs"), { recursive: true });
	mkdirSync(path.join(dir, "harness"), { recursive: true });
	mkdirSync(path.join(dir, ".claude", "hooks"), { recursive: true });
	writeFileSync(path.join(dir, "harness", "run-task.sh"), "#!/usr/bin/env bash\nexit 0\n");
	writeFileSync(path.join(dir, ".claude", "hooks", "deny.sh"), "#!/usr/bin/env bash\nexit 0\n");
	writeFileSync(path.join(dir, "src", "app.py"), "value = 1\n");
	// A colocated test is the case a directory-only scope cannot name, so the fixture has
	// to carry one: `**/*.test.*` is what reaches it.
	writeFileSync(path.join(dir, "src", "app.test.ts"), "test('app', () => {});\n");
	writeFileSync(path.join(dir, "tests", "test_app.py"), "def test_x():\n    assert True\n");
	mkdirSync(path.join(dir, "spec"), { recursive: true });
	writeFileSync(path.join(dir, "spec", "app_spec.rb"), "describe 'app' do end\n");
	writeFileSync(path.join(dir, "docs", "ledger.md"), "# ledger\n");
	writeFileSync(path.join(dir, "pyproject.toml"), "[tool.pytest.ini_options]\naddopts = \"\"\n");
	git("add", "-A");
	git("commit", "-qm", "init");
	return { dir, git };
}

const repo = makeRepo();
const startCwd = process.cwd();
process.chdir(repo.dir);

const state = {
	flag: "",
	idle: true,
	active: ["read", "bash", "edit", "write", "grep", "find", "ls", "memory_search", "mcp", "todo"],
	allTools: [
		"mcp__github",
		"mcp__github__create_issue",
		"mcp__github__get_pull_request",
		"mcp__github__merge_pull_request",
		"mcp__github__search_issues",
		"mcp__vault__vault_read",
	],
	model: undefined,
	entries: [],
	messages: [],
	toasts: [],
	sessionEntries: [],
	bus: [],
	statuses: [],
};
const { pi, ctx, handlers, shortcuts, events, commands } = makePi(state);
const ext = await import(path.join(HERE, "index.ts"));
ext.default(pi);

// --- scenarios -------------------------------------------------------------
console.log("agent-modes selftest");

/**
 * Start a fresh session already in `mode`. A brand-new session lands in the shipped
 * default (`plan`), so a block that is about one mode's guard has to say which mode it
 * means instead of inheriting whatever the profile happens to default to. `--agent-mode`
 * is a door a user has too; the block that tests the flag itself is further down and
 * keeps using `state.flag` directly.
 */
async function freshSessionIn(mode) {
	state.flag = mode;
	await handlers.get("session_start")({}, ctx);
	await tick();
	state.flag = "";
}

await handlers.get("session_start")({}, ctx);
await tick(); // session_start fires setMode without awaiting it
ok(
	"fresh session enters the shipped default (plan)",
	state.entries.at(-1)?.data?.mode === "plan",
	JSON.stringify(state.entries.map((e) => e.data?.mode)),
);
// plan is a write mode: edit/write stay in the schema and `writeScope` is what confines
// them. Asserted here so the default cannot silently become an oracle-shaped session.
ok(
	"a fresh plan session keeps the write tools",
	state.active.includes("edit") && state.active.includes("write"),
	JSON.stringify(state.active),
);
ok(
	"no model configured leaves the session model alone",
	state.model === undefined,
	`model=${state.model}`,
);
// A brand-new session has nothing to supersede, so entering the mode says nothing in the
// conversation — the notice is for a switch, not for a start.
ok("a fresh session says nothing in the conversation", state.messages.length === 0, JSON.stringify(state.messages));
// The rest of this block is about oracle's tool set, so switch to it explicitly rather
// than relying on whichever mode the profile happens to default to. A shortcut fires
// `setMode` without awaiting it, hence the tick.
await shortcuts.get("ctrl+1").handler(ctx); // oracle
await tick();
ok("oracle has no write tools", !state.active.includes("edit") && !state.active.includes("write"));
ok("oracle keeps read-only extensions", state.active.includes("memory_search") && state.active.includes("read"));

// A prompt box cannot read this extension's state, so the mode is published on pi.events.
const published = state.bus.filter((e) => e.channel === "agent-modes:state").at(-1)?.data;
ok(
	"a switch publishes the mode on the bus",
	published?.name === "oracle" && published?.color === "accent",
	JSON.stringify(published),
);
ok(
	"the published badge and label are the mode's own",
	published?.badge?.includes("oracle") && published?.label === "oracle",
	JSON.stringify(published),
);
state.bus.length = 0;
events.emit("agent-modes:query", undefined);
const answer = state.bus.filter((e) => e.channel === "agent-modes:state").at(-1)?.data;
ok("a query is answered with the current mode", answer?.name === "oracle", JSON.stringify(answer));

// The contract is a system-prompt SECTION, so pi can diff it and patch only that
// section on a switch, keeping the model's cached prefix and pi's own tool-change
// declarations. Returning a forced `systemPrompt` would replace the whole prompt
// for the run and drop every other system message, `toolsRemoved` included.
const startEvent = () => ({
	event: { systemPrompt: "base", systemPromptOptions: { sections: { preamble: "base" } } },
});
const firstRun = startEvent();
const forced = await handlers.get("before_agent_start")(firstRun.event, ctx);
ok("before_agent_start does not force a whole prompt", forced === undefined, JSON.stringify(forced));
const contract = firstRun.event.systemPromptOptions.sections["agent-mode"];
ok("the mode contract is a tagged section", typeof contract === "string", JSON.stringify(firstRun.event.systemPromptOptions.sections));
ok("the section states the write policy", String(contract).includes("read-only toward the repo"), String(contract));
ok("the section states the shell policy", String(contract).includes("allowlist"), String(contract));
ok(
	"the section states the remote policy",
	String(contract).includes("Remote: read-only on github"),
	String(contract),
);
ok("the section leaves pi's own sections alone", firstRun.event.systemPromptOptions.sections.preamble === "base");

// Overrides layer over the shipped profile, so a user never edits inside the package.
const overrideFile = path.join(repo.dir, "agent-modes.override.json");
writeFileSync(
	overrideFile,
	JSON.stringify({ modes: { oracle: { model: "vendor/thing" }, build: { writeDeny: ["only_this"] } } }),
);
process.env.PI_AGENT_MODES_CONFIG = overrideFile;
await freshSessionIn("oracle");
ok("an override file supplies a model", state.model === "thing", `model=${state.model}`);

writeFileSync(overrideFile, JSON.stringify({ modes: { oracle: { model: "missing-model" } } }));
state.toasts.length = 0;
await freshSessionIn("oracle");
ok(
	"an unknown model warns instead of failing the switch",
	state.toasts.some((t) => t.level === "warning") && state.entries.at(-1)?.data?.mode === "oracle",
	JSON.stringify(state.toasts),
);

delete process.env.PI_AGENT_MODES_CONFIG;
await freshSessionIn("oracle");

const call = (toolName, input, toolCallId = "c1") => handlers.get("tool_call")({ toolName, input, toolCallId });

// A patch to one key must not erase the rest of that mode's shipped profile.
writeFileSync(overrideFile, JSON.stringify({ modes: { build: { writeDeny: ["only_this"] } } }));
process.env.PI_AGENT_MODES_CONFIG = overrideFile;
await handlers.get("session_start")({}, ctx);
await tick();
await shortcuts.get("ctrl+3").handler(ctx); // build
await tick();
ok(
	"a partial override keeps the rest of the mode's profile",
	state.active.includes("edit") && state.active.includes("write"),
	JSON.stringify(state.active),
);
ok("a replaced writeDeny no longer blocks the old paths", (await call("write", { path: "tests/test_app.py", content: "x" })) === undefined);
delete process.env.PI_AGENT_MODES_CONFIG;
await freshSessionIn("oracle");

let r = await call("write", { path: "src/app.py", content: "x" });
ok("oracle refuses a write", r?.block === true);
ok("oracle refusal names the mode", String(r?.reason).includes("[oracle]"), String(r?.reason));
ok(
	"the refusal points at the real cycle key, not Tab",
	String(r?.reason).includes("alt+a"),
	String(r?.reason),
);

// Switching is enforced by the harness, but the MODEL has to be told: a notice
// lands in the conversation naming the permissions it just gained or lost.
state.messages.length = 0;
await shortcuts.get("ctrl+3").handler(ctx); // build
await tick();
const toBuild = state.messages.at(-1);
ok("a switch announces itself in the conversation", toBuild?.customType === "agent-modes", JSON.stringify(state.messages));
ok("the notice names both modes", String(toBuild?.content).includes("`oracle` → `build`"), String(toBuild?.content));
ok("the notice lists the tools that came back", String(toBuild?.content).includes("Tools added: edit"), String(toBuild?.content));
ok(
	"an idle switch persists at once and buys no turn",
	toBuild?.options?.deliverAs === undefined && toBuild?.options?.triggerTurn === undefined,
	JSON.stringify(toBuild?.options),
);

state.idle = false;
state.messages.length = 0;
await shortcuts.get("ctrl+1").handler(ctx); // back to oracle, mid-run
await tick();
const toOracle = state.messages.at(-1);
ok(
	"a mid-run switch steers instead of waiting for a prompt",
	toOracle?.options?.deliverAs === "steer",
	JSON.stringify(toOracle?.options),
);
ok("the notice names the tools that went away", String(toOracle?.content).includes("Tools removed: edit, write"), String(toOracle?.content));
ok("the notice supersedes earlier claims", String(toOracle?.content).includes("supersedes"), String(toOracle?.content));
ok(
	"the notice says the write permission is gone",
	String(toOracle?.content).includes("Writes: none"),
	String(toOracle?.content),
);
ok(
	"the notice says the remote became read-only",
	String(toOracle?.content).includes("Remote: read-only on github"),
	String(toOracle?.content),
);
state.idle = true;
state.messages.length = 0;

// Key repeats arrive as one stdin chunk and pi dispatches each sequence synchronously,
// so two presses must land in the same tick and still advance two steps. Reading
// `current` here would alias both onto the same mode, because the queued switch has not
// updated it yet.
state.messages.length = 0;
await shortcuts.get("ctrl+3").handler(ctx); // build
await tick();
shortcuts.get("alt+a").handler(ctx); // → test, synchronous burst
shortcuts.get("alt+a").handler(ctx); // → yolo
await tick();
ok(
	"two coalesced presses advance two steps",
	state.entries.at(-1)?.data?.mode === "yolo",
	JSON.stringify(state.entries.map((e) => e.data?.mode)),
);
const republished = state.bus.filter((e) => e.channel === "agent-modes:state").at(-1)?.data;
ok("every switch republishes the mode", republished?.name === "yolo", JSON.stringify(republished));
await shortcuts.get("ctrl+1").handler(ctx); // back to oracle
await tick();
state.messages.length = 0;

await shortcuts.get("ctrl+2").handler(ctx); // plan
await tick();
r = await call("write", { path: "src/app.py", content: "x" });
ok("plan refuses a write outside its scope", r?.block === true);
ok("plan scope refusal names the allowed paths", String(r?.reason).includes("docs"), String(r?.reason));
r = await call("write", { path: "docs/note.md", content: "# note\n" });
ok("plan writes inside its scope", r === undefined);
// The plan itself is the todo list; a file ledger is no longer part of the contract.
r = await call("write", { path: "ledger.md", content: "# ledger\n" });
ok("plan refuses the retired file ledger at the repo root", r?.block === true, String(r?.reason ?? ""));
r = await call("write", { path: "/etc/passwd", content: "x" });
ok("plan refuses an absolute path outside the tree", r?.block === true);

await shortcuts.get("ctrl+3").handler(ctx); // build
await tick();
r = await call("write", { path: "src/app.py", content: "value = 2\n" });
ok("build writes source", r === undefined);
for (const locked of ["tests/test_app.py", "pyproject.toml", "conftest.py"]) {
	r = await call("write", { path: locked, content: "x" });
	ok(`build refuses the frozen surface: ${locked}`, r?.block === true, String(r?.reason ?? ""));
}
r = await call("edit", { path: "tests/nested/test_deep.py", oldText: "a", newText: "b" });
ok("build refuses a new test file under a subdirectory", r?.block === true);
// The glob half of the surface: a colocated test is a test wherever it sits.
for (const colocated of ["src/app.test.ts", "pkg/loop_test.go", "src/test_helpers.py"]) {
	r = await call("write", { path: colocated, content: "x" });
	ok(`build refuses the colocated shape: ${colocated}`, r?.block === true, String(r?.reason ?? ""));
}
r = await call("write", { path: "src/app.ts", content: "// source\n" });
ok("build still writes ordinary source beside a tested file", r === undefined, String(r?.reason ?? ""));
// The remote guard is per mode: the same call oracle refuses is a build write.
ok("build carries the github proxy", state.active.includes("mcp__github"), JSON.stringify(state.active));
r = await call("mcp__github", { tool: "merge_pull_request", args: { pull_number: 12 } });
ok("build writes the remote", r === undefined, String(r?.reason ?? ""));

// --- test mode: the same boundary, seen from the other side -----------------
await shortcuts.get("ctrl+4").handler(ctx); // test
await tick();
ok("ctrl+4 reaches test mode", state.entries.at(-1)?.data?.mode === "test");
ok(
	"test keeps the write tools",
	state.active.includes("edit") && state.active.includes("write"),
	JSON.stringify(state.active),
);
for (const writable of ["tests/test_app.py", "src/app.test.ts", "pkg/deep/x_test.go", "spec/app_spec.rb", "conftest.py", "pyproject.toml"]) {
	r = await call("write", { path: writable, content: "def test_y():\n    assert True\n" });
	ok(`test writes the test surface: ${writable}`, r === undefined, String(r?.reason ?? ""));
}
for (const source of ["src/app.py", "src/app.ts", "README.md"]) {
	r = await call("write", { path: source, content: "x" });
	ok(`test refuses source: ${source}`, r?.block === true, String(r?.reason ?? ""));
}
r = await call("edit", { path: "src/app.py", oldText: "value = 2", newText: "value = 3" });
ok("test cannot edit source", r?.block === true, String(r?.reason ?? ""));
ok(
	"the scope refusal names the test surface",
	String(r?.reason).includes("tests") && String(r?.reason).includes(".test."),
	String(r?.reason),
);
// The shell is the OTHER half of the pair, and since 0.3.2 it is no longer the enforcing
// half: `test` runs the unrestricted shell so it can invoke a suite the way the repo does.
// What still holds here is the write-tool boundary asserted above; the redirects the
// allowlist used to refuse now run, and the contract is what says not to use them.
r = await call("bash", { command: "pytest tests/ -q" });
ok("test runs the suite", r === undefined, String(r?.reason ?? ""));
// …and it runs it the way the repo actually does, not only as a bare `pytest`: the runner is
// frequently named by the package manager or wrapped in the repo's own script.
for (const cmd of [
	"uv run pytest -q",
	"uv run --extra dev python -m pytest -q",
	"uv run ruff check .",
	"npx vitest run",
	"bun test",
	"pnpm --filter api test",
	"npm run test:unit",
	"cargo nextest run",
	"bash scripts/test.sh",
	"./scripts/run-lint.sh --changed",
]) {
	r = await call("bash", { command: cmd });
	ok(`test runs the suite through its own runner: ${cmd}`, r === undefined, String(r?.reason ?? ""));
}
for (const cmd of [
	"echo x > src/app.py",
	"git commit -am wip",
	"uv run python -c 'open(\"src/app.py\",\"w\")'",
	"bash -c 'cat > src/app.py'",
]) {
	r = await call("bash", { command: cmd });
	ok(`test's shell is unrestricted, so it runs: ${cmd}`, r === undefined, String(r?.reason ?? ""));
}
r = await call("mcp__github", { tool: "get_pull_request", args: { pull_number: 12 } });
ok("test reads the remote", r === undefined, String(r?.reason ?? ""));

// Single star vs double star, on a throwaway scope: `*` stays inside one segment, the double
// form spans them. The shipped surface only exercises the double-star case, so this is where
// the difference is asserted.
const globOverride = path.join(repo.dir, "agent-modes.glob.json");
writeFileSync(globOverride, JSON.stringify({ modes: { test: { writeScope: ["src/*.ts"] } } }));
process.env.PI_AGENT_MODES_CONFIG = globOverride;
await handlers.get("session_start")({}, ctx);
await tick();
await shortcuts.get("ctrl+4").handler(ctx); // test
await tick();
ok(
	"a single star reaches its own segment",
	(await call("write", { path: "src/x.ts", content: "x" })) === undefined,
);
r = await call("write", { path: "src/deep/x.ts", content: "x" });
ok("a single star does not cross a segment", r?.block === true, String(r?.reason ?? ""));
delete process.env.PI_AGENT_MODES_CONFIG;

// Bash policy on the oracle-mode profile.
await shortcuts.get("ctrl+1").handler(ctx); // oracle
await tick();
const allowed = [
	"rg -n value src/",
	"git log --oneline -3",
	"pytest tests/",
	"make test",
	"ruff check src/",
	"black --check .",
	// The remote on its read side: the CLI and the GET form of the API.
	"gh pr view 12",
	"gh pr diff 12",
	"gh pr checks 12",
	"gh issue list --state open",
	"gh run view 99 --log-failed",
	"gh api repos/o/r/pulls/12",
	"gh auth status",
];
const refused = [
	"rm -rf src",
	"echo x > src/new.py",
	"cat a >> b",
	"git commit -am wip",
	"pip install numpy",
	"black .",
	"pytest --snapshot-update",
	"python3 scripts/gen_base.py",
	// The remote on its write side, including the chained form: a read at the start of
	// the line must not carry a write through behind it.
	"gh pr merge 12",
	"gh pr comment 12 --body hi",
	"gh issue close 12",
	"gh release create v1",
	"gh repo clone owner/repo",
	"gh api -X POST repos/o/r/issues",
	"gh api repos/o/r/issues --field title=x",
	"gh pr list && gh pr merge 12",
];
for (const cmd of allowed) {
	r = await call("bash", { command: cmd });
	ok(`allows: ${cmd}`, r === undefined, String(r?.reason ?? ""));
}
for (const cmd of refused) {
	r = await call("bash", { command: cmd });
	ok(`refuses: ${cmd}`, r?.block === true);
}

// --- the remote: readable in every mode, writable only where the mode allows --
// The adapter exposes one namespace proxy per server, so the operation name is what
// separates a PR's diff from a merge. Oracle declares github read-only.
for (const proxy of ["mcp__github"]) {
	r = await call(proxy, { tool: "get_pull_request", args: { pull_number: 12 } });
	ok(`oracle reads the remote: ${proxy} get_*`, r === undefined, String(r?.reason ?? ""));
	r = await call(proxy, { tool: "search_issues", args: { query: "is:open" } });
	ok(`oracle reads the remote: ${proxy} search_*`, r === undefined, String(r?.reason ?? ""));
	r = await call(proxy, { tool: "merge_pull_request", args: { pull_number: 12 } });
	ok(`oracle refuses ${proxy} merge_*`, r?.block === true, String(r?.reason ?? ""));
	ok("the remote refusal is not the frozen-test wording", !String(r?.reason).includes("frozen test surface"));
}
// A new write tool the regex has never seen is refused too: fail-closed, not
// grandfathered in.
r = await call("mcp__github", { tool: "upload_artifact", args: {} });
ok("oracle refuses an operation no read verb names", r?.block === true, String(r?.reason ?? ""));
// The direct-tool shape and the gateway's bare-name shape are the same call, so both
// are gated against the registry.
r = await call("mcp__github__create_issue", { owner: "o", repo: "r", title: "t" });
ok("oracle refuses a direct github write tool", r?.block === true, String(r?.reason ?? ""));
r = await call("mcp__github__get_pull_request", { pull_number: 12 });
ok("oracle allows a direct github read tool", r === undefined, String(r?.reason ?? ""));
r = await call("mcp", { tool: "create_issue", args: { owner: "o", repo: "r", title: "t" } });
ok("oracle refuses a bare gateway write target", r?.block === true, String(r?.reason ?? ""));
r = await call("mcp", { tool: "github_create_issue", args: { owner: "o", repo: "r", title: "t" } });
ok("oracle refuses a server-prefixed gateway write target", r?.block === true, String(r?.reason ?? ""));
r = await call("mcp", { tool: "get_pull_request", args: { pull_number: 12 } });
ok("oracle allows a bare gateway read target", r === undefined, String(r?.reason ?? ""));
// A server the mode does not restrict is untouched by the guard.
r = await call("mcp__vault", { tool: "vault_read", args: { path: "x" } });
ok("oracle leaves an unrestricted server alone", r === undefined, String(r?.reason ?? ""));

// A consolidated surface names a read by its resource and puts the verb last, and the
// adapter prefixes the operation with the server's own name. Both shapes are reads, and
// reading them as writes is what made every github read fail in a read-only mode.
for (const tool of [
	"pull_request_read",
	"issue_read",
	"actions_get",
	"actions_list",
	"ui_get",
	"github_get_pull_request",
	"github_pull_request_read",
]) {
	r = await call("mcp__github", { tool, args: {} });
	ok(`oracle reads the remote: ${tool}`, r === undefined, String(r?.reason ?? ""));
}
// The widening is on the read side only: a write keeps its action in a word that is not
// a read verb, so the fail-closed property survives the consolidation.
for (const tool of [
	"pull_request_review_write",
	"issue_write",
	"actions_run_trigger",
	"github_merge_pull_request",
	"github_delete_file",
	"push_files",
]) {
	r = await call("mcp__github", { tool, args: {} });
	ok(`oracle refuses ${tool}`, r?.block === true, String(r?.reason ?? ""));
}

// --- the shipped profile: one boundary, two lanes ---------------------------
const shipped = JSON.parse(readFileSync(path.join(HERE, "config.json"), "utf8"));

// The remote is reachable from every mode, and whether a mode may WRITE it is stated
// per mode rather than inherited from whatever the session happened to have active.
for (const name of shipped.order) {
	const mode = shipped.modes[name];
	ok(
		`${name} carries the github proxy`,
		Array.isArray(mode?.tools) && mode.tools.includes("mcp__github"),
		JSON.stringify(mode?.tools),
	);
}
for (const name of ["oracle", "plan"]) {
	ok(
		`${name} declares the remote read-only`,
		(shipped.modes[name]?.mcpReadOnly ?? []).includes("github"),
		JSON.stringify(shipped.modes[name]?.mcpReadOnly),
	);
}
for (const name of ["build", "test", "yolo"]) {
	ok(
		`${name} does not restrict the remote`,
		(shipped.modes[name]?.mcpReadOnly ?? []).length === 0,
		JSON.stringify(shipped.modes[name]?.mcpReadOnly),
	);
}

ok(
	"the cycle is oracle → plan → build → test → yolo",
	JSON.stringify(shipped.order) === JSON.stringify(["oracle", "plan", "build", "test", "yolo"]),
	JSON.stringify(shipped.order),
);
// The profile, not the fallback `DEFAULTS` in index.ts, is what a fresh session reads —
// so the two have to be asserted separately or a change lands in the constant and never
// reaches an install.
ok("the shipped profile starts in plan", shipped.default === "plan", String(shipped.default));
// The pair, stated as a property rather than as two lists that can drift: whatever build
// may never write is exactly what test may write.
ok(
	"build and test are one list seen from two sides",
	JSON.stringify(shipped.modes.build?.writeDeny) === JSON.stringify(shipped.modes.test?.writeScope),
	`build.writeDeny=${JSON.stringify(shipped.modes.build?.writeDeny)} test.writeScope=${JSON.stringify(shipped.modes.test?.writeScope)}`,
);
// 0.3.2 gave `test` the unrestricted shell as well, which is why the scope equality above
// is now the only structural half of the pair: both lanes can redirect, neither can use a
// write tool outside its scope.
ok(
	"both lanes keep the unrestricted shell",
	shipped.modes.build?.bash === "all" && shipped.modes.test?.bash === "all",
	`build=${shipped.modes.build?.bash} test=${shipped.modes.test?.bash}`,
);
// Every mode ships the contract it is told by, so none can be left without one.
for (const name of shipped.order) {
	ok(
		`${name} ships a prompt contract`,
		Boolean(shipped.modes?.[name]?.promptFile) &&
			existsSync(path.join(HERE, shipped.modes[name].promptFile)),
		String(shipped.modes?.[name]?.promptFile),
	);
}

// `/mode` with no argument is the one surface that has to show both: the cycle in cycle
// order, then any mode a profile defines outside it, marked as such — a mode out of the
// cycle must not become unreachable from the menu as well as from the keyboard. No shipped
// mode is off-cycle any more, so the case comes from an override, which is exactly how a
// user adds one.
const offCycleOverride = path.join(repo.dir, "agent-modes.offcycle.json");
writeFileSync(
	offCycleOverride,
	JSON.stringify({
		modes: { audit: { label: "audit", badge: "audit", tools: ["read", "bash"], bash: "safe" } },
	}),
);
process.env.PI_AGENT_MODES_CONFIG = offCycleOverride;
await handlers.get("session_start")({}, ctx);
await tick();
let menuLabels;
const realSelect = ctx.ui.select;
ctx.ui.select = async (_title, labels) => {
	menuLabels = labels;
	return undefined;
};
await commands.get("mode").handler("", ctx);
ctx.ui.select = realSelect;
ok(
	"the menu lists the cycle in cycle order",
	menuLabels?.slice(0, 5).map((label) => label.split(" ")[0]).join(",") === "oracle,plan,build,test,yolo",
	JSON.stringify(menuLabels),
);
ok(
	"the menu lists a mode outside the cycle, and says so",
	menuLabels?.some((label) => label.startsWith("audit") && label.includes("not in the cycle")),
	JSON.stringify(menuLabels),
);
// …and the same mode is reachable by name, which is the only route it has.
state.flag = "audit";
await handlers.get("session_start")({}, ctx);
await tick();
state.flag = "";
ok(
	"--agent-mode reaches a mode the cycle does not list",
	state.entries.at(-1)?.data?.mode === "audit",
	JSON.stringify(state.entries.map((e) => e.data?.mode)),
);
delete process.env.PI_AGENT_MODES_CONFIG;
await handlers.get("session_start")({}, ctx);
await tick();

// --- resume: a restore into a different mode has to announce itself ---------
// A resumed process starts with no mode of its own and takes one from the transcript
// or from --agent-mode, which wins over the persisted mode. The model's earlier
// permission claims are already in that transcript, so the restore announces itself
// too. Needs a fresh module instance — the shared one above still holds a mode.
let resumeCount = 0;
const resume = async ({ persisted, flag = "", active, conversation = true }) => {
	const sim = {
		flag,
		idle: true,
		// pi restores the transcript's tool loadout BEFORE session_start fires, so a
		// resumed oracle session starts with edit/write already filtered out.
		active: active ?? ["read", "bash", "edit", "write", "grep", "find", "ls"],
		model: undefined,
		entries: [],
		messages: [],
		toasts: [],
		sessionEntries: [
			{ type: "custom", customType: "agent-modes", data: { mode: persisted } },
			...(conversation ? [{ type: "message", message: { role: "user", content: "hi" } }] : []),
		],
	};
	const simPi = makePi(sim);
	// A fresh module instance per scenario (query strings make distinct ESM modules),
	// numbered so two scenarios sharing a (persisted, flag) pair never share state.
	const simExt = await import(`${path.join(HERE, "index.ts")}?resume=${++resumeCount}`);
	simExt.default(simPi.pi);
	await simPi.handlers.get("session_start")({}, simPi.ctx);
	await tick();
	return { state: sim, ...simPi };
};

const restoredRun = await resume({ persisted: "build", flag: "oracle" });
const restored = restoredRun.state;
ok(
	"a restore into a different mode announces itself as a restore",
	/^Mode restored:.*`oracle`.*last in `build`/.test(String(restored.messages.at(-1)?.content ?? "")),
	JSON.stringify(restored.messages.map((m) => m.content)),
);
ok("the restore records the mode it landed in", restored.entries.at(-1)?.data?.mode === "oracle");

const plainRun = await resume({ persisted: "oracle" });
ok("a plain resume says nothing", plainRun.state.messages.length === 0, JSON.stringify(plainRun.state.messages));

// A transcript where the only non-system entries are this extension's own mode notices
// is not a conversation: nothing was said about permissions, so nothing needs superseding.
const noticesOnly = await resume({ persisted: "build", flag: "oracle", conversation: false });
ok(
	"a transcript of nothing but mode notices announces nothing",
	noticesOnly.state.messages.length === 0,
	JSON.stringify(noticesOnly.state.messages.map((m) => m.content)),
);

// --- plan after a resume: the write tools must come back ---------------------
// The base tool set is captured from what is active at the first switch, and on a
// resume that is the transcript's restored loadout — oracle's, without edit/write.
// plan therefore has to list its own write tools; writeScope is what scopes them.
const planRun = await resume({ persisted: "oracle", active: ["read", "bash", "grep", "find", "ls"] });
planRun.shortcuts.get("ctrl+2").handler(planRun.ctx); // plan
await tick();
ok(
	"plan gets its write tools back after a resumed oracle session",
	planRun.state.active.includes("edit") && planRun.state.active.includes("write"),
	JSON.stringify(planRun.state.active),
);
ok(
	"plan still refuses a write outside its scope after a resume",
	(
		await planRun.handlers.get("tool_call")(
			{ toolName: "write", input: { path: "src/app.py", content: "x" }, toolCallId: "plan-1" },
			planRun.ctx,
		)
	)?.block === true,
);

// --- serialization: two switches inside one model swap -----------------------
// `applyModel` awaits `pi.setModel`, which resolves only when the provider swap
// lands. Two keystrokes inside that window must not interleave: the last switch has
// to own the tools, the persisted entry, the notice AND the model. Without the queue
// the *slower* swap wins the model while the later switch owns the mode.
//
// Asserted from the order of swap calls and settlements, not from wall-clock timing:
// a queued switch may not even CALL setModel until the previous swap settles, while an
// unqueued one calls both up front and settles them in reverse.
const raceConfig = path.join(repo.dir, "agent-modes.race.json");
writeFileSync(
	raceConfig,
	JSON.stringify({ modes: { oracle: { model: "slow-model" }, build: { model: "fast-model" } } }),
);
process.env.PI_AGENT_MODES_CONFIG = raceConfig;

const race = {
	flag: "",
	idle: true,
	active: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	model: undefined,
	entries: [],
	messages: [],
	toasts: [],
	sessionEntries: [],
};
const raceLog = [];
const racePi = makePi(race);
racePi.pi.setModel = async (model) => {
	raceLog.push(`call:${model.id}`);
	await Promise.resolve(); // one microtask: enough for a second switch to slip in
	raceLog.push(`settle:${model.id}`);
	race.model = model.id;
	return true;
};
const raceExt = await import(`${path.join(HERE, "index.ts")}?race`);
raceExt.default(racePi.pi);
// The scenario is "oracle's slow swap is in flight when build is pressed", so the session
// states that mode rather than inheriting the shipped default.
race.flag = "oracle";
await racePi.handlers.get("session_start")({}, racePi.ctx);
race.flag = "";
racePi.shortcuts.get("ctrl+3").handler(racePi.ctx); // build — fired while oracle's swap is in flight
await new Promise((resolve) => setTimeout(resolve, 0));
ok(
	"the second switch waits for the first swap instead of interleaving",
	raceLog.join(" ") === "call:slow-model settle:slow-model call:fast-model settle:fast-model",
	raceLog.join(" "),
);
ok("the last switch owns the persisted mode", race.entries.at(-1)?.data?.mode === "build", JSON.stringify(race.entries.map((e) => e.data)));
ok("the last switch owns the model", race.model === "fast-model", String(race.model));
ok("the last switch owns the tool set", race.active.includes("edit") && race.active.includes("write"));
const raceNotice = race.messages.at(-1);
ok("one notice, describing the mode that is live", race.messages.length === 1, JSON.stringify(race.messages.map((m) => m.details)));
ok(
	"the notice names the model the session actually kept",
	String(raceNotice?.content ?? "").includes("`oracle` → `build`") &&
		String(raceNotice?.content ?? "").includes("Model: fast-model"),
	String(raceNotice?.content ?? ""),
);
delete process.env.PI_AGENT_MODES_CONFIG;

// Back to oracle: the drift audit below only applies in the safe (read-only) modes.
await shortcuts.get("ctrl+1").handler(ctx); // oracle
await tick();

// Tracked-tree audit: an allowed command that changes a tracked file is reported.
const result = (id, toolName = "bash") =>
	handlers.get("tool_result")({ toolName, toolCallId: id, content: [{ type: "text", text: "out" }], isError: false }, ctx);

await call("bash", { command: "pytest tests/" }, "audit-1");
const drift = await result("audit-1");
ok("clean command adds no audit text", drift === undefined);

await call("bash", { command: "pytest tests/" }, "audit-2");
appendFileSync(path.join(repo.dir, "src", "app.py"), "# fixture rewrote me\n");
const drifted = await result("audit-2");
ok("tracked-file change is reported", Boolean(drifted), "no audit appended");
ok("audit names the file", String(drifted?.content?.at(-1)?.text ?? "").includes("src/app.py"));
ok("audit raises a toast", state.toasts.some((t) => t.level === "warning"));

// The mode is drawn once. A prompt box claims the display, so the footer status steps aside —
// but the mode is still published on the bus. With no claim (RPC, print) nothing else can draw
// it, so the footer status stays and remains the only place the mode appears there.
events.emit("agent-modes:display", { claimant: "prompt-box", drawing: true });
const claimedBefore = state.statuses.length;
await shortcuts.get("ctrl+3").handler(ctx); // build
await tick();
ok(
	"a claim from the box drops the footer status",
	state.statuses.at(-1)?.text === undefined,
	JSON.stringify(state.statuses.at(-1)),
);
ok(
	"the claimed mode is still published on the bus",
	state.bus.filter((e) => e.channel === "agent-modes:state").at(-1)?.data?.name === "build",
	JSON.stringify(state.bus.at(-1)?.data),
);
ok("a claimed switch writes no status text", state.statuses.length > claimedBefore);
events.emit("agent-modes:display", { claimant: "prompt-box", drawing: false });
await shortcuts.get("ctrl+1").handler(ctx); // oracle
await tick();
ok(
	"releasing the claim brings the footer status back",
	String(state.statuses.at(-1)?.text).includes("oracle"),
	JSON.stringify(state.statuses.at(-1)),
);
events.emit("agent-modes:display", { drawing: true });
ok(
	"a malformed claim is ignored rather than read as a release",
	String(state.statuses.at(-1)?.text).includes("oracle"),
	JSON.stringify(state.statuses.at(-1)),
);

process.chdir(startCwd);
rmSync(repo.dir, { recursive: true, force: true });
rmSync(fakeHome, { recursive: true, force: true });

console.log(`\n${failures === 0 ? "all passed" : `${failures} failed`}`);
process.exit(failures === 0 ? 0 : 1);
