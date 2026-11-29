/**
 * /queue — the slash-command form of Alt+Enter.
 *
 * Pi already has the queue this needs: a follow-up message waits for the agent to
 * finish its current task, and `followUpMode: "one-at-a-time"` (the default)
 * delivers one queued task per completion, so several /queue calls chain in order.
 * Escape returns queued messages to the editor and Alt+Up restores them, both
 * natively. Nothing here reimplements any of that.
 *
 * What this adds on top is one instruction in the queued text: add the task to the
 * todo list before starting it. It has to ride in the message, because a command
 * handler cannot call a tool — `ctx.executeTool()` exists only on
 * `ExtensionToolContext` (a tool's `execute()`), while command handlers get
 * `ExtensionCommandContext`, which has no tool-calling API at all. So the todo item
 * is created by the model when the follow-up is delivered, not at queue time.
 *
 * No state, no lifecycle handlers, no tools, no imports from a todo package: the
 * command queues a message and returns.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Appended to every queued task. Phrased to degrade quietly for someone running
 * without a todo tool, while still naming the exact call for the model that has one.
 */
export const TODO_INSTRUCTION =
	"Add this as one new pending item on your todo list (the `todo` tool, action `create`) if you have that tool, then start it. Do not re-plan or rewrite items already on the list.";

/** The message a queued task becomes: the task itself, then the todo instruction. */
export function queuedMessage(task: string): string {
	return `Queued task: ${task}\n\n${TODO_INSTRUCTION}`;
}

export default function (pi: ExtensionAPI): void {
	pi.registerCommand("queue", {
		description: "Start this right after the current task (Alt+Enter), with a todo item",
		handler: async (args, ctx) => {
			const task = args.trim();
			if (!task) {
				if (ctx.hasUI) ctx.ui.notify("Usage: /queue <task>", "warning");
				return;
			}

			const message = queuedMessage(task);
			// No `expandPromptTemplates`: a task that starts with "/" is a task, not a command.
			if (ctx.isIdle()) {
				pi.sendUserMessage(message);
				if (ctx.hasUI) ctx.ui.notify("Starting now.", "info");
			} else {
				pi.sendUserMessage(message, { deliverAs: "followUp" });
				if (ctx.hasUI) ctx.ui.notify("Queued — starts when the current task finishes.", "info");
			}
		},
	});
}
