---
name: never-guess-workspace-paths
description: "Take a workspace id, a workspace path or a pull request number from the answer of the call that made it, and never write one from guesswork. Applies whenever an agent uses such an identifier in a later step."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: sequence-dependent-tool-calls
        file: .minsky/rules/sequence-dependent-tool-calls.mdc
        quote: "Read it from the minting call's result; never guess or assemble a plausible-looking one."
    checks:
      - kind: dispatched-guard
        entry: guessed-workspace-path-guard
        file: .minsky/hooks/check-guessed-session-path.ts
        run: "A guard of the PreToolUse guard dispatcher, under the name check-guessed-session-path, for the Bash and session_exec tools. Its own script is not a settings command: .claude/settings.json registers the dispatcher, and the dispatcher's table names the guard."
    tests:
      - .minsky/hooks/check-guessed-session-path.test.ts
    coverage: "partial: for a shell command the guard refuses the call when a text in its input names an absolute path through state/minsky/sessions/<id> whose folder is not on disk, and lets it through when its override variable is set; it does not see a guessed workspace id handed to a tool as a parameter, a guessed pull request number or any other guessed identifier, a path that starts with `~`, `$HOME` or another variable, a relative path, a path with a parenthesis or a backtick written directly against its start or joined to other shell syntax that it cannot split, a workspaces folder kept elsewhere than under state/minsky/sessions, or a guessed path that happens to exist, such as the workspace of another task."
---

# Never guess workspace paths

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** An identifier that a tool makes is not known before the tool answers. A guessed one looks right, fails several steps later, and leaves a made-up id in the record. The behavior matters each time one step uses what an earlier step made.

**What a reviewer looks for:** Every workspace id, workspace path and pull request number the agent used appears first in the answer of a call. Steps that depend on each other were sent one at a time.

**How it is enforced:** One guard, named under `checks`, refuses a shell command on a workspace folder that does not exist. Of the three kinds of identifier the sentence names it sees one, and that one only as an absolute path: the `coverage` line says so. Whether the guard is registered for a client is computed by `minsky behaviors status` and is not written here.

**How we know:** The test file named under `tests` tests the guard. Nothing was measured: no run is recorded here that shows how often agents follow the guidance, or how often the guard refuses.

**Failure modes:** A workspace path put together from a guessed id while the call that starts the workspace is still open; a guessed id passed to a tool; a pull request number written before the pull request exists.
