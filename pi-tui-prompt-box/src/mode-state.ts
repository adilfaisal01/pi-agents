/**
 * Agent mode shown inside the prompt box.
 *
 * The agent-modes extension owns the mode, its label, its badge and its colour; this module only listens to
 * Pi's shared event bus (`pi.events`), so neither extension imports the other. The bus does not replay, and
 * extensions load in no guaranteed order, so this side asks for the current mode on every session start
 * instead of waiting for the first switch.
 */

import type { ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

/** Channel agent-modes publishes the active mode on; the payload is a `ModeState`, or `null` for no mode. */
export const MODE_STATE_CHANNEL = "agent-modes:state";
/** Channel this extension emits once per session to ask agent-modes for the mode it is already in. */
export const MODE_QUERY_CHANNEL = "agent-modes:query";
/** Channel this extension tells agent-modes on: it draws the mode itself, so the footer status would be a copy. */
export const MODE_DISPLAY_CHANNEL = "agent-modes:display";

/**
 * Key agent-modes publishes its footer status under, so the box can take back a copy written earlier in the
 * same session. Pi keeps status keys in one namespace, and extension start order is install order.
 */
export const AGENT_MODE_STATUS_KEY = "agent-modes";

/**
 * What this extension reports on {@link MODE_DISPLAY_CHANNEL}.
 */
export interface ModeDisplayClaim {
	/** Who draws it; fixed here, so agent-modes can tell this box from another consumer. */
	claimant: "prompt-box";
	/** `true` while the box draws the mode; `false` when it lets go (reload, session end). */
	drawing: boolean;
}

/**
 * The active agent mode, as agent-modes describes it.
 */
export interface ModeState {
	/** Mode id, for example `build`. */
	name: string;
	/** Name shown to the user, for example `build`. */
	label: string;
	/** Badge with the mode's own icon, for example `🔨 build`; rendered as given. */
	badge: string;
	/** Theme token for the badge and the accent bar, for example `success`; `accent` when unknown. */
	color: string;
}

/**
 * Reads the mode the box should show; called on every render, so a switch shows up on the next frame.
 */
export interface ModeReader {
	current(): ModeState | undefined;
}

/**
 * Returns `true` for a complete mode payload; anything else, including `null` and a partial object from a
 * future agent-modes version, is treated as "no mode" rather than rendered half-empty.
 */
export function isModeState(value: unknown): value is ModeState {
	if (typeof value !== "object" || value === null)
		return false;

	const candidate = value as Partial<Record<keyof ModeState, unknown>>;
	return (
		typeof candidate.name === "string" &&
		typeof candidate.label === "string" &&
		typeof candidate.badge === "string" &&
		typeof candidate.color === "string"
	);
}

/**
 * Returns the styling of a mode colour token, for the badge and the accent bar.
 *
 * The token comes from agent-modes configuration, so it can name a token this theme does not have; `fg()`
 * throws on an unknown token, so an unusable one falls back to `accent` instead of breaking the frame.
 */
export function modeColor(theme: Theme, token: string): (text: string) => string {
	const usable = isForegroundToken(theme, token) ? token : "accent";
	return (text: string) => theme.fg(usable as ThemeColor, text);
}

/**
 * Tells whether `token` is a colour this theme can paint a foreground with.
 */
function isForegroundToken(theme: Theme, token: string): boolean {
	try {
		theme.getFgAnsi(token as ThemeColor);
		return true;
	} catch {
		return false;
	}
}

/**
 * Tells agent-modes whether the box is drawing the mode, so that its footer status shows the mode only where
 * nothing else does: RPC and print mode have no box, and there the status is the only place it appears.
 */
export function announceModeDisplay(pi: ExtensionAPI, drawing: boolean): void {
	const claim: ModeDisplayClaim = { claimant: "prompt-box", drawing };
	pi.events.emit(MODE_DISPLAY_CHANNEL, claim);
}

/**
 * Subscribes to the mode channel and asks for the current mode whenever a session starts.
 *
 * The subscription is made when the extension loads, before any session start, so a mode published by
 * agent-modes in its own session start is not missed whichever extension starts first.
 */
export function trackModeState(pi: ExtensionAPI): ModeReader {
	let current: ModeState | undefined;

	pi.events.on(MODE_STATE_CHANNEL, (data) => {
		current = isModeState(data) ? data : undefined;
	});

	pi.on("session_start", () => {
		pi.events.emit(MODE_QUERY_CHANNEL, undefined);
	});

	return { current: () => current };
}
