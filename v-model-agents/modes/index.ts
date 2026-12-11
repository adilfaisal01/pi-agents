/**
 * Agent Modes — oracle / plan / build / test / yolo for pi.
 *
 * A per-mode agent switcher: each mode carries its own tool set, its own shell
 * policy, its own system-prompt contract, and (optionally) its own MODEL. This is
 * the piece pi core leaves out — pi has no named-agent concept, so modes here are
 * implemented as tool-schema + a tagged system-prompt section + model state.
 *
 * Enforcement is structural where it can be:
 *   - oracle removes edit+write from the active tool set (dropTools), so they are
 *     absent from the prompt the model sees. The model cannot call a tool that isn't
 *     there, and keeps every read-only extension tool for context.
 *   - oracle/plan gate bash through a default-deny allowlist: reading commands plus
 *     an execute-class set (pytest/make test/lint/build tools), while auto-rewriters
 *     and generators (black, ruff --fix, --snapshot-update, scripts/gen_*.py) stay
 *     blocked.
 *   - around every allowed command in a safe mode, the tracked tree is snapshotted
 *     (porcelain status + digest of the pending diff) and any drift is appended to
 *     that command's result. Execution may produce evidence; it may not quietly
 *     leave a changed tracked file behind. Report-only: nothing is reverted.
 *   - a tool_call guard re-blocks writes in read-only modes as defense in depth, in
 *     case an injected instruction tries a tool that is no longer advertised.
 *   - build and test are one boundary seen from two sides: build writes source and never
 *     the test surface, test writes the test surface and never source. The list is
 *     identical in both (build's `writeDeny`, test's `writeScope`), and a scope entry may
 *     be a GLOB (a double-star plus a pattern, e.g. "**" and then "*.test.ts"), because
 *     the test surface is a file shape as often as it is a directory. Both lanes keep the
 *     unrestricted shell as of 0.3.2, so the boundary is enforced on the write tools and
 *     stated in the contract — a redirect can cross it in either direction.
 *   - the remote is reachable from every mode: `mcp__github` is in every mode's tool
 *     set, and oracle/plan list `github` in `mcpReadOnly`, so their calls into it are
 *     refused at tool_call unless the operation is a read (get_/list_/search_). `gh`
 *     joins the safe shell allowlist on its read subcommands only.
 *
 * Bindings:
 *   alt+a       cycle modes (forward)  — NOT Tab; Tab must stay autocomplete-accept
 *   Ctrl+1..5   jump directly to oracle / plan / build / test / yolo
 *   Ctrl+Shift+M toggle oracle <-> build (one-key escape from a write mode)
 *
 * Commands / flags:
 *   /mode            pick a mode from a menu
 *   /mode <name>     switch directly
 *   --agent-mode <name>  start a session already in that mode
 *
 * State persists per session and is restored on resume. A session that has no
 * persisted mode of its own (every brand-new session) enters config.default.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type BashPolicy = "none" | "safe" | "all";

interface ModeConfig {
	label: string;
	badge: string;
	color: string;
	model?: string;
	tools: string[];
	/** Removed from the resulting set even when keepExtensions kept them (e.g. writes). */
	dropTools?: string[];
	/**
	 * Repo-relative path prefixes this mode may write. `undefined` = unrestricted,
	 * `[]` = no writes at all. A plain entry is matched as a directory: "tests" covers
	 * "tests/x.py". An entry containing `*` or `?` is matched as a glob, so a scope can
	 * name a file SHAPE ("*.test.ts" at any depth) instead of a directory.
	 */
	writeScope?: string[];
	/** Repo-relative path prefixes this mode may never write (wins over writeScope). Globs allowed. */
	writeDeny?: string[];
	/**
	 * MCP servers this mode may only READ. A call through the server's namespace proxy
	 * (`mcp__github`) or a direct tool (`mcp__github__create_issue`) is refused at
	 * tool_call unless its operation names a read (see `isMcpReadOperation`).
	 * Fail-closed: an operation no read verb names is treated as a write, so a write tool
	 * a server ships tomorrow is refused without anyone editing this file.
	 */
	mcpReadOnly?: string[];
	/**
	 * Reason shown when `writeDeny` refuses a write. Defaults to the frozen-test-surface
	 * wording, which is what the shipped `build` mode means by its deny list; a mode whose
	 * deny list means something else (machinery, agent config, a vendored tree) sets its own
	 * so the refusal describes what it actually protects.
	 */
	writeDenyReason?: string;
	bash: BashPolicy;
	keepExtensions?: boolean;
	promptFile?: string;
}

interface Config {
	cycleKey: string;
	/** Optional. Only needed when a model id is ambiguous across providers. */
	provider?: string;
	/** Mode entered when a session has neither --agent-mode nor a persisted mode. */
	default?: string;
	order: string[];
	modes: Record<string, ModeConfig>;
}

/**
 * The test surface, as a path list — the same entries in two places, because one lane's
 * allowlist is the other lane's denylist: `build` may never write these, `test` may write
 * nothing else. Plain entries are prefixes ("tests" covers "tests/x.py"); entries with
 * `*` are globs, because a suite is usually colocated with the code it covers
 * (`src/app.test.ts`, `pkg/loop_test.go`) and no directory name can name those files.
 * The config files are here because a test lane that cannot add the harness it needs
 * (`pyproject.toml`, `pytest.ini`, `conftest.py`) cannot do its job.
 */
const TEST_SURFACE = [
	"tests",
	"spec",
	"conftest.py",
	"pyproject.toml",
	"pytest.ini",
	"tox.ini",
	"setup.cfg",
	"**/test_*",
	"**/*_test.*",
	"**/*.test.*",
	"**/*.spec.*",
];

const DEFAULTS: Config = {
	cycleKey: "alt+a",
	default: "oracle",
	order: ["oracle", "plan", "build", "test", "yolo"],
	// These entries are a FALLBACK for a missing or unreadable config.json; the shipped
	// profile is config.json, which `loadConfig` layers on top whenever it loads. Keep the
	// two in step — they had already drifted (plan's writeScope, build's deny list) — and
	// treat config.json as the file to edit.
	modes: {
		oracle: {
			label: "oracle",
			badge: "🔍 oracle",
			color: "accent",
			tools: ["read", "grep", "find", "ls", "todo", "bash", "mcp__github"],
			mcpReadOnly: ["github"],
			dropTools: ["edit", "write", "multiedit", "apply_patch"],
			writeScope: [],
			bash: "safe",
			keepExtensions: true,
		},
		plan: {
			label: "plan",
			badge: "📋 plan",
			color: "warning",
			// edit/write are listed deliberately: a resumed session's base tool set is
			// whatever the transcript restored, so `plan` cannot rely on inheriting them.
			// writeScope is what scopes them, and `todo` is in every mode because it is the
			// ledger a plan is written to.
			tools: ["read", "grep", "find", "ls", "edit", "write", "todo", "bash", "mcp__github"],
			mcpReadOnly: ["github"],
			writeScope: ["docs"],
			bash: "safe",
			keepExtensions: true,
		},
		build: {
			label: "build",
			badge: "🔨 build",
			// The five cycle modes need five distinct colours and pi ships four semantic ones
			// (accent / warning / success / error), so build borrows a content token and lets
			// the theme decide its hue. See "Mode colours" in README.md.
			color: "mdListBullet",
			tools: ["read", "grep", "find", "ls", "edit", "write", "todo", "bash", "mcp__github"],
			writeDeny: TEST_SURFACE,
			bash: "all",
			keepExtensions: true,
		},
		test: {
			label: "test",
			badge: "🧪 test",
			color: "success",
			tools: ["read", "grep", "find", "ls", "edit", "write", "todo", "bash", "mcp__github"],
			// The mirror of build: exactly what build may never write, and nothing else.
			// The shell is unrestricted here too, because a suite is run the way the repo
			// runs it (`uv run`, `pnpm --filter`, `cargo nextest`, a wrapper script) and the
			// allowlist kept refusing the one command the lane exists to run. The trade is
			// named in prompts/test.md: the boundary is the write tools plus the contract,
			// not the shell.
			writeScope: TEST_SURFACE,
			bash: "all",
			keepExtensions: true,
		},
		yolo: {
			label: "yolo",
			badge: "⚡ yolo",
			color: "error",
			tools: ["read", "grep", "find", "ls", "edit", "write", "todo", "bash", "mcp__github"],
			bash: "all",
			keepExtensions: true,
		},
	},
};

// ---------------------------------------------------------------------------
// Config + prompt loading
// ---------------------------------------------------------------------------

/**
 * The directory holding config.json and prompts/ — the one this module was loaded
 * from, wherever the package was installed. Previously this guessed at
 * ~/.pi/agent/extensions/agent-modes, which is wrong for a package installed from
 * npm or git (pi puts it under its own npm/release directory).
 */
function extensionDir(): string {
	const fromEnv = process.env.PI_AGENT_MODES_DIR;
	if (fromEnv) return fromEnv;
	try {
		const own = path.dirname(fileURLToPath(import.meta.url));
		if (fs.existsSync(path.join(own, "config.json"))) return own;
	} catch {
		/* bundled module: import.meta.url is not a file path */
	}
	const candidates = [
		path.join(os.homedir(), ".pi", "agent", "extensions", "agent-modes"),
		path.join(process.cwd(), ".pi", "extensions", "agent-modes"),
	];
	for (const c of candidates) {
		try {
			if (fs.existsSync(path.join(c, "config.json"))) return c;
		} catch {
			/* ignore */
		}
	}
	return candidates[0] as string;
}

function readConfigFile(file: string): Partial<Config> | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Config>;
	} catch {
		return undefined;
	}
}

/**
 * Per-mode shallow merge: an override that sets one key keeps the rest of the
 * shipped profile for that mode. Without this, changing a model required editing
 * the file inside the package, which `pi update` overwrites.
 */
function mergeConfig(base: Config, over: Partial<Config> | undefined): Config {
	if (!over) return base;
	const modes: Record<string, ModeConfig> = { ...base.modes };
	for (const [name, patch] of Object.entries(over.modes ?? {})) {
		if (!patch || typeof patch !== "object") continue;
		const fallback: ModeConfig = {
			label: name,
			badge: name,
			color: "accent",
			tools: [],
			bash: "all",
		};
		modes[name] = { ...(base.modes[name] ?? fallback), ...patch };
	}
	return {
		cycleKey: over.cycleKey ?? base.cycleKey,
		provider: over.provider ?? base.provider,
		default: over.default ?? base.default,
		order: over.order ?? base.order,
		modes,
	};
}

/**
 * Override files, weakest first:
 *   1. the package's own config.json (shipped defaults)
 *   2. ~/.pi/agent/agent-modes.json          — this user, every project
 *   3. <cwd>/.pi/agent-modes.json            — this project, shared with the repo
 *   4. $PI_AGENT_MODES_CONFIG                — explicit, for CI and the selftest
 */
function configOverridePaths(): string[] {
	const envPath = process.env.PI_AGENT_MODES_CONFIG;
	const paths = [
		path.join(os.homedir(), ".pi", "agent", "agent-modes.json"),
		path.join(process.cwd(), ".pi", "agent-modes.json"),
	];
	if (envPath) paths.push(envPath);
	return paths;
}

function loadConfig(dir: string): Config {
	let config = mergeConfig(DEFAULTS, readConfigFile(path.join(dir, "config.json")));
	for (const file of configOverridePaths()) {
		if (path.resolve(file) === path.resolve(path.join(dir, "config.json"))) continue;
		config = mergeConfig(config, readConfigFile(file));
	}
	return config;
}

function loadPrompt(dir: string, mode: ModeConfig): string {
	if (!mode.promptFile) return "";
	try {
		return fs.readFileSync(path.join(dir, mode.promptFile), "utf8").trim();
	} catch {
		return "";
	}
}

/**
 * Tag name of the system-prompt section carrying the mode contract. It becomes
 * `<agent-mode>…</agent-mode>` in the prompt, so the model can match a later
 * patch to the section it replaces.
 */
const SECTION_TAG = "agent-mode";

/**
 * Event-bus channel carrying the active mode to other TUI extensions, so a prompt box can
 * draw the mode without importing this one. Payload: `{ name, label, badge, color }`,
 * or `null` when no mode is active. `color` is a theme token, not an ANSI string.
 */
const MODE_STATE_CHANNEL = "agent-modes:state";

/**
 * Channel a TUI extension emits to ask for the current mode. The bus does not replay, and
 * extensions load in no guaranteed order, so the asker cannot rely on catching the first
 * announcement; the answer is the same payload published on a switch.
 */
const MODE_QUERY_CHANNEL = "agent-modes:query";

/**
 * Channel a TUI extension reports on while it draws the mode itself — the prompt box does
 * that. The footer status is then a second copy of the same fact, so it is cleared; with no
 * claim, which is every RPC and print session, the status stays as the only place the mode
 * is visible.
 */
const MODE_DISPLAY_CHANNEL = "agent-modes:display";

/**
 * A claim on the mode display, as published on `MODE_DISPLAY_CHANNEL`.
 */
interface DisplayClaim {
	claimant: string;
	drawing: boolean;
}

/**
 * Tells a complete claim from anything else; a malformed payload is ignored rather than
 * read as a release, so a broken publisher cannot silently take the footer status away.
 */
function isDisplayClaim(value: unknown): value is DisplayClaim {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<Record<keyof DisplayClaim, unknown>>;
	return typeof candidate.claimant === "string" && typeof candidate.drawing === "boolean";
}

/**
 * The mode's write permission stated as a sentence. Used both in the prompt
 * contract and in the switch notice, so the two can never drift: a model that
 * is told its permissions twice had better be told the same thing twice.
 */
function writePolicy(mode: ModeConfig): string {
	const deny = mode.writeDeny?.length ? mode.writeDeny.join(", ") : undefined;
	const scope = mode.writeScope;
	if (scope !== undefined && scope.length === 0) {
		return deny
			? `none — this mode is read-only toward the repo, and never writes ${deny}`
			: "none — this mode is read-only toward the repo";
	}
	if (scope !== undefined) {
		return deny ? `only ${scope.join(", ")} and never ${deny}` : `only ${scope.join(", ")}`;
	}
	return deny ? `anywhere in the repo except ${deny}` : "anywhere in the repo";
}

function shellPolicy(mode: ModeConfig): string {
	if (mode.bash === "none") return "unavailable";
	if (mode.bash === "safe") return "a read-only allowlist; anything else is refused, not run";
	return "unrestricted — a process it starts can write wherever it has permission to";
}

function remotePolicy(mode: ModeConfig): string {
	const readOnly = (mode.mcpReadOnly ?? []).map(normalizeMcpServer);
	if (readOnly.length === 0) return "read and write every MCP server this session has";
	return `read-only on ${readOnly.join(", ")} — get_/list_/search_ operations, never create/push/merge`;
}

// ---------------------------------------------------------------------------
// Remote (MCP) policy
// ---------------------------------------------------------------------------

/**
 * Operation verbs a read-only mode may call into an MCP server with. Fail-closed on
 * purpose: a server that grows a write tool after this regex was written is refused,
 * not grandfathered in. `create_`, `update_`, `push_`, `merge_` and `delete_` all fail.
 */
const MCP_READ_VERBS = /^(get|list|search|read|view|describe|inspect|fetch|query|resolve)_/;

/**
 * The same verbs as the LAST segment. A server that consolidates its surface puts the
 * resource first and the verb last (`pull_request_read`, `issue_read`, `actions_get`,
 * `actions_list`), which the leading-verb form cannot see. Widening only the read side
 * keeps the fail-closed property on the write side: a write names its action in a word
 * that is not one of these (`*_write`, `*_create`, `*_trigger`, `*_push`, `*_merge`,
 * `*_delete`, `*_update`), so a write a server ships tomorrow is still refused without
 * anyone editing this file.
 */
const MCP_READ_VERB_SUFFIX = /_(get|list|read)$/;

/**
 * Whether an operation names a read. The operation arrives in more than one shape: bare
 * (`pull_request_read`), with the adapter's own server prefix (`github_pull_request_read`),
 * and with `mcp__server__` already stripped or not. A leading `<server>_` is therefore
 * stripped before the leading-verb test, or every `github_get_*` call would read as a
 * write in a read-only mode.
 */
function isMcpReadOperation(op: string, server: string): boolean {
	if (!op) return false;
	if (MCP_READ_VERBS.test(op) || MCP_READ_VERB_SUFFIX.test(op)) return true;
	const prefix = `${server}_`;
	if (!op.startsWith(prefix)) return false;
	const bare = op.slice(prefix.length);
	return MCP_READ_VERBS.test(bare) || MCP_READ_VERB_SUFFIX.test(bare);
}

interface McpTarget {
	server: string;
	op: string;
}

/** Server names reach a tool name with everything but [A-Za-z0-9_] folded to `_`. */
function normalizeMcpServer(name: string): string {
	return name.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * The (server, operation) pairs an MCP tool call may target. Every shape the adapter
 * registers is covered: the namespace proxy `mcp__<server>` (the operation arrives as
 * `input.tool`), a direct tool `mcp__<server>__<operation>`, and the `mcp` gateway — which
 * accepts any of `mcp__<server>__<operation>`, `<server>_<operation>`, or the bare
 * `<operation>`, and the bare form carries no server, so it is resolved against the live
 * registry. Returns [] for a tool that is not an MCP call.
 */
function mcpTargets(toolName: string, input: unknown, registry: { name: string }[]): McpTarget[] {
	const argument = String((input as { tool?: unknown } | undefined)?.tool ?? "");
	if (toolName === "mcp") return argument ? gatewayTargets(argument, registry) : [];
	if (!toolName.startsWith("mcp__")) return [];

	const rest = toolName.slice("mcp__".length);
	const sep = rest.indexOf("__");
	if (sep < 0) return argument ? [{ server: normalizeMcpServer(rest), op: argument }] : [];
	return [{ server: normalizeMcpServer(rest.slice(0, sep)), op: rest.slice(sep + 2) }];
}

/**
 * A write-class call into a server this mode may only read, or undefined. Fail-closed —
 * an operation MCP_READ_VERBS does not name as a read is treated as a write. The
 * registry is a getter because resolving a bare gateway target is the only path that
 * needs it, and a session without the adapter must not fail the guard.
 */
function readOnlyMcpWrite(
	mode: ModeConfig,
	toolName: string,
	input: unknown,
	registry: () => { name: string }[],
): McpTarget | undefined {
	const readOnlyServers = (mode.mcpReadOnly ?? []).map(normalizeMcpServer);
	if (readOnlyServers.length === 0) return undefined;
	return mcpTargets(toolName, input, registry()).find(
		(target) => readOnlyServers.includes(target.server) && !isMcpReadOperation(target.op, target.server),
	);
}

function gatewayTargets(argument: string, registry: { name: string }[]): McpTarget[] {
	const targets: McpTarget[] = [];
	const trimmed = argument.startsWith("mcp__") ? argument.slice("mcp__".length) : argument;
	const sep = trimmed.indexOf("__");
	if (sep > 0) {
		targets.push({ server: normalizeMcpServer(trimmed.slice(0, sep)), op: trimmed.slice(sep + 2) });
	}
	for (const tool of registry) {
		if (!tool.name.startsWith("mcp__")) continue;
		const inner = tool.name.slice("mcp__".length);
		const cut = inner.indexOf("__");
		if (cut < 0) continue;
		const server = inner.slice(0, cut);
		const op = inner.slice(cut + 2);
		// The gateway resolves a bare operation name and a `<server>_<operation>` name as
		// readily as the canonical one; both are the same call, so both are gated.
		if (argument === tool.name || argument === op || argument === `${server}_${op}`) {
			targets.push({ server: normalizeMcpServer(server), op });
		}
	}
	return targets;
}

/**
 * Path-scope glob matching. `**` spans any number of segments (including none, so
 * `**&#47;*.test.ts` matches at the repo root), while `*` and `?` stay inside one segment.
 * Deliberately small: a scope entry is a path or a path with wildcards, not a pattern
 * language, and everything else is escaped literally.
 */
function globMatch(pattern: string, rel: string): boolean {
	let source = "";
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i] as string;
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					source += "(?:[^/]+/)*";
					i += 2;
				} else {
					source += ".*";
					i += 1;
				}
			} else {
				source += "[^/]*";
			}
		} else if (ch === "?") {
			source += "[^/]";
		} else if ("\\^$.|+()[]{}".includes(ch)) {
			source += `\\${ch}`;
		} else {
			source += ch;
		}
	}
	return new RegExp(`^${source}$`).test(rel);
}

// ---------------------------------------------------------------------------
// Bash policy — default-deny read-only allowlist
// ---------------------------------------------------------------------------

const DESTRUCTIVE_PATTERNS: RegExp[] = [
	/\brm\b/i,
	/\brmdir\b/i,
	/\bmv\b/i,
	/\bcp\b/i,
	/\bmkdir\b/i,
	/\btouch\b/i,
	/\bchmod\b/i,
	/\bchown\b/i,
	/\bchgrp\b/i,
	/\bln\b/i,
	/\btee\b/i,
	/\btruncate\b/i,
	/\bdd\b/i,
	/\bshred\b/i,
	/(^|[^<])>(?!>)/,
	/>>/,
	/\bnpm\s+(install|uninstall|update|ci|link|publish)/i,
	/\byarn\s+(add|remove|install|publish)/i,
	/\bpnpm\s+(add|remove|install|publish)/i,
	/\bpip\s+(install|uninstall)/i,
	/\bapt(-get)?\s+(install|remove|purge|update|upgrade)/i,
	/\bbrew\s+(install|uninstall|upgrade)/i,
	/\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|branch\s+-[dD]|stash|cherry-pick|revert|tag|init|clone)/i,
	/\bsudo\b/i,
	/\bsu\b/i,
	/\bkill\b/i,
	/\bpkill\b/i,
	/\bkillall\b/i,
	/\breboot\b/i,
	/\bshutdown\b/i,
	/\bsystemctl\s+(start|stop|restart|enable|disable)/i,
	/\bservice\s+\S+\s+(start|stop|restart)/i,
	/\b(vim?|nano|emacs|code|subl)\b/i,
	// Auto-rewriters: they edit files by design, so they are never read-only.
	// NB: a leading \b cannot match before "--", hence the (^|\s) form.
	/(^|\s)--snapshot-(update|clean)\b/,
	/(^|\s)--inline-snapshot=(update|create)\b/,
	/^\s*black\b(?!\s+--check)/,
	/^\s*ruff\s+(format|check)\b.*\s--fix\b/,
	/^\s*ruff\s+format\b(?!\s+--(check|diff))/,
	/^\s*(npx\s+)?(prettier|eslint)\b.*\s--(write|fix)\b/,
	/^\s*gofmt\s+-w\b/,
	/^\s*cargo\s+fmt\b(?!\s+--check)/,
	// Generators write source by convention; run them in a writing mode instead.
	/\bgen_[a-z0-9_]+\.py\b/,
	// GitHub CLI writes. The remote is readable in every mode, so its write side has to
	// be named here rather than assumed to be absent: the anchor is the subcommand
	// right after the command group, so `gh pr list --search review` stays a read while
	// `gh pr merge 1` does not — and a chained `… && gh pr merge 1` is caught wherever it
	// appears in the line.
	/\bgh\s+(pr|issue|release|repo|gist|workflow|run|label|secret|variable|ruleset|alias|auth|extension|ssh-key|gpg-key|codespace|project)\s+(create|delete|edit|rename|merge|close|reopen|comment|review|ready|lock|unlock|transfer|archive|unarchive|fork|sync|clone|checkout|switch|disable|enable|dispatch|upload|download|pin|unpin|add|remove|set|clear|rerun|cancel|approve|import|login|logout|refresh|restore|setup-token)\b/i,
	// `gh api` is a write the moment it carries a method or a field: `-X POST`,
	// `--method=DELETE`, `-f query=…` (GraphQL mutations ride the field flag).
	/\bgh\s+api\b[^|;&]*(\s(-X|--method)(\s|=)(POST|PUT|PATCH|DELETE)|\s(-f|-F|--field|--raw-field|--input)\b)/i,
];

const SAFE_PATTERNS: RegExp[] = [
	/^\s*cat\b/,
	/^\s*head\b/,
	/^\s*tail\b/,
	/^\s*less\b/,
	/^\s*more\b/,
	/^\s*grep\b/,
	/^\s*find\b/,
	/^\s*ls\b/,
	/^\s*pwd\b/,
	/^\s*echo\b/,
	/^\s*printf\b/,
	/^\s*wc\b/,
	/^\s*sort\b/,
	/^\s*uniq\b/,
	/^\s*diff\b/,
	/^\s*file\b/,
	/^\s*stat\b/,
	/^\s*du\b/,
	/^\s*df\b/,
	/^\s*tree\b/,
	/^\s*which\b/,
	/^\s*whereis\b/,
	/^\s*type\b/,
	/^\s*env\b/,
	/^\s*printenv\b/,
	/^\s*uname\b/,
	/^\s*whoami\b/,
	/^\s*id\b/,
	/^\s*date\b/,
	/^\s*uptime\b/,
	/^\s*ps\b/,
	/^\s*free\b/,
	/^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get)/i,
	/^\s*git\s+ls-/i,
	/^\s*npm\s+(list|ls|view|info|search|outdated|audit)/i,
	/^\s*yarn\s+(list|info|why|audit)/i,
	/^\s*node\s+--version/i,
	/^\s*python3?\s+--version/i,
	/^\s*curl\s/i,
	/^\s*jq\b/,
	/^\s*sed\s+-n/i,
	/^\s*awk\b/,
	/^\s*rg\b/,
	/^\s*fd\b/,
	/^\s*bat\b/,
	/^\s*eza\b/,
	// Execute-class: run the suite / linters / build to collect EVIDENCE. These
	// are allowed because they do not edit source by intent; the tracked-tree
	// audit below is what catches the ones that do it anyway.
	/^\s*pytest\b/,
	/^\s*python3?\s+-m\s+pytest\b/,
	/^\s*python3?\s+-m\s+(unittest|mypy|ruff|flake8)\b/,
	/^\s*python3?\s+-m\s+black\s+--check\b/,
	/^\s*make\s+(test|tests|test-[a-z0-9-]+|lint|check|test-zig|zig-build|zig-build-mpc)\b/,
	/^\s*ruff\s+(check|format\s+--(check|diff))\b/,
	/^\s*mypy\b/,
	/^\s*black\s+--check\b/,
	/^\s*(npx\s+(--no-install\s+)?)?tsc\s+(--noEmit|-p)\b/,
	/^\s*cargo\s+(test|nextest\s+run|check|build|clippy|metadata)\b/,
	/^\s*zig\s+build\b/,
	/^\s*go\s+(test|build|vet)\b/,
	/^\s*(npm|pnpm|yarn)\s+(--filter\s+\S+\s+)?(test|run\s+(test|lint|check|typecheck))/,
	/^\s*(vitest|jest)\b/,
	/^\s*bun\s+test\b/,
	// The repo's own wrapper: a suite is often `./scripts/test.sh` rather than a bare tool.
	// Running repository code is already trusted here — `pytest` imports `conftest.py` — so a
	// test/lint script is the same class of trust, and the tracked-tree audit is the control
	// for the ones that write by accident. The path must name a test/lint word and end in
	// `.sh`; the character class keeps a chain (`;`, `&&`, `|`, redirects) out of it, and the
	// name test is what stops `./scripts/deploy.sh` from inheriting this.
	/^\s*(bash\s+|sh\s+)?(\.\/)?[^\s;|&<>]*\b(test|tests|testing|spec|specs|check|lint|verify)\b[^\s;|&<>]*\.sh\b/,
	// The remote as evidence: a PR's diff, a run's log, an issue's text. Read
	// subcommands only — the writes they mirror are in DESTRUCTIVE_PATTERNS above.
	/^\s*gh\s+(pr|issue)\s+(view|list|diff|status|checks)\b/,
	/^\s*gh\s+(run|workflow)\s+(view|list|watch)\b/,
	/^\s*gh\s+(release|repo|label)\s+(view|list)\b/,
	/^\s*gh\s+search\s+(repos|issues|prs|code|commits|users)\b/,
	/^\s*gh\s+auth\s+status\b/,
	/^\s*gh\s+api\b/,
];

function isSafeCommand(command: string): boolean {
	const destructive = DESTRUCTIVE_PATTERNS.some((p) => p.test(command));
	const safe = SAFE_PATTERNS.some((p) => p.test(command)) || SAFE_PATTERNS.some((p) => p.test(unwrapRunner(command)));
	return !destructive && safe;
}

// `uv run <tool>` and `npx <tool>` are the same command as `<tool>`; a repo that runs its
// suite through a package manager should get the same answer as one that calls the tool
// directly. Only the flags those wrappers accept *before* the command are consumed, so
// `uv run python -c '…'` unwraps to `python -c '…'`, which the allowlist does not know and
// therefore refuses. The veto list still sees the whole original line.
function unwrapRunner(command: string): string {
	const m = command.match(/^\s*(?:uv\s+run|npx)\s+((?:--?[\w-]+(?:[= ]\S+)?\s+)*)(.*)$/);
	return m ? m[2] : command;
}

// ---------------------------------------------------------------------------
// Tracked-tree audit for safe (read-only) modes
// ---------------------------------------------------------------------------
//
// An allowlist cannot make a mode read-only on its own: execution is allowed
// here because it produces evidence, and `pytest` is on the list — but test
// fixtures can regenerate shared paths, including tracked generated sources
// (e.g. generated sources checked into the tree under a codegen/ directory). The invariant
// that actually matters is therefore "no TRACKED file changes", and that is
// checkable: snapshot the porcelain status plus a digest of the pending diff
// before an allowed bash call, re-check after it, and report any drift into
// the tool result. Report-only by design — the human decides what to keep.

interface TreeSnapshot {
	root: string;
	status: string[];
	dirtyDigest: string;
}

function git(root: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
			maxBuffer: 16 * 1024 * 1024,
		});
	} catch {
		return undefined;
	}
}

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function snapshotTree(root: string): TreeSnapshot | undefined {
	if (git(root, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return undefined;
	const status = (git(root, ["status", "--porcelain=v1", "-uno"]) ?? "")
		.split("\n")
		.filter(Boolean);
	// A command that edits an ALREADY-dirty file leaves its status line
	// unchanged, so also digest the pending diff. Only needed when dirty.
	const dirtyDigest = status.length
		? digest(
				(git(root, ["diff", "--binary"]) ?? "") +
					(git(root, ["diff", "--cached", "--binary"]) ?? ""),
			)
		: "";
	return { root, status, dirtyDigest };
}

/** Human-readable drift report, or undefined when the tracked tree is unchanged. */
function describeDrift(pre: TreeSnapshot, post: TreeSnapshot, modeLabel: string): string | undefined {
	const was = new Set(pre.status);
	// Status lines that did not exist before the command.
	const fresh = post.status.filter((line) => !was.has(line));
	// Already-dirty files whose CONTENT moved (status line would be identical).
	const dirtyMoved = pre.dirtyDigest !== "" && pre.dirtyDigest !== post.dirtyDigest;
	if (fresh.length === 0 && !dirtyMoved) return undefined;

	const paths = fresh.map((line) => line.slice(3).trim()).filter(Boolean);
	// Already-dirty files are the only candidates when no new status line appeared.
	const suspects = dirtyMoved && paths.length === 0
		? pre.status.map((line) => line.slice(3).trim()).filter(Boolean)
		: paths;
	const shown = suspects.slice(0, 8).join(", ");
	const more = suspects.length > 8 ? ` (+${suspects.length - 8} more)` : "";
	const lines = [
		paths.length
			? `⚠ ${modeLabel} audit — this command changed TRACKED files: ${shown}${more}.`
			: `⚠ ${modeLabel} audit — this command changed the content of files that were already uncommitted: ${shown}${more}.`,
		`${modeLabel} is read-only toward tracked files. Nothing was reverted.`,
		"Check `git status` / `git diff`. If this output was not intended, discard it deliberately in a writing mode — do not build on it.",
	];
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function agentModesExtension(pi: ExtensionAPI): void {
	const dir = extensionDir();
	let config = loadConfig(dir);

	let current: string | undefined;
	let baseTools: string[] | undefined;
	let prompts = new Map<string, string>();
	// bash toolCallId -> tracked-tree snapshot taken just before that command.
	const pendingAudits = new Map<string, { snapshot: TreeSnapshot; mode: string }>();
	// Set while another TUI extension draws the mode itself (the prompt box); the footer status
	// is then a duplicate, and dropped. Claimed once per session by the box, released on reload.
	let drawnElsewhere = false;

	function refreshPrompts(): void {
		prompts = new Map();
		for (const [name, mode] of Object.entries(config.modes)) {
			prompts.set(name, loadPrompt(dir, mode));
		}
	}
	refreshPrompts();

	// A prompt box has nothing to announce before the first mode, so it asks; answer with
	// whatever is current (nothing yet is a valid answer, published as `null`).
	pi.events.on(MODE_QUERY_CHANNEL, () => {
		publishMode();
	});

	// Read from load time, so a box that claims during its own session start is honoured by the
	// first mode this extension enters, whichever of the two starts first.
	pi.events.on(MODE_DISPLAY_CHANNEL, (data) => {
		if (isDisplayClaim(data)) drawnElsewhere = data.drawing;
	});

	function unique(names: string[]): string[] {
		return [...new Set(names)];
	}

	function toolsFor(name: string, activeAtCapture: string[]): string[] {
		const mode = config.modes[name];
		if (!mode) return activeAtCapture;
		const list =
			mode.keepExtensions === false
				? unique(mode.tools)
				: // union: keep whatever was already active (extensions included),
					// guarantee the mode's own tools
					unique([...(baseTools ?? activeAtCapture), ...mode.tools]);
		// dropTools is applied AFTER the union so keeping extensions cannot
		// smuggle back a tool the mode is meant to be without (edit/write).
		const drop = new Set(mode.dropTools ?? []);
		return drop.size ? list.filter((t) => !drop.has(t)) : list;
	}

	function publishMode(): void {
		if (!current) {
			pi.events.emit(MODE_STATE_CHANNEL, null);
			return;
		}
		const mode = config.modes[current];
		pi.events.emit(MODE_STATE_CHANNEL, {
			name: current,
			label: mode?.label ?? current,
			badge: mode?.badge ?? current,
			color: mode?.color ?? "accent",
		});
	}

	function updateStatus(ctx: ExtensionContext): void {
		publishMode();
		// The mode is drawn once: by the box when it claims it, by this footer status otherwise.
		// Clearing an already-set status matters for a later claim, and for quitting a mode.
		if (!current || drawnElsewhere) {
			ctx.ui.setStatus("agent-modes", undefined);
			return;
		}
		const mode = config.modes[current];
		const badge = mode?.badge ?? current;
		const color = mode?.color ?? "accent";
		ctx.ui.setStatus("agent-modes", ctx.ui.theme.fg(color as never, badge));
	}

	/**
	 * One phrasing for "this mode will not do that", used by every refusal. The model
	 * cannot press a key, so the hint has to say who can and how — and the same way
	 * every time, or the escape hatch looks mode-dependent.
	 */
	function modeEscape(): string {
		return `${config.cycleKey}, or /mode <name>`;
	}

	/**
	 * One refusal shape, so the escape hatch is worded identically wherever a guard
	 * fires. `tail` is the mode's own reason; `extra` carries something the model
	 * needs (the command, an example) that would break the sentence.
	 */
	function refuse(mode: ModeConfig, tail: string, extra?: string): { block: true; reason: string } {
		return {
			block: true,
			reason:
				`[${mode.label}] ${tail} ` +
				`Ask the user to switch modes (${modeEscape()}) if this is wanted.` +
				(extra ? `\n${extra}` : ""),
		};
	}

	function notify(ctx: ExtensionContext, message: string, type?: "info" | "warning" | "error"): void {
		if (!ctx.hasUI) return;
		ctx.ui.notify(message, type ?? "info");
	}

	/**
	 * The mode's prompt contract plus the live state line, rendered as one string.
	 * This is the body of the `<agent-mode>` system-prompt section.
	 */
	function modeContract(name: string, mode: ModeConfig): string {
		const prompt = prompts.get(name) ?? "";
		const state =
			`Mode \`${name}\` is active right now. Writes: ${writePolicy(mode)}. ` +
			`Shell: ${shellPolicy(mode)}. ` +
			`Remote: ${remotePolicy(mode)}. ` +
			`Active tools: ${pi.getActiveTools().join(", ")}.`;
		return prompt ? `${prompt}\n\n${state}` : state;
	}

	/**
	 * Announce a mode switch in the conversation itself.
	 *
	 * Enforcement lives in the tool schema and the guards, but neither tells the
	 * model that it changed: the transcript keeps the model's own earlier claims
	 * ("I'll write the file") while the tools those claims needed have silently
	 * gone, and a refusal then reads as a bug rather than as a new rule. This
	 * message is the missing half — what just changed, in the mode's own terms.
	 *
	 * `steer` mid-run because the new tool set is already live for the next
	 * request; when idle a plain message, which persists at once and starts no
	 * turn, so pressing a key never buys a model turn to acknowledge it.
	 *
	 * `toolsAfter` is passed in rather than read back from pi: a second switch can
	 * land inside this one's model swap, and this notice must describe the change
	 * it was asked about, not whatever is live by the time it is written.
	 */
	function announceSwitch(event: {
		from: string;
		to: string;
		toolsBefore: string[];
		toolsAfter: string[];
		appliedModel: string | undefined;
		/** True when this process did not perform the switch: a resume landed in a new mode. */
		restored: boolean;
		/** Whether a run was in flight when the switch was made, not when the notice is written. */
		idle: boolean;
	}): void {
		const { from, to, toolsBefore, toolsAfter, appliedModel, restored, idle } = event;
		const mode = config.modes[to];
		if (!mode) return;

		const dropped = toolsBefore.filter((t) => !toolsAfter.includes(t));
		const gained = toolsAfter.filter((t) => !toolsBefore.includes(t));

		const lines = [
			restored
				? `Mode restored: this session resumes in \`${to}\`, and was last in \`${from}\`. The permissions below apply from here.`
				: `Permission change: mode \`${from}\` → \`${to}\`.` ,
			"This supersedes anything earlier in this conversation about what you may do.",
			`- Writes: ${writePolicy(mode)}`,
			`- Shell: ${shellPolicy(mode)}`,
			`- Remote: ${remotePolicy(mode)}`,
		];
		if (dropped.length) lines.push(`- Tools removed: ${dropped.join(", ")}`);
		if (gained.length) lines.push(`- Tools added: ${gained.join(", ")}`);
		if (appliedModel) lines.push(`- Model: ${appliedModel}`);
		lines.push(
			"Work the previous mode allowed may now be refused. Do not retry a refused call — " +
				`say what it needs and let the user switch modes (${modeEscape()}).`,
		);

		// Idle: no options. `deliverAs: "nextTurn"` would only queue it in memory
		// until the next prompt, so a switch followed by `/exit` would lose the
		// record of what the model was told. A plain sendMessage appends to the
		// transcript at once and still starts no turn of its own.
		pi.sendMessage(
			{
				customType: "agent-modes",
				content: lines.join("\n"),
				display: true,
				details: { from, to, appliedModel, restored },
			},
			idle ? undefined : { deliverAs: "steer" },
		);
	}

	async function applyModel(name: string, ctx: ExtensionContext): Promise<string | undefined> {
		const mode = config.modes[name];
		// No model configured: leave whatever the session is using. This is the
		// shipped default — a package cannot know which providers a stranger has.
		if (!mode?.model) return undefined;

		const registry = ctx.modelRegistry as
			| {
					find?: (provider: string, id: string) => unknown;
					getAvailable?: () => { id?: string; provider?: string }[];
			  }
			| undefined;
		if (!registry) return undefined;

		const raw = mode.model;
		const slash = raw.indexOf("/");
		// "provider/id" is accepted, but only after the plain id has been tried:
		// some model ids contain a slash themselves.
		const attempts: { provider?: string; id: string }[] = [];
		if (config.provider) attempts.push({ provider: config.provider, id: raw });
		if (slash > 0) attempts.push({ provider: raw.slice(0, slash), id: raw.slice(slash + 1) });
		attempts.push({ id: raw });

		let model: { id?: string; provider?: string } | undefined;
		for (const attempt of attempts) {
			if (registry.find && (attempt.provider || !config.provider)) {
				const hit = registry.find(attempt.provider ?? "", attempt.id) as
					| { id?: string; provider?: string }
					| undefined;
				if (hit) {
					model = hit;
					break;
				}
			}
			const available = registry.getAvailable?.() ?? [];
			const scan = available.find(
				(m) => m.id === attempt.id && (!attempt.provider || m.provider === attempt.provider),
			);
			if (scan) {
				model = scan;
				break;
			}
		}

		if (!model) {
			notify(
				ctx,
				`agent-modes: model '${raw}' not found in this install — keeping the current model. ` +
					`Set it in ~/.pi/agent/agent-modes.json or <repo>/.pi/agent-modes.json.`,
				"warning",
			);
			return undefined;
		}

		const active = ctx.model as { id?: string } | undefined;
		if (active?.id === model.id) return model.id;

		// Await the swap so callers can report the model that ACTUALLY landed.
		// Previously this was fire-and-forget and setMode printed mode.model from
		// config, so a failed/no-op switch still announced the configured model
		// while the footer (live session state) showed the real one.
		try {
			const ok = (await pi.setModel(model as never)) as boolean;
			if (!ok) {
				notify(
					ctx,
					`agent-modes: no credentials for '${mode.model}' — model unchanged`,
					"warning",
				);
				return undefined;
			}
			return model.id;
		} catch (err: unknown) {
			notify(
				ctx,
				`agent-modes: model switch failed (${err instanceof Error ? err.message : String(err)})`,
				"warning",
			);
			return undefined;
		}
	}

	function persist(): void {
		pi.appendEntry("agent-modes", { mode: current });
	}

	/**
	 * Switches run one at a time.
	 *
	 * `applyModel` awaits `pi.setModel`, which resolves only once the provider swap
	 * has landed. Two keystrokes inside that window used to interleave: the tool
	 * sets, entries and notices of two modes mixed, and the *later-resolving* swap
	 * won the model while the later switch owned the mode — leaving the session on
	 * a model the active mode never asked for, with a notice that said otherwise.
	 * Serializing makes "the last switch is the truth" true by construction.
	 */
	let switchQueue: Promise<void> = Promise.resolve();
	/**
	 * The last mode a caller asked for, recorded synchronously because `current` only
	 * moves once the queued switch runs. Key repeats arrive as one stdin chunk and pi
	 * dispatches them synchronously, so two `alt+a` presses in a burst would both
	 * compute "the next mode" from a `current` neither of them has changed yet and
	 * land on the same mode — advancing one step for two presses.
	 */
	let requestedMode: string | undefined;

	/** The mode the user is heading for: the queued one if a switch is pending. */
	function intendedMode(): string | undefined {
		return requestedMode ?? current;
	}

	function setMode(
		name: string,
		ctx: ExtensionContext,
		opts?: { quiet?: boolean; from?: string },
	): Promise<void> {
		const mode = config.modes[name];
		if (!mode) {
			ctx.ui.notify(
				`agent-modes: unknown mode '${name}' (have: ${Object.keys(config.modes).join(", ")})`,
				"error",
			);
			return Promise.resolve();
		}

		requestedMode = name;
		const run = switchQueue.then(
			() => applyMode(name, ctx, opts),
			() => applyMode(name, ctx, opts),
		);
		// Returned already-caught: a caller that ignores the promise (every shortcut and
		// command handler does) must not produce an unhandled rejection when a switch
		// throws, and a thrown switch must not wedge every later one.
		const settled = run.then(
			() => clearRequested(name),
			() => clearRequested(name),
		);
		switchQueue = settled;
		return settled;
	}

	function clearRequested(name: string): void {
		if (requestedMode === name) requestedMode = undefined;
	}

	async function applyMode(
		name: string,
		ctx: ExtensionContext,
		opts?: { quiet?: boolean; from?: string },
	): Promise<void> {
		const mode = config.modes[name];
		if (!mode) return;

		// Capture the pre-mode tool set once, so build/yolo can restore it.
		if (baseTools === undefined) baseTools = pi.getActiveTools();

		// A switch performed by this process knows the mode it came from; a restore
		// passed `opts.from` instead because this process never had one.
		const currentBeforeRun = current;

		// Captured before the switch so the notice can name the exact tools the
		// model is losing, rather than re-deriving them from two profiles. `from`
		// lets a caller (session_start restoring a session) name the mode the
		// transcript last knew about, which this process never entered itself.
		const previous = current ?? opts?.from;
		const toolsBefore = pi.getActiveTools();
		const toolsAfter = toolsFor(name, toolsBefore);
		// Read before the model swap: the notice describes the moment of the switch, and
		// a slow swap must not reclassify a mid-run switch as an idle one (or the other
		// way round) by the time the notice is written.
		const idleAtSwitch = ctx.isIdle();

		current = name;
		pi.setActiveTools(toolsAfter);
		// Await the model swap BEFORE announcing, so the toast reports reality
		// rather than the configured intent. See applyModel.
		const applied = await applyModel(name, ctx);
		updateStatus(ctx);
		persist();

		if (previous && previous !== name) {
			announceSwitch({
				from: previous,
				to: name,
				toolsBefore,
				toolsAfter,
				appliedModel: applied,
				restored: Boolean(opts?.from) && !currentBeforeRun,
				idle: idleAtSwitch,
			});
		}

		if (!opts?.quiet) {
			const modelNote = applied ? ` · model ${applied}` : " · model unchanged";
			const bashNote = mode.bash === "none" ? " · shell off" : "";
			ctx.ui.notify(`Mode: ${mode.label}${modelNote}${bashNote}`, "info");
		}
	}

	function cycle(ctx: ExtensionContext): void {
		const order = config.order.filter((n) => config.modes[n]);
		if (order.length === 0) return;
		// From the intended mode, not the applied one: a burst of presses must advance a
		// step each, and the applied mode only moves once the queued switch runs.
		const base = intendedMode();
		const idx = base ? order.indexOf(base) : -1;
		const next = order[(idx + 1) % order.length];
		if (next) setMode(next, ctx);
	}

	// --- flag ---------------------------------------------------------------
	// The list names the modes that always exist (the built-in profile) and points at the
	// rest, because this runs before `config.json` is loaded: a hand-written list went stale
	// twice — it still named a mode that had left the cycle, and never learned a new one.
	const builtinModes = `${Object.keys(DEFAULTS.modes).join("|")}, or any mode in config.json`;
	pi.registerFlag("agent-mode", {
		description: `Start in a given agent mode (${builtinModes})`,
		type: "string",
		default: "",
	});

	// --- commands -----------------------------------------------------------
	pi.registerCommand("mode", {
		description: `Show or switch the agent mode (${builtinModes})`,
		handler: async (args, ctx) => {
			const requested = args?.trim().toLowerCase();
			if (requested) {
				setMode(requested, ctx);
				return;
			}
			// The menu lists the cycle in cycle order, then any mode a profile defines outside
			// it: a mode out of `order` has no step and no jump key, but it is still switchable.
			const cycle = config.order.filter((n) => config.modes[n]);
			const listed = [...cycle, ...Object.keys(config.modes).filter((n) => !cycle.includes(n))];
			const labels = listed.map((n) => {
				const m = config.modes[n];
				const model = m?.model ? ` — ${m.model}` : "";
				const marker = n === current ? " (current)" : "";
				const off = cycle.includes(n) ? "" : " (not in the cycle)";
				return `${m?.label ?? n}${off}${model}${marker}`;
			});
			const choice = await ctx.ui.select("Agent mode", labels);
			if (!choice) return;
			const picked = listed[labels.indexOf(choice)];
			if (picked) setMode(picked, ctx);
		},
	});

	// --- shortcuts ----------------------------------------------------------
	// alt+a cycles (config.json cycleKey). Deliberately NOT "tab": extension
	// shortcuts are consulted BEFORE editor keybindings AND before autocomplete,
	// so binding "tab" silently steals the accept-completion key from
	// tui.input.tab (defaultKeys "tab", "Tab / autocomplete"). alt+a collides
	// with nothing in pi's default set and is not a reserved binding.
	pi.registerShortcut(config.cycleKey as never, {
		description: "Cycle agent mode",
		handler: async (ctx) => {
			cycle(ctx);
		},
	});

	pi.registerShortcut("ctrl+shift+m" as never, {
		description: "Toggle oracle / build",
		handler: async (ctx) => {
			setMode(intendedMode() === "oracle" ? "build" : "oracle", ctx);
		},
	});

	const order = config.order.filter((n) => config.modes[n]);
	order.slice(0, 5).forEach((name, i) => {
		pi.registerShortcut(`ctrl+${i + 1}` as never, {
			description: `Switch to ${name} mode`,
			handler: async (ctx) => {
				setMode(name, ctx);
			},
		});
	});

	// --- enforcement --------------------------------------------------------
	const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"]);

	/** The live registry, for resolving a bare gateway target to its server. Never throws. */
	function safeGetAllTools(): { name: string }[] {
		try {
			return pi.getAllTools() ?? [];
		} catch {
			return [];
		}
	}

	/** Repo-relative, forward-slashed path for a tool's file argument; undefined if outside the tree. */
	function relPath(raw: string): string | undefined {
		if (!raw.trim()) return undefined;
		const abs = path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
		const rel = path.relative(process.cwd(), abs);
		if (rel === "" || rel.startsWith("..")) return undefined;
		return rel.split(path.sep).join("/");
	}

	// Does one scope entry cover `rel`? Two shapes, because a scope names two different
	// things:
	//   - a plain entry is a path PREFIX ("tests" covers "tests/x.py" and "tests" itself),
	//   - an entry containing `*` or `?` is a GLOB: a double star spans any number of
	//     segments, `*` and `?` stay inside one. So `src/**/*.test.ts` reaches a colocated
	//     test file at any depth while `src/*.ts` does not reach `src/deep/x.ts`.
	// The glob form is what lets one boundary serve both lanes: `build` denies it and
	// `test` allows it, and most suites live beside the code they cover.
	// (Line comments on purpose: a doc block cannot contain the glob `**` followed by a
	// slash, because that two-character pair ends the comment.)
	function entryCovers(rel: string, entry: string): boolean {
		const p = entry.replace(/^\.\//, "").replace(/\/+$/, "");
		if (p === "" || p === "." || p === "*") return true;
		if (!p.includes("*") && !p.includes("?")) return rel === p || rel.startsWith(`${p}/`);
		return globMatch(p, rel);
	}

	function inScope(rel: string, scope: string[]): boolean {
		return scope.some((entry) => entryCovers(rel, entry));
	}

	pi.on("tool_call", async (event) => {
		if (!current) return;
		const mode = config.modes[current];
		if (!mode) return;

		if (WRITE_TOOLS.has(event.toolName)) {
			const raw = String((event.input as { path?: unknown }).path ?? "");
			const rel = relPath(raw);

			// writeScope: [] means the mode cannot write at all; a non-empty list is an
			// allowlist. Either way this is enforced here as well as by removing the
			// tool, because an injected instruction can still name a tool that is gone
			// from a different context.
			if (mode.writeScope !== undefined) {
				if (mode.writeScope.length === 0) {
					return refuse(mode, `refused: write to '${raw || "(no path)"}' — this mode is read-only toward the repo.`);
				}
				if (!rel || !inScope(rel, mode.writeScope)) {
					return refuse(
						mode,
						`refused: write to '${rel ?? raw}' — this mode writes only ${mode.writeScope.join(", ")}.`,
					);
				}
			}

			// writeDeny wins over scope and over keepExtensions: the frozen test surface
			// is not a place a build lane edits, whatever else it may touch.
			if (mode.writeDeny?.length && rel && inScope(rel, mode.writeDeny)) {
				// Through refuse(), like every other guard: the escape hatch is the one thing
				// a refusal must never be the only site to omit.
				return refuse(
					mode,
					`refused: write to '${rel}' — ` +
						(mode.writeDenyReason ??
							`the frozen test surface is locked (${mode.writeDeny.join(", ")}). ` +
								`A test changes only by a recorded amendment; a build lane never edits one.`),
				);
			}
		}

		// A server a read-only mode may only read is gated by operation name, because the
		// adapter exposes one namespace proxy per server rather than one tool per
		// operation: removing the proxy would remove the reads too, so the guard is what
		// separates a PR's diff from a merge.
		const remoteWrite = readOnlyMcpWrite(mode, event.toolName, event.input, safeGetAllTools);
		if (remoteWrite) {
			return refuse(
				mode,
				`refused: '${remoteWrite.op || "(unnamed)"}' on ${remoteWrite.server} writes to the remote — ` +
					`this mode reads ${(mode.mcpReadOnly ?? []).join(", ")}; it does not create, push, comment or merge.`,
				`Reads are get_/list_/search_ operations, and the consolidated <resource>_read, _get and _list forms. Writing the remote is a write mode's job.`,
			);
		}

		if (event.toolName !== "bash") return;
		if (mode.bash === "all") return;

		if (mode.bash === "none") {
			return refuse(mode, "shell access is disabled in this mode.");
		}

		const command = String((event.input as { command?: unknown }).command ?? "");
		if (!isSafeCommand(command)) {
			return refuse(
				mode,
				"command blocked — not on the read-only allowlist of this mode.",
				`Command: ${command}`,
			);
		}

		// Allowed. Remember the tracked tree so tool_result can report drift the
		// command caused (report-only; nothing is reverted behind the user's back).
		if (event.toolCallId) {
			const snapshot = snapshotTree(process.cwd());
			if (snapshot) {
				if (pendingAudits.size >= 32) pendingAudits.clear();
				pendingAudits.set(event.toolCallId, { snapshot, mode: mode.label });
			}
		}
	});

	// --- tracked-tree audit (safe modes) ------------------------------------
	// Execution is what makes oracle useful, but it must not leave a changed
	// tracked file behind unnoticed. Append the drift to the command's own
	// result so the agent sees it before it reasons on top of it.
	pi.on("tool_result", async (event, ctx) => {
		const pending = pendingAudits.get(event.toolCallId);
		if (!pending) return;
		pendingAudits.delete(event.toolCallId);
		if (event.toolName !== "bash") return;

		const post = snapshotTree(pending.snapshot.root);
		if (!post) return;
		const drift = describeDrift(pending.snapshot, post, pending.mode);
		if (!drift) return;

		// The model sees the appended text; the human gets a toast, because a
		// tool result is easy to skim past and this is the one event that breaks
		// the read-only contract.
		if (ctx.hasUI) ctx.ui.notify(drift.split("\n")[0] as string, "warning");

		return { content: [...event.content, { type: "text" as const, text: drift }] };
	});

	// --- prompt contract ----------------------------------------------------
	// The contract ships as a TAGGED SECTION rather than a forced prompt, so a
	// switch reaches the model as "the <agent-mode> section changed": pi diffs the
	// sections it already sent against these, patches only the difference, and
	// keeps its own tool-change declarations. Why that matters is in the README
	// ("What the model is told when the mode changes") — one place, not three.
	pi.on("before_agent_start", async (event) => {
		if (!current) return;
		const mode = config.modes[current];
		if (!mode) return;

		const contract = modeContract(current, mode);
		const options = event.systemPromptOptions as typeof event.systemPromptOptions | undefined;
		if (!options?.sections) {
			// pi before structured prompt options: appending is the only way to publish
			// the contract, at the cost of the full-prompt replacement.
			return { systemPrompt: `${event.systemPrompt}\n\n---\n${contract}` };
		}
		options.sections[SECTION_TAG] = contract;
	});

	// --- lifecycle ----------------------------------------------------------
	pi.on("session_start", async (_event, ctx) => {
		config = loadConfig(dir);
		refreshPrompts();
		baseTools = undefined;

		const entries = ctx.sessionManager.getEntries();
		const last = entries
			.filter(
				(e: { type: string; customType?: string }) =>
					e.type === "custom" && e.customType === "agent-modes",
			)
			.pop() as { data?: { mode?: string } } | undefined;

		const flag = pi.getFlag("agent-mode");
		const requested =
			typeof flag === "string" && flag.trim() ? flag.trim().toLowerCase() : undefined;

		// Fallback chain: --agent-mode flag, then the mode persisted for THIS
		// session, then config.default. An unknown name in any slot falls through
		// to the next instead of leaving the session mode-less.
		const persisted = last?.data?.mode;
		const target =
			(requested && config.modes[requested] ? requested : undefined) ??
			(persisted && config.modes[persisted] ? persisted : undefined) ??
			(config.default && config.modes[config.default] ? config.default : undefined);

		if (target) {
			// On a resume the transcript already holds the model's own claims about
			// what it may do, and this process never entered the mode it was in — so
			// hand `setMode` the persisted mode as the one to supersede. Silent when
			// the mode is unchanged (the usual resume) and on a session with no
			// conversation in it yet. Reads pi's own projection rather than guessing at
			// entry shapes, and counts only words a user or the model actually said: this
			// extension's own `custom` notices are not claims to supersede, so a session
			// where the user only cycled modes announces nothing on resume.
			const hasConversation = ctx.sessionManager
				.buildSessionProjection()
				.messages.some(
						(message: { role: string }) => message.role === "user" || message.role === "assistant",
				);
			setMode(target, ctx, { quiet: !requested, from: hasConversation ? persisted : undefined });
		} else {
			updateStatus(ctx);
		}
	});
}
