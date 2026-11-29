# task-queue — `/queue`, the slash-command form of Alt+Enter

Pi already queues work: a follow-up message waits for the agent to finish the
current task, `followUpMode: "one-at-a-time"` delivers one queued task per
completion, `Alt+Up` returns queued messages to the editor, and `Escape` aborts.
This module adds no queue. It adds a name for writing one down.

```
/queue drive them to the depot
```

While a task is running, `/queue <task>` queues `<task>` as a follow-up and tells
the agent to add it to its todo list before starting it:

```
/queue drive them
  └─ pi.sendUserMessage(msg, { deliverAs: "followUp" })   ← extension API, not a tool
       └─ pi's native follow-up queue
            └─ after the current task: the model reads msg
                 └─ the model calls `todo` (action: create), then starts the task
```

Several `/queue` calls chain in order, one per completion. `/queue` with no
arguments prints the usage line.

## What it deliberately is not

- **Not a queue.** No list, no ids, no state, no `agent_settled` dispatcher. Pi's
  follow-up queue is the queue.
- **Not a tool.** A command handler cannot call tools: `ctx.executeTool()` exists
  only on `ExtensionToolContext` (a tool's `execute()`), and command handlers get
  `ExtensionCommandContext`, which has no tool-calling API. That is why the todo
  item is requested in the message text rather than created by the command.
- **Not a todo integration.** There is no import from `@juicesharp/rpiv-todo` or any
  other todo package: the instruction names the `todo` tool, and a session without
  one just carries on.

## Behaviour worth knowing

- The todo item appears when the follow-up is **delivered**, not while it waits in
  the queue, so a queued task is not visible as `pending` in the overlay until the
  current one finishes.
- Compliance is the model's: the command guarantees the message and the delivery
  mode, not that a `todo` call follows. The selftest pins the former.
- Queued text is plain user text — `expandPromptTemplates` is never set — so a task
  that starts with `/` is a task, not a command.
- The task runs under whatever mode is live at delivery. In a read-only mode a
  queued write task will be refused; in `yolo` each chained completion can fire the
  review gate.

## Verify

```
./check.sh            # tsc (when available) + the selftest
./check.sh --no-types # selftest only
```

`../scripts/check-package.sh` runs this as part of `npm run check`.
