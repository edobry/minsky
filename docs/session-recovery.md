# Recovering a session (`session start --recover`)

Operator reference for the `--recover` flag on `minsky session start` / the `recover: true` param on
the `session_start` MCP tool.

## What `--recover` is for

Normal `session start` refuses when a session already exists for the task — that guard stops two
agents from working the same task at once. `--recover` is the escape hatch for when the existing
state is _abandoned_ rather than _live_, or when a task's branch exists but its session does not.

It is **not** a "force" flag. It never overrides a healthy or idle session, and it never overrides a
session whose PR has merged.

## The three cases

`--recover` decides from two facts: is there a **session record** for the task, and does the task's
**remote branch** (`task/<id>`) exist?

| session record   | remote `task/<id>` | what happens                                                   |
| ---------------- | ------------------ | -------------------------------------------------------------- |
| absent           | absent             | **Refused.** Nothing to recover.                               |
| absent           | present            | Session created and based on **that branch's tip**.            |
| stale / orphaned | present            | Stale record cleared, then based on **that branch's tip**.     |
| stale / orphaned | absent             | Stale record cleared; fresh branch off main.                   |
| healthy / idle   | —                  | Refused (unchanged) — the session may be actively in use.      |
| PR merged        | —                  | Refused (unchanged) — delete the old session explicitly first. |

Recovery means one of two things, and both are honored: **reclaim the task's branch**, or **clear an
abandoned record and start over**. Only when neither applies is there genuinely nothing to recover.

## "Nothing to recover" usually means the task already merged

If you see:

```
Nothing to recover for mt#NNNN: there is no session record for it AND no remote branch
'task/mt-NNNN' on https://github.com/...
```

the likeliest explanation is that the task **is already done**. Post-merge cleanup deletes the
session record _and_ the remote branch by design, so "session gone + branch gone" is the normal
shape of a merged task, not a fault.

Check before treating it as a problem:

```
minsky tasks status get mt#NNNN        # DONE means merged; stop here
```

To start genuinely new work on the task instead, drop the flag:

```
minsky session start --task mt#NNNN
```

## Behavior notes

- **`--recover` requires `--task`.** Recovery is defined against a task's branch, so there is nothing
  to recover without one. It is refused rather than silently ignored.
- **The branch is fetched through `origin`**, which carries the credentials the workspace already
  has — recovery works on private repos.
- **A recovered branch tracks its remote**, so a later `session pr create` / push targets the branch
  it was recovered from.
- **An unreachable remote refuses distinctly**, with a "could not determine whether..." message
  rather than "nothing to recover". A failed probe is not evidence the branch is absent — treating
  it as absence would decline a recovery that should have succeeded.
- **A failed fetch or checkout is an error.** Recovery never silently falls back to branching off
  main; the half-built session and its directory are removed and the error surfaces.

## Starting from inside a session workspace

`minsky session start` on the CLI refuses with "Cannot start session from within another session"
when your shell is inside a session workspace. `cd` to the main checkout and run it again.

The `session_start` MCP tool, and `tasks_dispatch`, do **not** make that check. The MCP server is
a long-lived process: its own working directory and inherited `PWD` describe where it was last
(re)started, not where the calling agent is, and the agent's location never reaches the server. A
check against the server's own location refused calls from agents that were not in any session.
So over MCP, starting a session for the right task is the caller's responsibility — the server
cannot tell whether the request came from inside another workspace.

## Related

- `docs/session-workspace-tools.md` — the session file-access tools.
- Not handled yet: routing the recover-path delete through the guarded delete.
