# block-codex-app-open

**Event:** PreToolUse (`Bash`, `session_exec`, the Claude app's `run_in_terminal`, `Monitor`) ·
**Posture:** denies · **Override:** `MINSKY_HOOK_OVERRIDE=block-codex-app-open`

## Why it exists

Agents opened Codex chats in the ChatGPT app with `open -g codex://threads/<id>`, to make the app
load a chat. `-g` asks for the background, but the app brings itself forward when it receives the
address. Measured on the operator's Mac, it held the keyboard 0.07 seconds after the command, in
the middle of other work. No flag prevents that, so the command itself is refused.

## What it refuses

- `open` with a `codex:` or `chatgpt:` address, with any flags.
- `open -a ChatGPT` (or `Codex`), `open -b com.openai.codex`, `open /Applications/ChatGPT.app`.
- `osascript` that activates, launches, reopens or opens the app or makes it the front process, or
  that opens such an address. The app counts by name, id or path. JavaScript for `osascript` and a
  here-document given to it count too. The script is read statement by statement: words inside its
  strings and comments, and what it does to another app, do not count.

The command may stand behind a path, `env`, `nohup` and similar wrappers, `sh -c`, `eval`, `xargs`,
inside `$(...)` or backticks, in a loop, or anywhere in a chain. The reading is the one of
[block-live-cluster-deletion](block-live-cluster-deletion.md).

Allowed: the address inside a search, a printed text, a commit message or a file; `open` for web
pages, files and other apps, `CodexBar` included; `open -R`, which only shows the app in Finder; and
an `osascript` that only reads.

## What to use instead

`~/.local/share/minsky/supervisor-handover/message-codex.ts` sends a message to a Codex chat and
never opens the app. A message for a chat that the app has not loaded waits until that chat is next
opened.

## When the operator wants the app opened

Give them the link. They click it, and the app comes forward when they expect it. No override is
needed, and this works in the middle of a chat.

`MINSKY_HOOK_OVERRIDE=block-codex-app-open` switches the guard off for a whole run of the harness. The
hook reads it from the environment the harness was started with, so it is set by the operator before
the start (`MINSKY_HOOK_OVERRIDE=block-codex-app-open claude`, or in the `env` part of
`.claude/settings.local.json`, followed by a restart). An assignment in front of a command inside a
chat does not reach the hook.

## What it does not catch

It reads the command text only.

- An `open` inside a script. `start-codex-chat.ts`, in the same folder as the send script, opens the
  app on purpose: it runs when a new Codex chat was asked for.
- `open` called from another language (`python3 -c`, `bun -e`), or a script file given to
  `osascript`.
- An address or a program name held in a variable, or a shell alias.
- The reverse, a refusal too many: in a here-document that writes a file, an indented line equal to
  its end word ends the text for the command reader this guard shares with the others. An `open` of
  the app after that line is then read as a command.
- A script given to `osascript` by a pipe from anything but a here-document (`echo '...' | osascript`).
- `open` with a web address that leads to the app by a redirect.
- The app's program started by its path inside the bundle.
- Screen control tools, which have their own approval.
- A chat whose harness does not load this project's hooks. The generated Codex list includes
  this check on shell calls and Minsky workspace execution. Codex still requires the person
  to trust the new dispatcher entry.
