#!/usr/bin/env node
// selftest.mjs — exercise /queue against a mock pi, no pi and no model required.
//
//   node selftest.mjs
//
// What is under test is the whole extension, because there is almost nothing to it:
// the delivery mode must be pi's native follow-up (never steer, never expanded as a
// command), the todo instruction must ride in the message, and the thing must stay a
// pure alias — no state, no lifecycle handlers, no tools, no todo-package import.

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

/** A pi and a ctx with just the surface this extension is allowed to touch. */
function harness({ idle = true, hasUI = true } = {}) {
	const state = {
		commands: new Map(),
		handlers: new Map(),
		tools: [],
		userMessages: [],
		entries: [],
		notices: [],
	};
	const pi = {
		on: (name, fn) => state.handlers.set(name, fn),
		registerCommand: (name, def) => state.commands.set(name, def),
		registerTool: (tool) => state.tools.push(tool),
		sendUserMessage: (content, options) => state.userMessages.push({ content, options }),
		appendEntry: (type, data) => state.entries.push({ type, data }),
	};
	const ctx = {
		hasUI,
		isIdle: () => idle,
		ui: { notify: (text, level) => state.notices.push({ text, level }) },
	};
	mod.default(pi);
	return { state, ctx, run: (args, c = ctx) => state.commands.get("queue").handler(args, c) };
}

console.log("task-queue selftest");

// --- it stays an alias ------------------------------------------------------
{
	const { state } = harness();
	ok("registers exactly one command", state.commands.size === 1, [...state.commands.keys()].join(","));
	ok("the command is `queue`", state.commands.has("queue"));
	ok("registers no tools", state.tools.length === 0);
	ok("registers no lifecycle handlers", state.handlers.size === 0, [...state.handlers.keys()].join(","));
}

// --- delivery mode ----------------------------------------------------------
{
	const { state, run } = harness({ idle: true });
	await run("drive them");
	ok("idle: one user message", state.userMessages.length === 1);
	ok("idle: sent without deliverAs", state.userMessages[0]?.options === undefined, JSON.stringify(state.userMessages[0]?.options));
}

{
	const { state, run } = harness({ idle: false });
	await run("drive them");
	const options = state.userMessages[0]?.options ?? {};
	ok("busy: one user message", state.userMessages.length === 1);
	ok("busy: delivered as a follow-up", options.deliverAs === "followUp", JSON.stringify(options));
	ok("busy: never steers", options.deliverAs !== "steer");
	ok(
		"busy: prompt templates stay unexpanded",
		!("expandPromptTemplates" in options),
		JSON.stringify(options),
	);
}

// --- the message ------------------------------------------------------------
{
	const { state, run } = harness({ idle: false });
	await run("  drive them to the depot  ");
	const content = state.userMessages[0]?.content ?? "";
	ok("the task is carried verbatim", content.includes("drive them to the depot"), content);
	ok("the task is trimmed", !content.includes("depot  "), JSON.stringify(content));
	ok("the todo instruction rides along", content.includes(mod.TODO_INSTRUCTION));
	ok("the instruction names the create action", /`todo`.*`create`/.test(content), content);
	ok("the message is built by queuedMessage", mod.queuedMessage("x").startsWith("Queued task: x"));
}

{
	const { state, run } = harness({ idle: false });
	await run("/skill:something now");
	const content = state.userMessages[0]?.content ?? "";
	ok("a task starting with / stays text", content.includes("/skill:something now"), content);
}

// --- refusing an empty task -------------------------------------------------
for (const [label, args] of [
	["empty", ""],
	["whitespace", "   \n\t "],
]) {
	const { state, run } = harness({ idle: false });
	await run(args);
	ok(`${label} args: nothing is sent`, state.userMessages.length === 0, JSON.stringify(state.userMessages));
	ok(`${label} args: the usage is shown`, state.notices.some((n) => n.text.includes("Usage: /queue")), JSON.stringify(state.notices));
}

// --- no state, no coupling --------------------------------------------------
{
	const { state, run } = harness({ idle: false });
	await run("a task");
	ok("writes no session entries", state.entries.length === 0, JSON.stringify(state.entries));
}

{
	const source = readFileSync(path.join(HERE, "index.ts"), "utf8");
	ok("imports no todo package", !source.includes("rpiv-todo"), "the model creates the item, the command does not");
	ok("only the pi types are imported", !/^import\s+(?!type)/m.test(source));
}

console.log("");
if (failures > 0) {
	console.log(`${failures} failed`);
	process.exit(1);
}
console.log("all passed");
