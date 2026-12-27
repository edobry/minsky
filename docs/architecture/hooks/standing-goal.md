# A main goal is waiting

The [hourly look](../../standing-goals.md) sends the notice. The hook runs on Minsky
results and before a workspace or worker start. It leaves the tool alone if it cannot
verify the current chat, delivery, goal or task.

## Delivery

`standing-goals/looks.json` in the Minsky state directory lets most calls return without
opening the database. Only a unique match in a recent successful look leads to a live
check. The hook reads the messages setting, the marked task, current holder, steps and
latest notice. It reads open questions and any wait filed since the notice. A changed
holder, handover or unreadable register cannot claim an old notice. Older messages
without a verifiable recipient stay in the history and cannot be delivered.

- Claude's post-tool hook checks the addressed wake in the actual result, including its
  key, agent, sender and body. It accepts the content blocks directly or inside a
  result object and uses the same connector names as the other Claude hooks. Draining
  a row in the server can happen before a timeout.
- For Codex the native hook claims the notice and adds context in the addressed chat. A
  later hook checks for that exact context after the offer in the current conversation.
  It checks the conversation ID in the file header and reads at most the last 2 MiB for
  the receipt. Missing proof leaves the start alone. A local receipt file saves repeated
  delivery checks. The pre-tool decision always reads the database.

## A start pauses once

Both apps expose existing-task `session_start` and `tasks_dispatch` calls. Claude also
exposes `Agent` and `Task` with a readable generated prompt. Only the task in an intact
Minsky prompt header counts. An encrypted prompt, task mentions in prose and starts that
supply no task ID cannot identify unrelated work.

The hook checks for an answer and verifies the binding again. One conditional update
claims the pause against the same notice, receipt and goal tag. Concurrent losers proceed.
The first refusal explains how to record a wait or give a reason for a different priority.
A later start proceeds even without an answer. The hourly list keeps the original time
if the chat disappears or the holder cannot be verified. A named step or a task under
it counts as work on the notice. Starting a different task under the same goal can
still pause once.

## Checking a report

Run `bun scripts/standing-goals.ts --speak --json` without `--execute` to see what the
next look would do. Check [Codex hook trust](codex-hook-list.md#trust) in the checkout
where the chat runs. Codex requires the person to review each new entry in `/hooks`.
A generated file alone cannot enable the hook. The messages switch also controls the pause.
