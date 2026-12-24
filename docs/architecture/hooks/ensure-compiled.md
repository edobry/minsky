# Chat-start repair of the generated files

`scripts/ensure-compiled.ts` runs when a Claude chat starts (`SessionStart` in
`.claude/settings.json`). It checks that the files compiled from `.minsky/` are there, generates
them when they are not, and says what it did.

It is tracked and sits outside `.claude/`, `.codex/` and `.cursor/`. Every other hook command in
the settings file points into `.claude/hooks/`, which is generated: a checkout that has never
compiled has none of them, and this script is the one that still starts there.

## Which folders it looks at

Two, and they can be different checkouts:

| Folder                                              | Why                                                 |
| --------------------------------------------------- | --------------------------------------------------- |
| the checkout the script itself is in                | the chat takes its settings and hooks from there    |
| the checkout around `cwd` of the hook input, if any | the chat works there and reads its rules from there |

In a worktree chat of the desktop app, settings and hooks come from the main checkout, while
`CLAUDE.md` and `.claude/rules/` load from the worktree. Looking at the main checkout alone would
find it complete and report nothing. `cwd` may be a subfolder: the script walks up to the nearest
Minsky source checkout. A `cwd` outside any such checkout is left alone.

## What counts as missing

`CLAUDE.md`, `AGENTS.md`, and the folders `.claude/rules`, `.claude/agents`, `.claude/skills` and
`.claude/hooks`. An empty folder counts as missing. Files that are present but out of date are not
this script's business: install, pull, workspace start and the local server regenerate those.

## What it does

For each folder with something missing it runs the one compile call
(`packages/domain/src/compile/run-checkout-compile.ts`: `bun run src/cli.ts compile` in that
folder, as a separate process, stopped after 60 seconds). It has no second copy of the command.

| Outcome                                             | What is printed                                                                                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| nothing was missing                                 | nothing                                                                                                                                        |
| generated                                           | which folder lacked what, and that rules read at chat start may not be loaded in this chat                                                     |
| compile skipped a broken source                     | that the files were generated but not all of them, each source left out with its reason, and the command `bun run src/cli.ts compile`          |
| compile failed, or ended and left something missing | that rules and guards are NOT active, the folder, what is missing, the reason, and the commands `bun install` and `bun run src/cli.ts compile` |

A broken rule, skill or agent source does not fail the compile. The compile skips it, prints
`skipping "<name>": <reason>` and exits 0. A broken skill or agent leaves that one output as an
earlier compile wrote it, or missing. A broken rule stops every file generated from rules:
`CLAUDE.md`, `AGENTS.md`, `.claude/rules/` and `.cursor/rules/` are neither written nor removed,
so they stay as an earlier compile wrote them, and in a checkout that never had them they stay
missing. The compile call returns the sources left out as a list, each with its kind, name and
reason, and the script reads that list: it does not read the compile's printed output.

What the script then says depends on whether a whole output is still missing:

- Nothing is missing any more: the files were generated but not all of them, each source left
  out with its reason, and what that did. For a skill or an agent: the other rules and guards
  are in place. For a rule: no file generated from rules was updated, and they are as an earlier
  compile wrote them.
- Something is still missing, which is the case for a broken rule in a checkout that had no
  rule files: the wording "NOT active", what is missing, and the source left out with its
  reason. The same wording is used for a compile that failed. The list is described in `docs/configuration-guide.md`, under
  "A source the compile cannot read".

The text goes three ways: as `additionalContext` (the model reads it before the first prompt), as
`systemMessage` (a warning the person sees), and on stderr. The script always exits 0. On
`SessionStart` an exit code of 2 shows stderr to the person only, and any other code is an error
that keeps the text from the model.

Whether Claude Code reads `CLAUDE.md` before or after it runs chat-start hooks is not documented,
so the message assumes the worse case: the rules were read before they existed.

### The Codex hook list

Codex runs a hook entry only after the person approved it, and an entry that changed is off until
it is approved again ([the Codex hook list](codex-hook-list.md), Trust). The script reads
`.codex/hooks.json` before and after the compile and says so when the text differs. It does not
list the entries.

### `session-start.ts`

The settings file starts `.claude/hooks/session-start.ts` next to this script, and hooks of one
event run at the same time. When the hooks tree was missing, that start has already failed, so
after a repair that made the file the script runs it once with the same input (10 seconds at
most). Not in a cloud chat: its start script installs dependencies, and that path is not built.

## Time limit

The entry's `timeout` is 135 seconds: two compiles of 60 seconds, the follow run of 10, and 5 for
starting the processes. A smaller value would cut a compile that is still inside its own limit.
`scripts/ensure-compiled.test.ts` compares the setting with the script's constants. A compile of
this repository takes about a second, and a chat with nothing missing waits for no compile at all.

## A missing gate script blocks

A hook whose script does not exist is, by default, an error that lets the call through. These
entries of `.claude/settings.json` carry `"onFailure": "block"`, so a script that is missing,
crashes, or runs past its limit refuses the call instead:

| Entry                                                               | Runs before                       | Limit |
| ------------------------------------------------------------------- | --------------------------------- | ----- |
| `block-subagent-merge-without-grant`                                | `session_pr_merge`                | 10 s  |
| `require-review-before-merge`                                       | `session_pr_merge`                | 15 s  |
| `require-execution-evidence-before-merge`                           | `session_pr_merge`                | 60 s  |
| `require-deploy-verification-before-merge`                          | `session_pr_merge`                | 60 s  |
| `require-growth-justification-before-merge`                         | `session_pr_merge`                | 90 s  |
| `block-out-of-band-merge`                                           | `session_pr_merge`, shell command | 15 s  |
| `block-subagent-bypass-merge`                                       | shell command                     | 30 s  |
| `require-checks-on-bypass-merge`                                    | shell command                     | 30 s  |
| `dispatch-pretooluse` (it runs the secret-file guard, among others) | shell command                     | 42 s  |

Each of these exits 0 on an ordinary run, whether it allows, warns or denies: the verdict is in
the JSON it prints. The dispatcher catches a guard that throws and exits 0. So the setting changes
nothing for a run that works. It needs Claude Code 2.1.295 or later.

The secret-file guard has no entry of its own. It runs inside the dispatcher, so for shell commands
the setting is on the dispatcher's entry and applies to every guard that entry runs.

The dispatcher's entry for file reads and content searches does not carry the setting, so the
secret-file guard for reads is not covered: with its script missing, crashed or over its limit of
10 seconds, a read goes through unchecked, as before. That entry runs before every read and search
in every chat, nothing recorded shows how long it takes on a loaded machine, and a refused read in
every chat was judged worse than the skip. A missing script is still repaired at chat start.

### When a gate is refused by mistake

A gate that crashes or is too slow now refuses merges, and the repair itself needs a merge.

- **The script is missing**: run `bun run src/cli.ts compile` in the checkout, or start a new chat
  there, which runs this script.
- **The script is there and fails**: remove the `"onFailure": "block"` line of that entry in the
  main checkout's `.claude/settings.json`, and start a new chat. The entry then fails open as it
  did before. Put the line back with the repair.
- A gate's own override (the variable its denial names) does not help here: a script that cannot
  start never reads it.

A merge made on GitHub itself passes none of these hooks.

## New worktrees

`.worktreeinclude` at the repository root lists `/CLAUDE.md`, `/AGENTS.md` and `.claude/rules/`.
Claude Code copies files that match it and are ignored by git from the main checkout into each
worktree it creates, before the chat starts. The copies are the main checkout's, which can differ
from the worktree's branch. While these files are still tracked, git checks them out in a new
worktree and the lines do nothing.

## Not handled yet

- A cloud chat that only clones the repository and runs no install gets a message from this
  script if `bun` is there, and no install.
- A worktree of the desktop app that lacks `node_modules`: the compile is tried there as it is.
