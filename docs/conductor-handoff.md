# Claude worker handoff (prepare-only)

`tasks.prepare-claude-handoff` (MCP tool `tasks_prepare-claude-handoff`) lets a Codex supervisor
get everything it needs to hand a task to a Claude Code worker in one call: a validated task
session, a bounded prompt and launch steps. It **prepares only**. Starting the worker is a
separate, explicit step that you take.

It is not native subagent dispatch. `tasks_dispatch` rejects every harness except Claude Code;
this command exists for the other direction and says so in its result (`nativeSubagent: false`).

## What it does and does not do

Does:

- Checks the premise gate (`premiseClaim`, `premiseFalsifier`, `premiseEvidence`) first. A thin
  or missing premise is rejected before anything is looked up or created.
- Recognizes the caller from its agent id (over MCP) or its environment (CLI): Codex and Claude
  Code are prepared; anything else is blocked with the next usable step.
- Looks the task's session up first and reuses it. Otherwise it starts one with **no task status
  update**. A retry reuses one task and one workspace and returns a byte-identical prompt.
- Builds a lean prompt for the Claude worker: skills are referenced, not embedded, and the
  operating envelope (test-first, gates, review rules) is kept. The prompt is bounded at 40000
  characters; an over-long input is refused, never truncated, so the rules cannot be clipped.
- Takes the workspace ID from the structured record. Install progress goes to the log.
  If an ordinary start throws after writing the record, the handoff can recover that
  workspace by task lookup (`recoveredFromPartialStart: true`). It still checks readiness.

Does not: start a model or process, mark a worker running (`execution` is always
`{ started: false, workerState: "not-started" }`), change task status (`statusUpdated: false`),
read credentials, accounts or capacity state, or elevate trust (`trustElevated: false`). It
schedules, polls, switches models and spends nothing.

## Result

`status: "prepared"` carries `sessionId`, `sessionDir`, `reused`, `prompt`, `promptChars`,
`skillsEmbedded`, `launchAgent`, `dependencies` (fresh starts), `suggestedModel`, `launch.steps`,
`notes` and `diagnostics`.

`status: "blocked"` carries a `reason`, a `message` and a `nextStep`. Reasons: `unknown-caller`,
`task-not-found`, `task-terminal`, `task-not-startable` (the planning gate: an implementation
task must be READY before a fresh session; an existing workspace bypasses it), `prompt-too-large`,
`scope-too-large`, `session-not-reusable` (past implementation), `session-in-use` (tool activity
in the last 15 minutes), `dependencies-failed` (the session is kept; install, then retry),
`session-isolation` (the found session names another task), `session-unverified`,
`session-start-failed` (a failed start whose workspace is not usable), `workspace-not-ready`.

### Preconditions checked on every call (new, reuse, recovery, retry)

The handoff checks ownership and readiness every time. It blocks when a check
is unavailable or uncertain.

- Ownership: the session record must name this task.
- Liveness (ACTIVE sessions): the presence-claim lookup must be available. No database,
  provider or repository, or a query error, gives `session-unverified` — never "idle". Only a
  successful lookup with no recent activity allows reuse.
- Workspace: the session directory must exist with a git checkout (`workspace-not-ready`).
- Dependencies: an ordinary workspace with a `package.json` needs `node_modules`.
  For `dependencies-failed`, repair the install in the existing workspace before retrying.

### Local Clove pilot

With `--clove-binary`, a stopped or retained allocation returns `workspace-not-ready`
immediately. Check `allocation`, `taskId`, `sessionId` and `detail`. A retained copy may
predate the database record. Keep that copy and its ID for inspection.

If preparation returned a result, inspect `setup.source`, `setup.ready` and
`setup.reason` together with the available `dependencies` and `compile` outcomes.
A failed setup blocks the prompt. A retry checks the managed installation or
the ordinary fallback's local receipt even if the flag is omitted. Finding
`.git` and `node_modules` alone cannot prove readiness. For a failed ordinary
install, nested install or compile, correct the cause and run `session_update`
with `noPush: true` in the same workspace. Check `setup.ready` and confirm
that any stashed changes were restored. Follow the
[Clove recovery checks](clove-pilot.md#ownership-and-recovery) before retrying.

## Reproducible example

```text
tasks_prepare-claude-handoff
  taskId: "<task id>"
  instructions: "Implement the spec; test first. Open a ready PR; do not merge."
  premiseClaim: "the spec is current and fully specifies the work"
  premiseFalsifier: "the spec cites a task whose status changed after it was written"
  premiseEvidence: "tasks_spec_freshness reports no changed refs"
  model: "sonnet"
```

Then follow `launch.steps`: `cd` into `sessionDir`, run `claude --agent implementer --model sonnet`
(the agent definition in the session workspace preloads the skills), and paste `prompt`.
Calling it again returns the same `sessionId` with `reused: true`. Check the worker with
`session_status`; this command does not track it.

## Evidence and limits

- Measured on the December 20 trial: a manual fallback took several steps and
  produced a 147314-character prompt with skill bodies embedded. The prepared prompt embeds none
  (`skillsEmbedded: []`) and is bounded at 40000 characters.
- Caller recognition relies on the agent id the MCP server injects, or on `CODEX_THREAD_ID`,
  `CODEX_SESSION_ID` and the Claude Code variables on the CLI. A client that identifies as neither
  is blocked rather than guessed.
- "Prepared" means a reusable session and a prompt exist. It does not mean the worker will start,
  succeed or fit the account's capacity; use `capacity.assess` separately for that.
- A scope larger than one prompt batch is blocked; split the task instead.
