# pi-tui-prompt-box

<p align="center">
  <img width="456" src="https://media.githubusercontent.com/media/dimk90/pi-tui-prompt-box/e0ae300ca7aea2ed2d873e6c7d544951dc6b0564/doc/images/pi-tui-prompt-box.png" alt="pi-tui-prompt-box preview">
  <br>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="License: MIT"></a>
  <a href="https://pi.dev/packages/pi-tui-prompt-box"><img src="https://img.shields.io/badge/Pi-Package-6366F1?style=flat-square" alt="Pi Package"></a>
  <a href="https://www.npmjs.com/package/pi-tui-prompt-box"><img src="https://img.shields.io/npm/v/pi-tui-prompt-box?style=flat-square&amp;logoColor=white" alt="npm version"></a>
</p>

<br>

An alternative style for the prompt input in [Pi](https://pi.dev): a filled
prompt box with the model, thinking level, and busy indicator inside.

> **Local fork.** This copy lives in [`pi-agents`](../) rather than npm, because it adds the
> agent mode badge and the mode-coloured accent bar (see [Agent mode](#agent-mode)). It is
> upstream 0.3.0 of [pi-tui-prompt-box](https://github.com/dimk90/pi-tui-prompt-box) plus that
> one addition, which is also why the footer no longer repeats the mode; re-apply it when
> syncing from upstream.

Your messages in the chat are drawn as the same boxes, which is
[optional](#configuration). Other TUI components are only moved to line up
with the prompt box. Their content and styling stay unchanged.

It is a building block, not a full theme: combine it with your favorite footer,
completion menu, or any other styling extension.

## Demo: `Mode Colors`

The accent bar and spinner colors show the selected thinking level:

![Demo: Mode Colors](https://media.githubusercontent.com/media/dimk90/pi-tui-prompt-box/223e886159cc7ceac90eea2b22c776daef77c19b/doc/images/outline-color.gif)

## Demo: `Message Colors`

Each message in the chat keeps the color of the thinking level it was sent with:

![Demo: Message Colors](https://media.githubusercontent.com/media/dimk90/pi-tui-prompt-box/442bc8dc44b4e230bd6f958024ac963476a8cc39/doc/images/user-messages.gif)

## Demo: `Message Indent`

Set [`userMessageIndent`](#configuration) to move your messages right, for a
messenger-like look:

![Demo: Message Indent](https://media.githubusercontent.com/media/dimk90/pi-tui-prompt-box/91505398fbf379576202b4978edff7535d375c55/doc/images/user-message-indent.gif)

## Agent mode

When the [`agent-modes`](../v-model-agents/) extension is loaded, the box shows the active
mode before the model and paints the accent bar in that mode's colour:

```
┃
┃ 🔨 build  deepseek-v4.1-flash Ollama Cloud · high ⟳
┃▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
```

The thinking level keeps its own colour in the status text, so nothing is lost from the bar.
With no mode set, or without that extension, the box looks and behaves exactly as upstream.

The mode is shown **once**: while this box draws it, `agent-modes` stops writing its footer status,
so the badge does not appear twice. Sessions that have no box — RPC and print mode — keep that
footer status, which is where the mode appears there (`"method":"setStatus"`,
`"statusKey":"agent-modes"` in the RPC stream).

The two extensions never import each other; the mode crosses on `pi.events`:

| channel | direction | payload |
| --- | --- | --- |
| `agent-modes:state` | agent-modes → this extension | `{ name, label, badge, color }`, or `null` |
| `agent-modes:query` | this extension → agent-modes | emitted once per session; answered on the channel above |
| `agent-modes:display` | this extension → agent-modes | `{ claimant: "prompt-box", drawing: true }` while the box draws the mode; `false` when it lets go (reload) |

A colour token the active theme does not define falls back to `accent` rather than throwing
(`Theme.fg` throws on an unknown token).

Extension start order is install order, so `agent-modes` can write its footer status before this
box claims the display. The claim therefore also clears the `agent-modes` status key it supersedes
(pi keeps status keys in one namespace), or the badge would stay doubled until the next switch.
Below the box's minimum width the status line is not drawn at all — the fallback keeps Pi's own
borders — and the mode is then not visible in the TUI either.

## Install

This fork is not published on its own — it ships inside `@adilfaisal01/pi-agents`, so the box
arrives with the rest of the workspace instead of as a second, path-installed package:

```bash
pi install git:github.com/adilfaisal01/pi-agents@vX.Y.Z   # one package, includes this fork
```

Working on the box itself, load it from disk for a session instead:

```bash
pi -e .                          # this fork alone
pi -e ..                         # the whole package, the way an install sees it
```

Typecheck it after changing it (`tsc` is not otherwise needed at runtime):

```bash
./prepare-types.sh && tsc -p tsconfig.json
```

## What It Changes

- Moves the chat, widgets, dialogs, and footer right so they line up with the
  prompt box.

- Removes the model, provider, and thinking level from the default footer, as the
  prompt box already shows them. Custom footers stay unchanged.

- Moves Pi's busy indicator (spinner and message) into the prompt box. Custom
  spinner widgets stay unchanged.

- Shows the agent mode (from the `agent-modes` extension) in the status line and paints the
  accent bar in the mode's colour; see [Agent mode](#agent-mode).

- Draws your messages in the chat as prompt boxes, colored by the thinking level
  they were sent with, and hides Pi's `Thinking level` chat status. This is
  [optional](#configuration).

## Configuration

Save overrides in `~/.pi/agent/extensions/pi-tui-prompt-box.json` and run `/reload`.

```jsonc
{
  // Draw user messages in the chat as boxes and hide Pi's thinking level status.
  "userMessageBoxes": true,
  // Add this many columns to the left of each box when userMessageBoxes is on.
  "userMessageIndent": 0
}
```

## Context Footprint

None. The extension only changes the terminal UI: it adds no tools, prompt
sections, or messages to the model context.

## My Other Stuff

📌 [S-VHS](https://github.com/dimk90/s-vhs) - A terminal recorder used to create the demo GIFs.

📌 [pi-context-view](https://github.com/dimk90/pi-context-view) - Pi extension to visualize context usage and inspect its hidden parts.

## License

[MIT](https://github.com/dimk90/pi-tui-prompt-box/blob/master/LICENSE)
