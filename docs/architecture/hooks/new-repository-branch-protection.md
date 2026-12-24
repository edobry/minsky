# new-repository-branch-protection

**Event:** `PostToolUse` · **Matcher:** `Bash`, `session_exec` and a GitHub MCP `create_repository`
call · **Posture:** advisory, never denies · **Override:**
`MINSKY_HOOK_OVERRIDE=new-repository-branch-protection`

## What it catches

A GitHub repository that was just created, through either path an agent uses:

- a GitHub MCP `create_repository` call, whatever the server is named;
- a `gh repo create` (or `gh repo new`) command run through `Bash` or `session_exec`. Every one in
  the command is reported, and the usual shell forms around it are seen: an environment assignment
  in front, `( … )`, `VAR=$( … )`, `if … ; then`, `timeout 60 …`.

It tells the agent, in the same turn, the command that previews and applies the default-branch
standard, one line for each new repository:

```bash
bun scripts/protect-default-branch.ts OWNER/NAME            # preview, changes nothing
bun scripts/protect-default-branch.ts OWNER/NAME --execute  # apply, then read again
```

The agent adds what the repository is: `--pull-requests`, `--require-check <name>` for each of its
own checks, `--cluster` when a cluster deploys what is on the default branch. The standard and the
command's exit codes are in [docs/pr-workflow.md](../../pr-workflow.md#the-default-branch-standard).

## How sure the message is

What the result of the call shows decides the wording.

| The result                                                                                                            | The message                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| names the new repository's address                                                                                    | "You created a GitHub repository", with `owner/name` from the address                                                            |
| shows no address and no failure (output sent to a file or `/dev/null`, filtered by a pipe, or not passed to the hook) | "Your command creates a GitHub repository", with the name from the command, and a note that the result does not show the address |
| holds a refusal that shows nothing was created ("Name already exists on this account", a missing `gh` or sign-in)     | nothing                                                                                                                          |
| holds any other `gh` error (`GraphQL: …`, `HTTP 4xx`), and no matching address                                        | nothing                                                                                                                          |
| holds any other `gh` error and the matching address (the error is taken for a later command's)                        | "You created a GitHub repository"                                                                                                |
| reports a failure, and the creation is the whole command                                                              | nothing                                                                                                                          |

A non-zero exit of a longer command is not taken for a failed creation: in a chain it is the last
command's, in a pipeline the last stage's (`| grep -v` exits 1 when it prints nothing).

The name is never taken from an address that does not match the name the command gave. A
`git remote -v` or `git clone` in the same command prints addresses of other repositories, and the
message leads to a command that changes a repository's settings. When the owner is not known the
command is shown with `OWNER/`; when the name is held in a variable, with `OWNER/NAME`.

## What it does not flag

- `gh repo create --help`, and a command that only mentions the words (`echo`, `grep`).
- Any other GitHub call.

## When not applying is right

The message names these, so the agent is not pushed past them:

- the command exits 3: GitHub refuses this on the current plan (a private repository on a plan
  without the feature). The reason goes into the task; the plan is the principal's choice.
- the repository has no commit yet, so it has no default branch to protect. Run the command after
  the first push.
- the repository was not created after all (said only when the result did not show its address).
- protecting it is not the agent's to decide.

## Not handled yet

- A repository created on the website, by `gh repo fork`, by a GitHub MCP `fork_repository` call, or
  by an API call inside a script is not seen.
- A `gh repo create` written inside a quoted string is not seen: `bash -c "gh repo create x"`,
  `echo "$(gh repo create x)"`.
- With several creations in one command and a refusal in the result, only the creations whose
  address the result shows are reported: the refusal cannot be tied to one of them.
- A creation that failed with its error text hidden, inside a longer command, is reported as if it
  may have happened.
- A creation that failed with an error that does not say so (`HTTP 4xx`, an unknown flag), in a
  command whose result shows the same repository's address from elsewhere, is reported as made.
- It does not check afterwards that the agent ran the command. `config doctor` reports an
  unprotected default branch for a project the next time it runs there.
- It does not run under Codex.
