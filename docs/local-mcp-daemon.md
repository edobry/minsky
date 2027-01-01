# The local shared MCP daemon

How Claude Code, Cursor, and Grok Build reach Minsky's MCP tools, and how to move between the two topologies.

Architecture and the decisions behind it: `docs/architecture/adr-038-local-shared-mcp-daemon-architecture.md`.
This page is the operator-facing reference.

## Two topologies

**Today (proxy).** Claude Code spawns one Minsky MCP server per conversation. The config entry runs
`minsky mcp proxy`, which spawns `minsky mcp start` as a child. N conversations means N servers.

**Target (shared daemon + shim).** One long-lived HTTP daemon serves every conversation on the
machine. Each conversation still spawns a process — but a thin stdio→HTTP shim rather than a whole
server.

```
before:  command: minsky   args: [mcp, proxy, --child-args, "[...]"]
after:   command: minsky   args: [mcp, shim, --url, http://127.0.0.1:48765/mcp]
```

The entry stays `type: "stdio"`. Only what gets spawned changes, which is why the migration is an
`args` swap rather than a transport change (ADR-038 §Question 7).

## Cursor and Grok Build

`minsky setup --client cursor` and `minsky mcp register --client cursor` write `.cursor/mcp.json`. Grok Build uses the same file through `--client grok`:

```json
{
  "mcpServers": {
    "minsky": {
      "command": "minsky",
      "args": ["mcp", "shim", "--url", "http://127.0.0.1:48765/mcp"]
    }
  }
}
```

Cursor and Grok Build both read that file. The shim needs the same daemon Claude Code uses.

- `minsky setup --client cursor` and `minsky setup --client grok` try to start the daemon if
  nothing is serving, and warn if they cannot. The config is still written.
- `minsky mcp register --client cursor` and `minsky mcp register --client grok` write the shim
  and do not start the daemon. Start one first with `minsky mcp start --http --local-daemon`,
  or check with `minsky mcp status`.

Without a daemon, Cursor tool calls retry for about 15 seconds and then fail. The previous
`mcp start` entry spawned its own server and did not need this daemon.

### Grok Build attach

Grok Build Agents Window reads project MCP servers from `.cursor/mcp.json`
([Agents Window MCP](https://docs.grok.com/build/agents-window/mcp)). The Terminal UI also reads
that file ([MCP servers](https://docs.grok.com/build/features/mcp-servers)). Write the shim
with `minsky setup --client grok` or `minsky mcp register --client grok`. Setup records
`workspace.harness` as `grok` and tries to start the daemon. Register writes the same shim
and does not start the daemon. Do not use `--client cursor` for Grok Build: that records
Cursor as the harness.

A nested workspace may be untrusted. Project rules and MCP load only from a trusted folder.
Grant trust for the repository root, then confirm with `grok inspect`: `projectTrusted` should
be true.

The desktop host withholds a project server until the operator approves the MCP connection
([Agent security](https://docs.grok.com/build/agents-window/agent/security)). Open Customize in
the sidebar, open MCPs, and switch `minsky` on if it is off or waiting
([MCP integrations](https://docs.grok.com/build/agents-window/help/customization/mcp)). Check
MCP Logs from the Output panel (`Cmd+Shift+U`) if the catalog stays empty. After approval,
open a new chat. Do not treat editing `~/.grok/agent-host-daemon/mcp/mcp-approvals.json` as
the normal setup path; that store is where this host records approvals.

`grok mcp doctor minsky` checks the CLI handshake. `grok inspect` may still attribute a server
named `minsky` to `~/.claude.json` when that file already declares the same name. Neither
command proves that a desktop chat loaded the project shim. Confirm attach in a fresh Agents
Window chat: the tool listing should include Minsky task and session tools.

A later Grok Build desktop chat in this repository listed those tools after trust and
approval. An already-open chat that started before approval can keep an empty catalog until it
reloads.

### Why a shim rather than pointing Claude Code straight at the HTTP URL

Identity. Claude Code puts the conversation UUID in the environment of the server process it
spawns, and Minsky stamps it onto every tool call (ADR-006 Layer 3) — that is what presence claims,
dispatch attribution, and attention accounting key on. Over plain HTTP there is no per-conversation
process and therefore no such environment: it has been verified that **no per-conversation identifier
reaches the server by any route** — not headers, not `initialize` params, not `_meta`. The shim is
the per-conversation process that still has the environment, so it can stamp the identity the
daemon cannot otherwise learn.

## Migrating

Dry-run first — this is the default, and it writes nothing:

```bash
minsky setup local-http
```

It prints every Minsky MCP entry it found, the exact before/after `args`, and the daemon command it
would run. Apply it with:

```bash
minsky setup local-http --execute
```

Then restart any running Claude Code conversation to pick up the new entry.

### What it scans, and why it scans all of it

Claude Code resolves MCP servers at three scopes, and **two of them are per-project**
(<https://code.claude.com/docs/en/mcp>):

| Scope                                    | Loads in             | Stored in                                   |
| ---------------------------------------- | -------------------- | ------------------------------------------- |
| Local (the default for `claude mcp add`) | Current project only | `~/.claude.json`, under that project's path |
| Project                                  | Current project only | `.mcp.json` in the project root             |
| User                                     | All your projects    | `~/.claude.json`, top level                 |

So there is no single "the config" to rewrite. The command scans all three and migrates every
Minsky entry it finds, because a migration that covered one project would leave every other project
spawning its own server — the exact cost this topology exists to remove.

It never creates an entry in a scope that did not already have one. Claude Code takes the winning
definition whole from the highest-precedence source rather than merging across scopes, so
introducing an entry elsewhere would silently change which definition wins.

An entry that is neither proxy nor shim form (a bare `mcp start`, say) is reported and left alone.

### Entries that cannot be migrated

`mcp shim` is routed by the `minsky` bin wrapper, not by the CLI: `scripts/cli-entry.ts` intercepts
it from argv and loads a separate, deliberately thin build artifact, never entering the full CLI
(the shim's memory floor is the whole point of the shared-daemon topology). So only an
invocation that goes _through_ that wrapper can run the shim:

| Entry's `command`           | Can run `mcp shim`? |
| --------------------------- | ------------------- |
| `minsky` (installed binary) | yes                 |
| `bunx` / `npx` + `minsky`   | yes                 |
| `bun <path>/src/cli.ts`     | no                  |
| `bun <path>/dist/minsky.js` | no                  |

The rewrite preserves whatever preceded `mcp`, so migrating one of the bottom two would produce
`bun <path>/src/cli.ts mcp shim --url …` — a command that exits with `error: unknown command
'shim'`. That is strictly worse than not migrating, because the proxy entry that did work is gone.

Such entries are therefore **reported and left on the proxy**, which keeps working. The command does
not substitute the installed `minsky` binary for you: that would silently change which binary — and
which version — your entry runs. To move one onto the shim, point its `command` at an installed
`minsky` and re-run.

### Flags

| Flag            | Effect                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--execute`     | Apply. Without it, the plan prints and nothing is written.                                                                                                                              |
| `--revert`      | Restore the most recent backup of each config and stop the daemon. Also dry-run by default.                                                                                             |
| `--url <url>`   | Daemon MCP URL (default `http://127.0.0.1:48765/mcp`). Decides all three: what the rewritten entry points at, where the daemon is probed for, and the host/port a spawned daemon binds. |
| `--repo <path>` | Project root whose `.mcp.json` is scanned (default: current directory).                                                                                                                 |

## Reverting

```bash
minsky setup local-http --revert            # preview
minsky setup local-http --revert --execute  # restore + stop the daemon
```

The revert restores the **bytes** of the most recent backup, so you get the original file back
rather than a re-serialized equivalent. Backups sit beside the config as
`<config>.minsky-backup-<timestamp>`; every file touched in one run shares one timestamp.

`minsky mcp proxy` is unchanged and keeps working, which is what makes the migration safe to try.

## The daemon

`minsky mcp start --http --local-daemon` — the mode implies `--http` and supplies ADR-038's
contract:

- **Port `48765`, host `127.0.0.1`.** Fixed, not negotiated: the Claude Code config is static, so a
  daemon that "helpfully" moved to a free port would be a daemon nobody talks to. A port conflict
  is a hard stop, never a fallback to another port.
- **Adopt-or-fail on conflict.** If something already holds the port, the daemon probes `/health`
  and adopts it only when the body asserts `service: "minsky-mcp"`. A 200 alone is not enough —
  every Minsky service answers `/health` the same way, so a different Minsky service on the port
  would also answer 200.
- **Readiness, separately from liveness.** `/health` carries a `ready` boolean alongside `status`.
  They answer different questions and both are load-bearing: `status` (and the status code) says the
  process booted; `ready` says it can serve DB-backed work. See §Liveness is not readiness.
- **A `0600` bearer token** at `~/.config/minsky/local-mcp-token`, minted once and read by both the
  daemon and the shim. It is never rewritten, because rewriting it would invalidate the token every
  running shim already holds.
- **A discovery file** at `~/.local/state/minsky/local-mcp.json` (port, host, pid, startedAt) for
  the supervisor and the CLI. Deliberately not a client mechanism: the MCP client reads a static
  config and cannot consult a file. A hook subprocess is not an MCP client and CAN read it.

`minsky setup local-http --execute` starts the daemon itself if nothing is already serving, so a
migrated config is never left pointing at nothing.

### The response shape is pinned

`/health`'s body is a checked-in contract: `contract/mcp-health-shape.json`, asserted by
`src/mcp/health-payload.test.ts` against the same builder the route calls. Renaming or removing a
field fails a test rather than surfacing later as a downstream misread. The fields:

| field         | meaning                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`      | `"ok"` / `"unhealthy"` — liveness, matching the status code                                                                                         |
| `ready`       | can it serve DB-backed work? See §Liveness is not readiness — **not** the same question                                                             |
| `service`     | `"minsky-mcp"` — the identity assertion below                                                                                                       |
| `server`      | `"Minsky MCP Server"`, retained for older diagnostics that read it                                                                                  |
| `transport`   | `"http"` (this route exists only on the HTTP transport)                                                                                             |
| `persistence` | `{ mode, reason? }` — `connected` / `unconfigured` / `unavailable`                                                                                  |
| `timestamp`   | ISO, when the response was built                                                                                                                    |
| `db`          | `"ok"` / `"degraded"` — live pool reachability. Present ONLY when `persistence.mode` is `connected`                                                 |
| `dbCheck`     | `{ checkedAt, durationMs }` — when the probe behind `db` settled, and how long it took. Same condition as `db`                                      |
| `dbRetry`     | `{ saturationRetries, staleConnectionRetries, retriesExhausted, lastRetryAt }` — connection-retry outcomes since boot. See below                    |
| `startedAt`   | ISO, when this process started                                                                                                                      |
| `commit`      | commit the running build was made from: the bundle's build stamp, or the checkout HEAD for a source run; omitted when unknown. Not the current HEAD |
| `pid`         | process id of the daemon; emitted only when it listens on loopback, which the shared daemon does                                                    |
| `priority`    | whether macOS runs the daemon's commands slower than normal programs. See §Low priority                                                             |

`startedAt` and `commit` are what deploy verification reads: `services/minsky-mcp/deploy.config.ts`
targets this endpoint, and `deployment_wait-for-latest` counts a merge live when the daemon started
after it from a commit that contains it. `commit` lags the checkout's HEAD after a merge that touched
no file the server loads, because the daemon restarts only for those. That lag is
correct: the code it serves did not change.

`pid` is read by the same check for one purpose. When `deployment_wait-for-latest` runs inside the
daemon it is checking, the `pid` in the answer equals its own, so it knows it cannot wait for its own
restart. It then says whether the daemon's checkout is behind or the restart follows the call. A
daemon bound to any address other than loopback omits `pid`.

`db` and `dbCheck` are a machine-readable rendering of the same probe that decides `ready` — nothing
they say is absent from `ready` + `persistence.reason`, but `reason` is prose and the consumer
that needs it is the tray's supervisor in a 5s poll loop. `db` uses the cockpit's own key name on
purpose: the tray's DB-degraded policy is cockpit-only for exactly one stated reason — _"only the
cockpit's `/api/health` publishes a `db` field"_ — so matching the key is what lets one not-ready policy
read both daemons (the tray supervisor reads `ready` for the MCP daemon and `db` for the cockpit).

**One trap, because the obvious reading is wrong.** `dbCheck.checkedAt` **advances on every
poll**, including when a previous probe has still not settled — the probe stamps it on all four
of its outcome branches. So a stale `checkedAt` is _not_ a wedge signal. To detect a wedge read
`persistence.reason` (which names how long the outstanding round-trip has been waiting) or
`dbCheck.durationMs`.

**`dbRetry` answers a different question from everything above it, and its zeros are a trap.** Every other field here describes the daemon's state _now_; these are monotonic
counters of connection retries that already happened, so they are emitted unconditionally —
including on an `unconfigured` or `unavailable` body, deliberately, because that history is
exactly what an operator diagnosing those states wants.

`withPgPoolRetry` absorbs transient connection failures, and it has two classes with **opposite
expected rates**:

- `saturationRetries` — pool-exhaustion rejections. **Near-zero BY DESIGN.** Per the vendor docs, the transaction pooler production runs on caps at the pooler's client
  limit (600 on this tier), and Minsky runs a handful of processes, so exhaustion is structurally
  near-unreachable. **A zero here is the expected steady state forever — not a health claim, and
  not a symptom.**
- `staleConnectionRetries` — dropped/closed connections. The class production actually hits.
- `retriesExhausted` — **the alarm.** The retry budget ran out and the error reached the caller,
  i.e. retry tried and could not. A fault in either class, and the only field here safe to read
  on its own.

So do not infer a fault from a low retry rate: a "the rate dropped to zero" rule over a
normally-zero signal cannot fail — it emits the same answer whether the mechanism is healthy or
dead. The scheduled post-deploy monitor cannot read these counters for the daemon:
it runs on a GitHub runner and the daemon's `/health` is loopback-only, so it reports the daemon
as unobserved. Read them from this machine with `curl http://127.0.0.1:48765/health`; for the
services the monitor can reach, its check (d) reads `retriesExhausted` and treats an all-zero
payload as _untested_ rather than healthy. The cockpit's `/api/health` carries the same
field plus a `dbRecycle` sibling; see `docs/architecture/cockpit.md` §DB recovery-mechanism
counters for the pair.

**Assert `service`, not just the status code.** Every Minsky service is built from the same
monorepo, so a misconfigured build can put a DIFFERENT application on this port and it answers 200
exactly like the right one — for example, the MCP server serving the reviewer's host
while every reviewer route 404s, with the status check green throughout. A probe
that cannot fail carries no information.

```bash
curl -s 127.0.0.1:48765/health | jq -r '.service'   # expect: minsky-mcp
```

### Liveness is not readiness

Check readiness before pointing anything at the daemon:

```bash
curl -s 127.0.0.1:48765/health | jq '.ready, .persistence.mode'
# ready to serve:   true   "connected"
# booted, no DB:    false  "unconfigured"
```

**A 200 does not mean the daemon can do anything.** `persistence.mode: "unconfigured"` is reported
as _healthy_ on purpose — it is the expected offline/dev boot, and the `bundle-boot-smoke` CI gate
asserts exactly that 200. So the status code cannot be the readiness signal without breaking a gate
that depends on it, which is why `ready` exists as a separate field.

**A daemon that booted while its database was down recovers without a restart.** Tool calls heal
on their own: the container retries persistence on the next DB-backed call, and a `/health` probe
counts as one. The features wired once at startup heal too: memory enrichment, wake enrichment, the
OAuth provider, the memory instructions bundle, subagent dispatch tracking and the knowledge sync
scheduler. Each is wired again when the container reports persistence recovered, which happens only
after the services built on persistence have been rebuilt. The three startup jobs (embedding sweep,
transcript ingest, disconnect-event sweep) wait for that point and run once. The daemon log records
`<feature> wired after persistence recovered` for each. A feature that persistence recovery
cannot fix, such as a knowledge source whose schedule never fires, logs `<feature> could not be
activated; not retrying` with the reason instead. `/health` lists every such site, and every site still waiting for
recovery, under `bootWiring` as `{ site, state, reason? }` (`state` is `pending` or `failed`;
`reason` appears for `failed`). The field is absent when every site is wired, and it does not
change `status` or `ready`. Two limits:

- Recovery is triggered by a DB-backed call or a `/health` probe, so a daemon nothing calls stays
  degraded.
- A stdio client keeps the instructions it received at its handshake. Only sessions opened after
  recovery get the bundle.

### Low priority

macOS slows down a program that a launch entry starts, and everything that program starts, unless the
entry sets `ProcessType` to `Interactive`. On a quiet Mac that costs almost nothing. On a busy one a type
check through the daemon took 87 s that took 3 s in a normal shell, and it looked like a busy Mac.

The daemon starts a small command once a minute and reads its priority:

```bash
curl -s 127.0.0.1:48765/health | jq '.priority'
# fine:      { "state": "normal", "commandPriority": 31, "normalPriority": 31, ... }
# slowed:    { "state": "low", "commandPriority": 20, "normalPriority": 31, "hint": "...", ... }
```

`state` follows the small command, not the daemon's own value (`ownPriority`): macOS lowers the value of
any process while it uses much CPU. The field is absent on other systems and while there is no answer.
`debug_systemInfo` carries the same reading, and a commit check that runs into its time limit names it.

A low priority changes neither `status` nor `ready`, because a restart by the same app does not fix it.
Correct the launch entry of the app that started the daemon, then start the app again.

### What a restart for new code does to running calls

The daemon notices new code on a tool call, at most once a minute, after the checkout's HEAD has
moved and a file the daemon loads has changed
([Which files restart a local service](deployment-platforms.md#which-files-restart-a-local-service)).
Working out what it loads takes a fraction of a second after that call. From then on:

- **Calls that are already running** finish, and their callers get the real reply.
- **While the daemon waits for running calls**, it accepts new commits and pull request work
  (`session_commit`, `session_update`, `session_pr_*`). The old code handles those calls, and
  the daemon waits for them too. It refuses other commands that cannot be undone, such as deletes
  and migrations, with an error that says nothing was done.
- **Once the daemon commits to exit**, it can still receive a POST carrying an MCP transport ID
  before the listener closes. It rejects that request before dispatch with HTTP 404, JSON-RPC
  error `-32001` (`Session not found`, null ID), `Connection: close` and `Retry-After: 1`.
  A complete rejection means the old daemon did not run that call. The header asks clients
  to wait one second before reconnecting. The installed shim may reconnect sooner.
  A connection reset alone leaves the outcome unknown. Check the state before repeating a write.
- **Calls that only wait for a status** return early, with the last known state and a `notFinished`
  text that asks to make the same call again: `session_pr_checks` with `wait`,
  `session_pr_wait-for-review`, `session_pr_drive` in review mode (state `NOT_FINISHED`) and
  `asks_wait-for-response`. New ones take one look and return. Without this, waits of many clients
  overlap and the daemon is never free. A blocking `asks_create`, or a wait with a `waiterId`, returns
  `pending`: `notFinished` says why, `next` says what to do, and the receipt stays valid.
- **The daemon exits** at the first moment no call is running, and the tray starts it again on the
  new code. On a busy server, the calls already running when it notices the change set the
  restart deadline. Ordinary calls get 31 minutes from their start, or up to 61 minutes for
  longer combined waits such as review and checks. Later calls cannot move the deadline.
- **Post-merge deployment watches** already running can take longer. Each service starts a new
  window when its turn arrives, including services detected from the merged files. The daemon
  allows the larger of 1,800 seconds and the requested per-service timeout (default 600 seconds),
  plus 60 seconds. Three consecutive 1,800-second waits can therefore take 90 minutes.
  The shim allows the same window plus 120 seconds instead of 60. It receives the service
  starts even when the caller does not request progress. A stalled service cannot renew its
  own window. The timeout accepts positive safe integer seconds. Both layers cap the converted
  duration at half the largest safe integer in milliseconds. Railway splits poll sleeps above
  2,147,483,647 milliseconds and caps them at the remaining deployment budget.
  A host such as Codex may still end a request earlier under its own transport timeout.
- **A call still running at that limit** gets an error that says it may have taken effect. Check the
  state before repeating it.

While it waits, `/health` reports how long it has waited and the current deadline, which can advance at a service boundary.

```bash
curl -s 127.0.0.1:48765/health | jq '.restartWait'
# { "waitsFor": "running-work", "waitedSeconds": 312, "maxWaitSeconds": 1859.9 }
```

Not handled: on a busy machine, new code can take the entire restart window to go live. A module the old
process loads for the first time during the wait comes from the new checkout, so such a call can fail
with an error about a missing function.

`minsky mcp restart --execute` does not wait like this. It gives running calls five seconds.

### Migrations are not applied automatically

Nothing applies database migrations for the daemon. No Minsky process migrates on boot (every
one of them points at the same shared database, so `MINSKY_AUTO_MIGRATE` is opt-in and off), and
the GitHub workflow that used to apply them on every merge to main is disabled while the daemon
is the deployment target. So a daemon can load code that expects a newer schema than the database
has.

The daemon checks for that and reports it. When it starts, it records the migrations shipped with
the build it loaded (one hash per migration file). It then compares that fixed list against the
database's migration ledger and puts the result on `/health`:

```bash
curl -s 127.0.0.1:48765/health | jq '.schema'
# up to date:   { "state": "current", "checkedAt": "..." }
# not applied:  { "state": "behind", "pending": 1, "pendingTags": ["0122_..."],
#                 "apply": "minsky persistence migrate --execute", "checkedAt": "..." }
# not checked:  { "state": "unknown", "reason": "...", "checkedAt": "..." }
```

The list is fixed at startup on purpose. The daemon keeps running the code it loaded while the
checkout under it moves, so re-reading the files later would compare the database against
migrations this process does not have. A restart picks up the new list.

How to read each state:

- **`behind`** is confirmed: these migrations are in the build and not in the ledger. Apply them
  with the command in `apply`, from the checkout the daemon runs from:

  ```bash
  minsky persistence migrate --execute
  ```

  No restart is needed. The daemon re-reads the ledger within about 30 seconds.

  On a live database the command applies a migration only with the operator's yes. What it
  checks, and how to get the yes, is in
  [How a database change reaches the live database](local-migration-workflow.md).

- **`unknown`** means the comparison was not made. It is not evidence the schema is current, and
  it is not evidence of pending migrations either, so do not apply migrations on it alone. Read
  `reason`: a daemon that just started has not finished its first read yet (ask again in a few
  seconds); a database that is not serving queries cannot be read; a ledger read that did not
  finish within 5 seconds was abandoned and is retried about 30 seconds later; a migration file
  that could not be read at startup needs a fixed checkout and a restart. A database with no
  ledger table at all is also `unknown`, not `behind`: that is what a new, empty database looks
  like, and also what one that lost its ledger looks like, and the daemon cannot tell them apart.
  `minsky persistence check` makes the same comparison by hand.

- **`current`** is re-read every 5 minutes.

The field is present whenever the daemon is connected to a database. It does not change `status`
or `ready`, deliberately: the tray restarts a daemon that stays not-ready, and a restart cannot fix
a schema that is behind. `/health` never waits on the ledger read. The read runs in the
background, and the route reports the last answer, so a slow database cannot make the route miss
the tray's 2-second limit. When the readiness probe fails, the daemon issues no ledger query and
keeps reporting the last answer it had, so a known `behind` does not disappear during a bad poll.
The daemon also logs a warning when the state becomes `behind` or `unknown`.

`deployment_wait-for-latest` for `minsky-mcp` fails while `schema` is `behind` or `unknown`. For
`behind` its error names the pending migrations and the apply command; for `unknown` it gives the
reason and says to retry or diagnose, not to migrate. That check is what catches a merged
migration: without it, the first sign is a query failing on a missing column. Not handled yet:

- A merge that nobody follows with a deploy check. `/health` still reports it, but nothing sends
  an alert.
- A CLI or stdio process running newer code than the database. It serves no `/health`;
  `minsky persistence check` makes the same comparison on demand.
- The reviewer service, which has its own migrations and does not report this field.

### Reading and restarting the daemon without the tray

The cockpit tray's GUI menu also offers start/stop/restart, but a wedged daemon recovered only
from there is operator-only: a human at a Mac menu bar, while every DB-backed MCP tool times out
for every conversation on the machine and `/health` answers 200 throughout. Two commands cover
that case from a shell.

```bash
minsky mcp status            # state, pid, port, uptime, readiness, and a remedy line
minsky mcp restart           # PREVIEW only — prints what it would do and changes nothing
minsky mcp restart --execute # sends SIGTERM; the tray respawns it
```

Both are also MCP tools (`mcp_status`, `mcp_restart`) — but reach for the **CLI** when MCP calls are
what is failing, since it opens its own connection and does not traverse the shim. In a measured wedge the CLI served the identical read in 1.19s
while the MCP path hung past 120s.

`minsky mcp status` exits non-zero when the daemon is not serving, so it scripts. It reads `ready`
and `persistence.reason` from the health body, so a daemon reporting it cannot serve DB-backed work
is surfaced with the reason and with the restart as the named remedy — rather than leaving the next
reader to derive the two-process topology from scratch.

`restart` is preview-by-default because the daemon is shared: every conversation on the machine
loses its transport session at once. ADR-038 §Question 6 accepted that cost on a measurement — six
concurrent clients recovered in 8–14ms once the daemon was back — and the shim retries
connection-refused for 15s, covering the ~5.1s cold start. What is NOT covered is a call already
accepted and in flight; those fail and are not retried. The preview prints all of this.

`restart` refuses rather than killing when the port holder is not an identified `minsky-mcp` daemon,
and the kill itself re-reads the live command line first — the pid comes from a file written at
boot, and this daemon can live 20+ hours, which is a long window for pid reuse.

### Decision record: why there is a restart command, and why there is no zero-downtime handover

This corrects a premise in an Accepted RFC, so it is recorded here where a reader of this repo
will find it.

**ADR-038 §Question 6 — MATCH.** It already ACCEPTED shared fate for the restart path, calling it
"measured and cheap": all N conversations lose their transport session at once, recovery is
per-client and lazy, and six concurrent clients recovered in **8–14ms** with zero
surfaced failures when measured. `minsky mcp restart` does not change those semantics — it surfaces them, and its
preview quotes the measurement rather than warning vaguely. The one exposure ADR-038 named for
Phase 2, the ~5.1s cold-start window, is discharged: the shim retries connection-refused for 15s
(`RETRY_WINDOW_MS`). What is still lost is a call already ACCEPTED and in flight; the preview says
so.

**ADR-038 §Question 4 — EXTEND, as designed.** The discovery file at
`~/.local/state/minsky/local-mcp.json` exists so that "`minsky` commands and the tray can find a
daemon they did not spawn". These are the first `minsky` commands to use it that way.

**"RFC: Thin hooks" §Answerer recovery (Accepted 2026-08-11) — PARTIALLY IMPLEMENTED.** The RFC requires that persistent degradation "surface in the daemon's health semantics
**and** trigger a supervisor restart". Both halves are implemented: `ready` is an observed
round trip, not a static capability read, and the Rust tray's supervisor restarts a daemon that
stays not-ready past a poll threshold. This command surface is neither half: it is the manual
path for when neither has fired yet.

**ADR-041 — considered, does not govern (Proposed, gateway unimplemented), corroborates.** Its
§Question 3 warns that queueing "converts a fast local failure into a slow one". That is why the
readiness probe is bounded and why this command is not on the daemon's own request path.

#### Restart cadence, measured — and the correction that matters more than the number

Measured from `~/.local/state/minsky/mcp-disconnect-log.json` (23,859 records) plus `ps`
and the discovery file.

- **The aggregate `process_start` count is NOT this daemon's restart count.** On one measured day,
  51 starts spread across five hours included exactly ONE of the shared daemon. The rest are
  per-invocation stdio server processes (hooks, subagents, tests). Under ADR-038 a conversation runs
  `minsky mcp shim`, which is a CLIENT and writes no `process_start`.
- **Quiet-regime lifetimes are long:** one instance ran **20h45m**; its successor ran ~4h. Every
  `staleness_exit` in the preceding week carries an uptime of **10–44 hours**.
- **Active-development lifetimes are minutes.** While a branch was merging to `src/`, the daemon
  staleness-exited and respawned roughly every **4–8 minutes**.

**So the cadence is BIMODAL, and pooling the two regimes and reporting the quiet one misdescribes
it.** The Thin-hooks RFC's §Host contract builds its trilemma on
"~100 restarts/day"; that figure does not describe a quiet day — a daemon cannot reach 20h45m under
it — but it may be about right for a day of active `src/` merging.

**Consequence for option 4 (zero-downtime restart choreography: start-new → handover → drain-old),
which the RFC marks "unpriced" and assigns to daemon-lifecycle work.** Its benefit is a direct
function of restart frequency, so a bimodal cadence makes the benefit bimodal too:

|                                | fail-open cost of option 1 (accept the windows)                              |
| ------------------------------ | ---------------------------------------------------------------------------- |
| quiet regime (~1/day)          | ~5 seconds per day — negligible, and mostly absorbed by the shim's 15s retry |
| active regime (~every 4–8 min) | materially worse; not properly measured                                      |

The cost side is not bimodal: socket handover or `SO_REUSEPORT` on the Bun HTTP server, a drain
protocol for stateful per-connection MCP sessions, tray-side coordination in Rust, and a new failure
mode where two daemons are briefly live and contend for the same pool.

**Recommendation: do not build option 4 on the quiet-regime numbers alone, and do not treat this as
settled.** Before the RFC's host-contract ask goes to the principal, bucket `process_start` by hour
across a week and report the two regimes SEPARATELY. A pooled statistic describes neither. That
measurement is not done yet.

The gap that `ready` closes: a tray-supervised daemon can run for 31 hours serving `/health` 200
with the right `service` identity and no database at all. Nothing is wrong with the endpoint — it
is answering the question it was asked. Every DB-backed tool call against that daemon would have
failed at call time, while the connection itself looked healthy, because tool registration does not
need the database. Triage from a green connection points everywhere except the daemon.

**`minsky setup local-http --execute` refuses to migrate onto a not-ready daemon**, before it
writes anything. That is the check that must fail loudly, rather than the operator discovering it
when conversations start failing. A daemon built before `ready` existed is judged on
`persistence.mode` instead, so an older daemon is classified correctly rather than refused outright.

**"Before it writes anything" is an ordering guarantee, not a statement of intent.** The
daemon step runs first and the config write is the last thing `--execute` does, so every refusal —
not-ready, foreign, or spawned-but-never-healthy — leaves `.mcp.json` and its backup directory
untouched. `setup-local-http.test.ts` asserts the config bytes are unchanged after each refusal;
asserting on the message text alone would pass either way, and a test of `ensureDaemonRunning` in
isolation has no config to observe.

### Which repo the daemon binds

The spawned daemon is passed `--repo` for the project whose entry was migrated, and the command
prints the exact spawn line so the choice is visible rather than implicit. A machine-wide daemon
serving several projects is a live design question that this
command does not settle.

## Troubleshooting

**The command reports "No Minsky MCP entries found".** It scanned the wrong project root. Pass
`--repo <path>` explicitly — the default is the current directory, and a `.mcp.json` is per-project.

**It refuses to start the daemon, naming something else on the port.** Another application holds
`48765` and does not identify as `minsky-mcp`. Stop it and re-run; the command will not spawn a
daemon that would lose the bind race and leave your config pointing at someone else's server.

**It refuses to migrate, saying the daemon cannot reach the database.** The daemon on the port is a
real `minsky-mcp` daemon but reports `ready: false` — it booted without a persistence provider, so
its DB-backed tools would fail at call time. Nothing was written. Restart the daemon (the tray
supervises it) and re-run once `/health` reports `"ready": true`. See §Liveness is not readiness.

**A conversation still spawns the old server.** Claude Code reads the config at conversation start.
Restart the conversation.

**Revert reports a stale discovery record.** The recorded pid's live command line is no longer a
local daemon — it already exited, or the number has been reused. Nothing was killed, deliberately.

**Calls hang for seconds, then everything is quick again.** One thread answers every conversation, so
synchronous work on it stops them all. Each stall of a second or more leaves one line in
`~/.local/state/minsky/logs/mcp-daemon-stderr.log`:

```
[event-loop-stall] <time> no call was answered for 26.1 s (CPU used: 0.1 s). Running: session.start (41.3 s), ...
```

CPU time close to the length of the stall means that the server was computing. Close to zero means
that it waited, for a synchronous child process or for a free CPU. The names are what ran meanwhile,
most recently started first: the cause is usually near the front, and long waits stand at the end.

## Related

- ADR-038 — the topology decision, including why the shim exists.
- `docs/architecture/stdio-proxy.md` — the entry shape being replaced.
- `docs/architecture/hosted-vs-local-mcp-capabilities.md` — why the hosted Railway server is not a
  candidate for this (it is metadata-only: no git, no workspaces).
