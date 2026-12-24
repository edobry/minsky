# new-repository-branch-protection

**Event:** `PostToolUse` · **Matcher:** `Bash`, `session_exec` and a GitHub MCP `create_repository`
call · **Posture:** advisory, never denies · **Override:**
`MINSKY_HOOK_OVERRIDE=new-repository-branch-protection`

## What it catches

A GitHub repository that was just created, through either path an agent uses:

- a GitHub MCP `create_repository` call, whatever the server is named;
- a `gh repo create` command run through `Bash` or `session_exec`.

It tells the agent, in the same turn, the command that previews and applies the default-branch
standard, with the new repository's name in it:

```bash
bun scripts/protect-default-branch.ts OWNER/NAME            # preview, changes nothing
bun scripts/protect-default-branch.ts OWNER/NAME --execute  # apply, then read again
```

The agent adds what the repository is: `--pull-requests`, `--require-check <name>` for each of its
own checks, `--cluster` when a cluster deploys what is on the default branch. The standard and the
command's exit codes are in [docs/pr-workflow.md](../../pr-workflow.md#the-default-branch-standard).

The name comes from the address in the tool's result. When the result names none, it comes from the
call's arguments; when the owner is not known, the command is shown with `OWNER/` and says so.

## What it does not flag

- A call that failed, or a `gh repo create` whose result names no repository (a refusal, a name
  that is taken).
- `gh repo create --help`, and a command that only mentions the words (`echo`, `grep`).
- Any other GitHub call.

## When not applying is right

The message names these, so the agent is not pushed past them:

- the command exits 3: GitHub refuses this on the current plan (a private repository on a plan
  without the feature). The reason goes into the task; the plan is the principal's choice.
- the repository has no commit yet, so it has no default branch to protect. Run the command after
  the first push.
- protecting it is not the agent's to decide.

## Not handled yet

- A repository created on the website, by `gh repo fork`, by a GitHub MCP `fork_repository` call, or
  by an API call inside a script is not seen.
- It does not check afterwards that the agent ran the command. `config doctor` reports an
  unprotected default branch for a project the next time it runs there.
- It does not run under Codex.
