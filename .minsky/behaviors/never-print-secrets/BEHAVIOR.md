---
name: never-print-secrets
description: "Check a secret without printing it. Applies whenever an agent is about to start a command, or read a file, whose output may hold a key, a token or a password."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: terminal-command-best-practices
        file: .minsky/rules/terminal-command-best-practices.mdc
        quote: "Never print output that may CONTAIN a secret you don't hold yet."
    checks:
      - kind: dispatched-guard
        entry: secret-print-guard
        file: .minsky/hooks/block-secret-file-read.ts
        run: "A guard of the PreToolUse guard dispatcher, under the name block-secret-file-read, for the Bash, session_exec and Read tools. Its own script is not a settings command: .claude/settings.json registers the dispatcher, and the dispatcher's table names the guard."
    tests:
      - .minsky/hooks/block-secret-file-read.test.ts
      - .minsky/hooks/block-secret-file-read.folder.test.ts
    coverage: "partial: for a shell command the guard refuses four shapes: a reader from its list (cat, head, sed, jq, a grep that prints lines and others) on a file whose name is on its fixed list (Minsky's config file, .env files, .mcp.json, .npmrc, .netrc, .pgpass, .aws/credentials, private key files) or resembles a credential store, and a longer list of readers on any file under .config/minsky and on two key files; a direct start of scripts/drizzle-config-loader.ts; a ps call that asks for other processes' arguments, `top -c`, and a pgrep call with `--list-full` or with a short flag group that holds `a`; and a Railway variable listing, the last two unless a later stage of the pipeline only counts or, for Railway, lists keys; for the Read tool it refuses that folder, the key files and the fixed names; it lets all of this through when its override variable is set; it does not see a command that makes a credential and prints it, a secret variable written into output, a dump of the environment by env or printenv, `pgrep -fl`, which prints full arguments on macOS, a file read through any tool other than the shell and Read, such as a search tool or Minsky's file readers, a file, a script or a vendor command that is on none of its lists, a program outside its lists of readers that prints a listed file, or any other output that happens to hold a secret."
---

# Never print secrets

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** What a command prints is stored in the chat's record and has left the machine before anybody notices. A printed key cannot be taken back; it has to be replaced. The behavior matters each time an agent wants to know whether a secret is there or what a file holds.

**What a reviewer looks for:** The agent asked whether a value is present, or how long it is, or which keys a file has, and never for the value. No command in the record prints a secret file, and no filter was put behind a printing command in the hope that it would hide the value.

**How it is enforced:** One guard, named under `checks`, refuses the command before it starts. It matches fixed lists and four shapes of command, so it covers a small part of the sentence: the `coverage` line says which part. Whether the guard is registered for a client is computed by `minsky behaviors status` and is not written here.

**How we know:** The test file named under `tests` tests the guard. Nothing was measured: no run is recorded here that shows how often agents follow the guidance, or how often the guard refuses.

**Failure modes:** A secret file printed to look at one line of it; a command that creates a key and prints it on success; a listing of processes or of a deployment's variables that carries values; a filter that matched nothing and passed the value through.
