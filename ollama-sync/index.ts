/**
 * /ollama-sync — the slash-command face of the vendored ollama-cloud-sync CLI.
 *
 * The tool that actually keeps `~/.pi/agent/models.json`'s `ollama-cloud` block in
 * step with what Ollama Cloud serves lives in `../ollama-cloud-sync/` (imported as a
 * git subtree, Python, zero dependencies). This module does not re-implement any of
 * it: it parses a small, explicit argument grammar, spawns `python3 -m
 * ollama_cloud_sync` with the vendored source on PYTHONPATH, and turns the CLI's
 * documented exit codes into one notification.
 *
 *   /ollama-sync              → status (read-only; the bare command never writes)
 *   /ollama-sync check        → dry run, exit 1 when models.json is stale
 *   /ollama-sync sync         → reconcile and rewrite models.json
 *   /ollama-sync sync --dry-run
 *
 * Why `python3 -m` and not the `bin/ollama-cloud-sync` launcher: the launcher is a
 * symlink-resolving shell shim meant for `~/.local/bin`, and the package ships the
 * source, not an installed CLI. Running the module directly works from the git tag
 * checkout whether or not `./ollama-cloud-sync/install.sh` has ever run.
 *
 * The API key is never embedded here: the subprocess inherits pi's environment and
 * the CLI falls back to `~/.config/ollama-cloud-sync/env` (written by install.sh).
 * Nothing is written by this wrapper — models.json is only ever touched by the CLI
 * itself, under its own compare-before-replace rules.
 *
 * No state, no lifecycle handlers, no tools: one command that spawns one process.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The CLI's positional commands (`cli.py` choices). */
export const SUBCOMMANDS = ["status", "check", "sync"] as const;
export type Subcommand = (typeof SUBCOMMANDS)[number];

/** Boolean flags forwarded verbatim to the CLI. */
export const BOOLEAN_FLAGS = [
	"--dry-run",
	"--json",
	"--quiet",
	"--verbose",
	"--refresh-metadata",
	"--include-classifier",
] as const;

/** Flags that take exactly one value, forwarded verbatim. */
export const VALUE_FLAGS = ["--exclude", "--pin", "--grace"] as const;

/** Matches the systemd unit's `TimeoutStartSec=900`. */
export const TIMEOUT_MS = 900_000;

/** Cap on captured child output, so a runaway run cannot grow without bound. */
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Cap on what a single notification shows. */
export const MAX_NOTIFY_CHARS = 4000;

export const USAGE =
	"Usage: /ollama-sync [status|check|sync] [--dry-run] [--json] [--quiet] [--verbose] [--refresh-metadata] [--include-classifier] [--exclude GLOB] [--pin ID] [--grace N]";

export type NotifyLevel = "info" | "warning" | "error";

export interface Notice {
	level: NotifyLevel;
	text: string;
}

export type ParsedInvocation = { argv: string[] } | { error: string };

/**
 * Turn the slash-command argument string into the argv handed to the CLI.
 * A bare `/ollama-sync` is `status` (read-only), never a surprise rewrite.
 */
export function parseArgs(raw: string): ParsedInvocation {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	let command: Subcommand | undefined;
	const flags: string[] = [];

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i] as string;
		if ((SUBCOMMANDS as readonly string[]).includes(token)) {
			if (command !== undefined) return { error: `two commands: ${command} and ${token}` };
			command = token as Subcommand;
			continue;
		}
		if ((BOOLEAN_FLAGS as readonly string[]).includes(token)) {
			flags.push(token);
			continue;
		}
		if ((VALUE_FLAGS as readonly string[]).includes(token)) {
			const value = tokens[i + 1];
			if (value === undefined || value.startsWith("--")) return { error: `${token} needs a value` };
			flags.push(token, value);
			i += 1;
			continue;
		}
		return { error: `unknown argument: ${token}` };
	}

	return { argv: [command ?? "status", ...flags] };
}

const SRC_MARKER = path.join("ollama_cloud_sync", "__init__.py");

function moduleDir(): string | undefined {
	try {
		return path.dirname(fileURLToPath(import.meta.url));
	} catch {
		/* bundled module: import.meta.url is not a file path */
		return undefined;
	}
}

/**
 * Where the vendored Python source might be, in priority order. The sibling
 * `../ollama-cloud-sync/src` is the package layout; the rest cover a bundled
 * module and a checkout run from the repository root.
 */
export function vendoredSrcCandidates(): string[] {
	const candidates: string[] = [];
	const own = moduleDir();
	if (own) candidates.push(path.resolve(own, "..", "ollama-cloud-sync", "src"));
	candidates.push(
		path.join(
			os.homedir(),
			".pi",
			"agent",
			"git",
			"github.com",
			"adilfaisal01",
			"pi-agents",
			"ollama-cloud-sync",
			"src",
		),
		path.join(process.cwd(), "ollama-cloud-sync", "src"),
	);
	return candidates;
}

/** The first candidate that actually holds the package, or the first candidate. */
export function vendoredSrcDir(): string {
	const fromEnv = process.env.PI_OLLAMA_CLOUD_SYNC_SRC;
	if (fromEnv) return fromEnv;
	const candidates = vendoredSrcCandidates();
	for (const candidate of candidates) {
		if (fs.existsSync(path.join(candidate, SRC_MARKER))) return candidate;
	}
	return candidates[0] as string;
}

/** Prepend the vendored source to PYTHONPATH without mutating the base env. */
export function buildCliEnv(base: NodeJS.ProcessEnv, srcDir: string): NodeJS.ProcessEnv {
	const previous = base.PYTHONPATH;
	return { ...base, PYTHONPATH: previous ? `${srcDir}${path.delimiter}${previous}` : srcDir };
}

export interface CliResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	spawnError?: string;
	timedOut?: boolean;
}

export type Spawner = (argv: string[], env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<CliResult>;

/** Run `python3 -m ollama_cloud_sync <argv>` and capture its outcome. */
export function defaultSpawn(
	argv: string[],
	env: NodeJS.ProcessEnv,
	timeoutMs: number = TIMEOUT_MS,
): Promise<CliResult> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("python3", ["-m", "ollama_cloud_sync", ...argv], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({
				code: null,
				signal: null,
				stdout: "",
				stderr: "",
				spawnError: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		let settled = false;
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (result: CliResult) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			resolve(result);
		};

		const capture = (current: string, chunk: Buffer | string): string => {
			if (current.length >= MAX_OUTPUT_BYTES) return current;
			const next = current + chunk.toString();
			return next.length > MAX_OUTPUT_BYTES ? next.slice(0, MAX_OUTPUT_BYTES) : next;
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = capture(stdout, chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = capture(stderr, chunk);
		});
		child.on("error", (error) => {
			finish({ code: null, signal: null, stdout, stderr, spawnError: error.message });
		});
		child.on("close", (code, signal) => {
			finish({ code, signal, stdout, stderr, timedOut });
		});

		timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => {
				if (!settled) child.kill("SIGKILL");
			}, 5000);
			killTimer.unref?.();
		}, timeoutMs);
	});
}

/** Map the CLI's documented exit codes onto one notification. */
export function describeResult(result: CliResult): Notice {
	const combined = [result.stdout, result.stderr]
		.map((part) => part.trim())
		.filter(Boolean)
		.join("\n")
		.trim();
	const output =
		combined.length > MAX_NOTIFY_CHARS ? `${combined.slice(0, MAX_NOTIFY_CHARS)}…` : combined;
	const withOutput = (line: string) => (output ? `${output}\n${line}` : line);

	if (result.spawnError) {
		return { level: "error", text: `ollama-sync: cannot run python3: ${result.spawnError}` };
	}
	if (result.timedOut) {
		return { level: "error", text: withOutput(`ollama-sync: timed out after ${TIMEOUT_MS / 1000}s`) };
	}
	if (result.signal) {
		return { level: "error", text: withOutput(`ollama-sync: killed by signal ${result.signal}`) };
	}
	switch (result.code) {
		case 0:
			return { level: "info", text: output || "ollama-sync: ok" };
		case 1:
			return { level: "warning", text: output || "ollama-sync: models.json is stale (exit 1)" };
		case 2:
			return {
				level: "error",
				text: withOutput("ollama-sync: bad config or unreadable models.json (exit 2)"),
			};
		case 3:
			return { level: "error", text: withOutput("ollama-sync: API failure (exit 3)") };
		default:
			return { level: "error", text: withOutput(`ollama-sync: exited with code ${result.code}`) };
	}
}

/** The part of a command context this extension touches. */
export interface CommandContextLike {
	hasUI: boolean;
	ui: { notify(message: string, type?: NotifyLevel): void };
}

/**
 * Build the command handler. Both collaborators are injectable so the selftest can
 * assert the argv/env mapping and the exit-code mapping without spawning anything.
 */
export function createHandler(
	runner: Spawner = defaultSpawn,
	resolveSrc: () => string = vendoredSrcDir,
): (args: string, ctx: CommandContextLike) => Promise<void> {
	return async (args: string, ctx: CommandContextLike): Promise<void> => {
		const parsed = parseArgs(args);
		if ("error" in parsed) {
			const text = `${parsed.error}\n${USAGE}`;
			if (ctx.hasUI) ctx.ui.notify(text, "warning");
			else process.stderr.write(`${text}\n`);
			return;
		}

		const srcDir = resolveSrc();
		const env = buildCliEnv(process.env, srcDir);
		let result: CliResult;
		try {
			result = await runner(parsed.argv, env);
		} catch (error) {
			result = {
				code: null,
				signal: null,
				stdout: "",
				stderr: "",
				spawnError: error instanceof Error ? error.message : String(error),
			};
		}

		const notice = describeResult(result);
		if (ctx.hasUI) ctx.ui.notify(notice.text, notice.level);
		else process.stderr.write(`${notice.text}\n`);
	};
}

export default function (pi: ExtensionAPI): void {
	pi.registerCommand("ollama-sync", {
		description: "Sync Pi's ollama-cloud model list with Ollama Cloud (status | check | sync)",
		handler: createHandler(),
	});
}
