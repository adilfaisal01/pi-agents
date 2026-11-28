/**
 * Prompt box extension: replaces Pi's main editor with the boxed style from doc/ui.md.
 *
 * Usage: pi -e .
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { RgbColor, TUI } from "@earendil-works/pi-tui";

import { getConfigFilePath, loadConfigFile } from "./config.ts";
import { AGENT_MODE_STATUS_KEY, announceModeDisplay, modeColor, trackModeState } from "./mode-state.ts";
import { findPromptThinkingLevel } from "./prompt-thinking-level.ts";
import { findRoutedModel } from "./routed-model.ts";
import { watchTerminalBackground } from "./terminal-background.ts";
import { type ChatMessageStyle, styleChatMessages } from "./ui/chat-messages.ts";
import { computeBoxColors, type ReadBoxColors } from "./ui/colors.ts";
import { findPiContainers, padPiContainers } from "./ui/padded-containers.ts";
import { findBuiltInFooter, PaddedFooter } from "./ui/padded-footer.ts";
import { PromptBoxEditor, type RenderStatus } from "./ui/prompt-box-editor.ts";
import { readScrollbarPadding } from "./ui/scrollbar-padding.ts";
import { formatStatus, readRoutedLevelColor } from "./ui/status-line.ts";

type ThinkingLevel = Parameters<Theme["getThinkingBorderColor"]>[0];

/**
 * Registers the prompt box editor for every session.
 */
export default function promptBox(pi: ExtensionAPI): void {
	// Listens from load time, so a mode published in another extension's session start is not missed
	const modeState = trackModeState(pi);
	let restoreContainers: (() => void) | undefined;
	let restoreChatMessages: (() => void) | undefined;
	let stopWatchingBackground: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		const renderStatus: RenderStatus = (barColor, bashMode) =>
			formatStatus({
				theme: ctx.ui.theme,
				levelColor: barColor,
				bashMode,
				model: ctx.model,
				getProviderName: (provider) => ctx.modelRegistry.getProviderDisplayName(provider),
				thinkingLevel: pi.getThinkingLevel(),
				routedModel: findRoutedModel(ctx),
				mode: modeState.current(),
			});

		let terminalBackground: RgbColor | undefined;
		const readBoxColors: ReadBoxColors = () =>
			computeBoxColors(terminalBackground, ctx.ui.theme.appearance, ctx.ui.theme.getColorMode());

		let editorTui: TUI | undefined;
		let editor: PromptBoxEditor | undefined;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			editorTui = tui;
			const readRightPadding = () => readScrollbarPadding(tui);
			const readBusyColor = () => readRoutedLevelColor(ctx.ui.theme, findRoutedModel(ctx));
			// The accent bar carries the agent mode instead of the thinking level, which the status line shows
			const readModeBarColor = () => {
				const mode = modeState.current();
				return mode ? modeColor(ctx.ui.theme, mode.color) : undefined;
			};
			editor = new PromptBoxEditor(tui, theme, keybindings,
				renderStatus,
				readBoxColors,
				readRightPadding,
				readBusyColor,
				readModeBarColor,
			);
			return editor;
		});

		// Pi calls the editor factory synchronously, so both are set here in TUI mode only
		if (!editorTui || !editor)
			return;

		// The box draws the mode, so agent-modes stops writing its footer status and takes back the copy it
		// may already have written for this session: extensions start in install order and its handler can run
		// before this one, so the claim alone would leave the badge showing twice until the next switch.
		announceModeDisplay(pi, true);
		ctx.ui.setStatus(AGENT_MODE_STATUS_KEY, undefined);

		// Read on every session start, so a reload applies a changed file
		const { config, warnings } = loadConfigFile(getConfigFilePath());
		for (const warning of warnings)
			ctx.ui.notify(warning, "warning");

		stopWatchingBackground = watchTerminalBackground(editorTui, (background) => {
			terminalBackground = background;
			editorTui?.requestRender();
		});

		restoreContainers = padPiContainers(editorTui, editor);

		// A message sent in this session has no entry id yet and gets the current level
		const resolveBarColor: ChatMessageStyle["resolveBarColor"] = (messageId) => {
			const promptLevel = messageId ? findPromptThinkingLevel(ctx.sessionManager, messageId) : undefined;
			// The session keeps levels as plain strings; Pi's theme draws an unknown level as `off`
			const level = (promptLevel ?? pi.getThinkingLevel()) as ThinkingLevel;

			return (text) => ctx.ui.theme.getThinkingBorderColor(level)(text);
		};
		const chat = config.userMessageBoxes ? findPiContainers(editorTui, editor)?.chat : undefined;
		if (chat)
			restoreChatMessages = styleChatMessages(chat, { readBoxColors, resolveBarColor, indent: config.userMessageIndent });

		// Search before setFooter(): it removes the current footer from the tree before calling the factory
		const builtInFooter = findBuiltInFooter(editorTui);
		if (!builtInFooter)
			return;

		const readModelState = () => ({
			model: ctx.model,
			thinkingLevel: pi.getThinkingLevel(),
			routedModel: findRoutedModel(ctx),
		});
		ctx.ui.setFooter((tui) => new PaddedFooter(builtInFooter, readModelState, () => readScrollbarPadding(tui)));
	});

	pi.on("session_shutdown", (event) => {
		stopWatchingBackground?.();
		stopWatchingBackground = undefined;

		// Pi keeps its containers across extension reloads and session changes, so remove the padding and the
		// message styling for the next extension instance; on quit they stay, as Pi may still print the transcript
		if (event.reason !== "quit") {
			// No box is drawing the mode any more, so agent-modes takes the footer status back
			announceModeDisplay(pi, false);
			restoreContainers?.();
			restoreChatMessages?.();
		}

		restoreContainers = undefined;
		restoreChatMessages = undefined;
	});
}
