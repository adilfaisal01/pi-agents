#!/usr/bin/env node
// selftest.mjs — exercise /ollama-sync against a mock pi, no pi and no model required.
//
//   node selftest.mjs
//
// What is under test is the whole extension, because there is almost nothing to it:
// the argument grammar maps onto the CLI's positional commands + documented flags, the
// subprocess gets the vendored source on PYTHONPATH, the documented exit codes map
// onto notification levels, and the thing stays a pure alias — one command, no tools,
// no lifecycle handlers, no state.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = (() => {
	try {
		return path.dirname(fileURLToPath(import.meta.url));
	} catch {
		return process.cwd();
	}
})();

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ok    ${name}`);
	} else {
		failures += 1;
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	}
};

const mod = await import(path.join(HERE, "index.ts"));
const { parseArgs, buildCliEnv, describeResult, createHandler, defaultSpawn, vendoredSrcDir } = mod;

console.log("ollama-sync selftest");

// --- it stays a pure alias --------------------------------------------------
function harness() {
	const state = { commands: new Map(), handlers: new Map(), tools: [] };
	const pi = {
		on: (name, fn) => state.handlers.set(name, fn),
		registerCommand: (name, def) => state.commands.set(name, def),
		registerTool: (tool) => state.tools.push(tool),
	};
	mod.default(pi);
	return state;
}

{
	const state = harness();
	ok("registers exactly one command", state.commands.size === 1, [...state.commands.keys()].join(","));
	ok("the command is `ollama-sync`", state.commands.has("ollama-sync"));
	ok("registers no tools", state.tools.length === 0);
	ok("registers no lifecycle handlers", state.handlers.size === 0, [...state.handlers.keys()].join(","));
}

// --- argument grammar -------------------------------------------------------
const mapCases = [
	["", ["status"]],
	["   ", ["status"]],
	["status", ["status"]],
	["check", ["check"]],
	["sync", ["sync"]],
	["sync --dry-run", ["sync", "--dry-run"]],
	["check --json", ["check", "--json"]],
	["status --quiet", ["status", "--quiet"]],
	["--dry-run", ["status", "--dry-run"]],
	[
		"sync --exclude beam --pin kimi-k2.6 --grace 5",
		["sync", "--exclude", "beam", "--pin", "kimi-k2.6", "--grace", "5"],
	],
	[
		"status --json --quiet --verbose --refresh-metadata --include-classifier",
		["status", "--json", "--quiet", "--verbose", "--refresh-metadata", "--include-classifier"],
	],
	["  sync   --dry-run  ", ["sync", "--dry-run"]],
];
for (const [raw, expected] of mapCases) {
	const got = parseArgs(raw);
	ok(
		`parseArgs(${JSON.stringify(raw)}) → ${JSON.stringify(expected)}`,
		!("error" in got) && JSON.stringify(got.argv) === JSON.stringify(expected),
		JSON.stringify(got),
	);
}

const errorCases = [
	["bogus", /unknown argument/],
	["sync check", /two commands/],
	["sync --exclude", /--exclude needs a value/],
	["sync --exclude --pin x", /--exclude needs a value/],
	["sync --unknown", /unknown argument/],
	["sync --grace", /--grace needs a value/],
];
for (const [raw, pattern] of errorCases) {
	const got = parseArgs(raw);
	ok(
		`parseArgs(${JSON.stringify(raw)}) is a usage error`,
		"error" in got && pattern.test(got.error),
		JSON.stringify(got),
	);
}

// --- environment and vendored source ---------------------------------------
{
	const base = { PATH: "/usr/bin", PYTHONPATH: "/existing" };
	const env = buildCliEnv(base, "/pkg/ollama-cloud-sync/src");
	ok(
		"PYTHONPATH is prefixed with the vendored source",
		env.PYTHONPATH === `/pkg/ollama-cloud-sync/src${path.delimiter}/existing`,
		env.PYTHONPATH,
	);
	ok("the base env is not mutated", base.PYTHONPATH === "/existing");
	ok("other vars survive", env.PATH === "/usr/bin");
	const empty = buildCliEnv({ PATH: "/usr/bin" }, "/pkg/ollama-cloud-sync/src");
	ok(
		"PYTHONPATH is set when absent",
		empty.PYTHONPATH === "/pkg/ollama-cloud-sync/src",
		empty.PYTHONPATH,
	);
}

{
	const dir = vendoredSrcDir();
	ok(
		"vendored source resolves to the sibling subtree",
		dir.endsWith(path.join("ollama-cloud-sync", "src")),
		dir,
	);
	ok(
		"the resolved source holds the package",
		readFileSync(path.join(dir, "ollama_cloud_sync", "__init__.py"), "utf8").includes("__version__"),
	);
}

// --- exit codes → notifications --------------------------------------------
const describeCases = [
	[{ code: 0, signal: null, stdout: "all good", stderr: "" }, "info", /all good/],
	[{ code: 0, signal: null, stdout: "", stderr: "" }, "info", /ok/],
	[{ code: 1, signal: null, stdout: "drift: the next sync would rewrite models.json", stderr: "" }, "warning", /drift/],
	[{ code: 1, signal: null, stdout: "", stderr: "" }, "warning", /stale/],
	[{ code: 2, signal: null, stdout: "", stderr: "error: bad" }, "error", /exit 2/],
	[{ code: 3, signal: null, stdout: "", stderr: "error: api" }, "error", /API failure \(exit 3\)/],
	[{ code: null, signal: null, stdout: "", stderr: "", spawnError: "spawn python3 ENOENT" }, "error", /cannot run python3: spawn python3 ENOENT/],
	[{ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: true }, "error", /timed out/],
	[{ code: null, signal: "SIGKILL", stdout: "", stderr: "" }, "error", /killed by signal SIGKILL/],
	[{ code: 9, signal: null, stdout: "", stderr: "" }, "error", /exited with code 9/],
];
for (const [result, level, pattern] of describeCases) {
	const notice = describeResult(result);
	ok(
		`describeResult(${JSON.stringify(result)}) → ${level}`,
		notice.level === level && pattern.test(notice.text),
		JSON.stringify(notice),
	);
}

// --- the handler wires argv/env/result through ------------------------------
function makeCtx(hasUI = true) {
	const notices = [];
	return {
		notices,
		ctx: {
			hasUI,
			ui: { notify: (text, level) => notices.push({ text, level }) },
		},
	};
}

{
	const calls = [];
	const runner = (argv, env) => {
		calls.push({ argv, env });
		return Promise.resolve({ code: 0, signal: null, stdout: "synced", stderr: "" });
	};
	const handler = createHandler(runner, () => "/pkg/ollama-cloud-sync/src");
	const { ctx, notices } = makeCtx();
	await handler("sync --dry-run", ctx);
	ok(
		"the handler passes argv to the CLI",
		JSON.stringify(calls[0]?.argv) === JSON.stringify(["sync", "--dry-run"]),
		JSON.stringify(calls),
	);
	ok(
		"the handler passes the vendored source on PYTHONPATH",
		Boolean(calls[0]?.env.PYTHONPATH?.startsWith("/pkg/ollama-cloud-sync/src")),
		calls[0]?.env.PYTHONPATH,
	);
	ok("exit 0 notifies as info", notices.length === 1 && notices[0].level === "info", JSON.stringify(notices));
	ok("the CLI's own output is shown", notices[0]?.text.includes("synced"), notices[0]?.text);
}

{
	const calls = [];
	const runner = (argv) => {
		calls.push(argv);
		return Promise.resolve({
			code: 1,
			signal: null,
			stdout: "drift: the next sync would rewrite models.json",
			stderr: "",
		});
	};
	const handler = createHandler(runner, () => "/src");
	const { ctx, notices } = makeCtx();
	await handler("check", ctx);
	ok("check forwards the check command", JSON.stringify(calls[0]) === JSON.stringify(["check"]), JSON.stringify(calls));
	ok("exit 1 notifies as a warning", notices[0]?.level === "warning", JSON.stringify(notices));
}

{
	let called = false;
	const runner = () => {
		called = true;
		return Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" });
	};
	const handler = createHandler(runner, () => "/src");
	const { ctx, notices } = makeCtx();
	await handler("bogus", ctx);
	ok("invalid args do not spawn the CLI", called === false);
	ok("invalid args show the usage", notices.some((n) => n.text.includes("Usage: /ollama-sync")), JSON.stringify(notices));
	ok("invalid args notify as a warning", notices[0]?.level === "warning", JSON.stringify(notices));
}

{
	const handler = createHandler(
		() => Promise.resolve({ code: 0, signal: null, stdout: "ok output", stderr: "" }),
		() => "/src",
	);
	const { ctx, notices } = makeCtx(false);
	let written = "";
	const originalWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => {
		written += String(chunk);
		return true;
	};
	try {
		await handler("status", ctx);
	} finally {
		process.stderr.write = originalWrite;
	}
	ok("headless: no UI notify is attempted", notices.length === 0, JSON.stringify(notices));
	ok("headless: the result goes to stderr", written.includes("ok output"), written);
}

// --- the real vendored CLI is reachable ------------------------------------
{
	const srcDir = vendoredSrcDir();
	const result = await defaultSpawn(["--version"], buildCliEnv(process.env, srcDir), 30_000);
	if (/ENOENT/.test(result.spawnError ?? "")) {
		console.log("  skip  real spawn (python3 not found)");
	} else {
		ok("real spawn: python3 -m ollama_cloud_sync --version exits 0", result.code === 0, JSON.stringify(result));
		ok("real spawn: --version prints the tool name", /ollama-cloud-sync \d/.test(result.stdout), result.stdout);
	}
}

// --- no state, no coupling --------------------------------------------------
{
	const source = readFileSync(path.join(HERE, "index.ts"), "utf8");
	ok(
		"the pi package is imported type-only",
		/^import type \{ ExtensionAPI \} from "@earendil-works\/pi-coding-agent";$/m.test(source),
	);
	ok("spawns python3, never a shell", /spawn\("python3", \["-m", "ollama_cloud_sync"/.test(source));
	ok(
		"never reads the API key itself",
		!/OLLAMA_API_OPENCODE_KEY|OLLAMA_CLOUD_SYNC_API_KEY|--api-key/.test(source),
		"the CLI owns key resolution; the subprocess inherits the environment",
	);
}

console.log("");
if (failures > 0) {
	console.log(`${failures} failed`);
	process.exit(1);
}
console.log("all passed");
