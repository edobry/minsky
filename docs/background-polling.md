# Background polling and wake-signal mechanisms

> **Purpose:** catalog the mechanisms an in-conversation agent can use to wait
> on or learn about async events, identify the wake-signal transport gap, and recommend the
> short-term bridge until mesh push and the cockpit land.
>
> **Audience:** any agent (or human reading on its behalf) deciding how to resume work after
> an external event — PR review landed, Ask responded, sweeper output ready, CI completed,
> sibling PR merged.

The question this doc answers: **where does an in-conversation agent learn about things
that happen between its own tool calls?** "I'll wait for the user to ping me" is the
failure mode this catalog exists to prevent.

---

## 1. Transport-class taxonomy

Every mechanism below falls into one of three classes. Picking the right _class_ first is
more important than picking the right _mechanism_; classes differ on who initiates, where
delivery lands, and whether the agent's conversation context receives the signal at all.

### Class A — Push (server → harness → agent context)

The originating event triggers a transport layer that pushes a signal **into the agent's
conversation context**. The agent does not initiate; it receives. This is the only class
that closes the gap completely — the agent learns about the event without having to call
any tool.

Push transports require harness support: the harness must be willing to accept and render
an out-of-band signal as a system-reminder, tool result, or equivalent context injection.
At Minsky's current state, this class is mostly aspirational — Claude Code's `/mcp` panel
may render `notifications/message` (unconfirmed) but does not surface them
into the model's context.

### Class B — Pull-on-tool-call (middleware enrichment on tool boundaries)

When the agent calls _any_ MCP tool, middleware on the dispatch path enriches the response
with relevant out-of-band signals — pending wakes, fresh memory, attention notifications —
before the tool result is returned to the agent. The agent sees the signal _inside_ the
next tool result it would have received anyway; no new tool call required.

This class is **the natural fit for an in-conversation consumer** when push isn't
available. The signal is delivered piggyback on tool calls the agent is going to make
anyway, with bounded latency: at most one tool-call interval. The seam exists
(`enrichToolResponse` in `src/mcp/middleware/memory-enrichment.ts`) — currently used for
memory enrichment, but extensible to wake signals with a small additional sink.

### Class C — Agent-driven poll (agent calls a query tool, possibly self-paced)

The agent itself calls a query tool (`asks_list`, `pr_watch_list`, GitHub read tools)
and inspects the returned state. Self-pacing wraps the call in `ScheduleWakeup`, `/loop`,
`Monitor`, or `CronCreate` so the agent doesn't have to think between calls.

This class works today without infrastructure changes, but it's costly: every poll burns
context, every poll is a model invocation, and the latency floor is the polling interval.
It is the right shape when you're _already_ idle and willing to pay the cost; it is the
wrong shape as the steady-state mechanism for a busy agent.

---

## 2. Mechanism catalog

Each mechanism is recorded as: **class**, **shape**, **fit profile**, **latency**,
**example**, **production status**.

### 2.1 `notifications/message` — server-pushed MCP log notifications

- **Class:** A (push)
- **Shape:** MCP server emits `notifications/message` over the active transport (stdio /
  HTTP). The MCP client (Claude Code, etc.) decides whether to render it.
- **Fit:** would be the right shape for "server has something to tell the agent" if Claude
  Code rendered it into the model's context. The MCP signaling spike concluded `/mcp` UI rendering
  is **unobserved from agent-side**; its recommendation locks in `exit-plus-message` for
  staleness only.
- **Latency:** transport-bounded (sub-second).
- **Example:** https://app.notion.com/p/439937f03cb481629fa3f047294af205 Recommendation §.
- **Production status:** **inert for in-context delivery.** Fires server-to-client; UI
  render path unconfirmed, no path into the model context. Track the cockpit work and
  any future Claude Code roadmap for changes.

### 2.2 Mesh signal push — long-term subscriber

- **Class:** A (push)
- **Shape:** LISTEN/NOTIFY on Postgres + SSE delivery to subscribers. Cross-session.
- **Fit:** the canonical long-term answer for `coordination.notify` Asks and for cross-session
  attention signals. Should subsume Class A coverage when it lands.
- **Latency:** target sub-second.
- **Example:** none yet.
- **Production status:** **not built yet.** A spec exists; there is no implementation. Until it
  ships, Class A coverage is effectively zero for in-context delivery.

### 2.3 `OperatorNotify` from `mcp__minsky__pr_watch_run`

- **Class:** A (push) — but pushed to **operator desktop**, NOT agent context.
- **Shape:** the production `runWatcher` is invoked on a periodic scheduler
  with a real `GithubPrClient` (`src/adapters/shared/commands/pr-watch.ts:283-284`). On a
  matching event (`review-posted`, `merged`, `check-status-changed`), it fires
  `operatorNotify.bell()` + `operatorNotify.notify(title, body)`
  (`src/domain/pr-watch/watcher.ts:255-256`).
- **Fit:** signals to the _human operator_ watching the laptop. Useful for "go look at
  this." Does NOT close the in-conversation gap.
- **Latency:** ≤ 1 polling interval (default 30–60s for active windows).
- **Example:** register a watch via `mcp__minsky__pr_watch_create` with `event:
"review-posted"`. The watcher fires terminal-bell + native OS notification when matched.
- **Production status:** **wired** for desktop delivery.
  **Residual gap for agent context:** the delivery target is the laptop, not the agent's
  conversation. Closing that gap is exactly the work `docs/background-polling.md §4` names
  as the wake-signal transport gap.

### 2.4 `LoggingWakeSignalSink` — operator-readable stdout `ask.wake` events

- **Class:** A (push) — but pushed to **operator stdout**, NOT agent context.
- **Shape:** `src/domain/ask/wake-on-respond.ts`. When a `quality.review` Ask transitions
  `suspended → responded` (via the reconciler at `src/domain/ask/reconciler.ts:316`), the
  default sink writes `ask.wake <JSON-payload>` via `log.cli`. Operators tail and grep the
  stream.
- **Fit:** operator audit + diagnostics; downstream input for any consumer that can read
  the line.
- **Latency:** transport-bounded.
- **Example:** `grep '^ask\.wake' <log>` shows wakes the reconciler emitted.
- **Production status:** **wired.** Not in-agent-context; gap is on the consumer
  side, not the producer. Extension point: implementing a second `WakeSignalSink` that
  _also_ persists wakes to a queryable store closes the consumer-side gap (see §5 below).

### 2.5 `enrichToolResponse` middleware on `CallToolRequestSchema`

- **Class:** B (pull-on-tool-call)
- **Shape:** `src/mcp/middleware/memory-enrichment.ts` and the wiring at
  `src/mcp/server.ts:705-714`. The MCP `CallToolRequestSchema` handler invokes
  `enrichToolResponse(name, args, memoryService)` after every allowlisted tool call,
  appending a `{type:"text"}` content block with relevant memory results.
- **Fit:** **the natural seam for in-conversation wake delivery.** Already handles the
  "augment any tool response with out-of-band context" pattern; extending to wake events
  is a sibling implementation of the same shape (different sink, different store).
- **Latency:** ≤ 1 tool-call interval (the agent learns about the wake at its next tool
  call). For an active agent, this is sub-second to seconds.
- **Example (memory; existing):** any allowlisted tool call returns `{content: [tool-result,
memory-enrichment-block]}`.
- **Example (wakes; proposed):** `{content: [tool-result, wake-events-block]}` when the
  calling session has pending wake events queued.
- **Production status:** **wired for memory enrichment.** Wake-event extension
  is the §5 short-term bridge proposal below.

### 2.6 `UserPromptSubmit` hook — `mcp__minsky__memory_search` results injection

- **Class:** B (pull-on-tool-call) — variant: pull-on-user-prompt
- **Shape:** `.claude/hooks/memory-search.ts`. Per CLAUDE.md `§Memory Usage — Bridge
mechanism (Claude Code only)`, a `UserPromptSubmit` hook invokes `memory_search` on
  non-trivial prompts and injects the top-K results into the model's context.
- **Fit:** Claude Code-specific bridge; the enrichment middleware (§2.5) is the harness-agnostic
  successor. Not a general wake-signal transport.
- **Latency:** ≤ 1 user-prompt round-trip.
- **Production status:** **wired (Claude Code only)**. It stays: retiring it is undecided, and waits for a
  measurement that the enrichment middleware carries its load.

### 2.7 `ScheduleWakeup` — in-conversation self-pacing

- **Class:** C (agent-driven poll)
- **Shape:** Claude Code deferred tool. `ScheduleWakeup({delaySeconds, prompt, reason})`
  schedules a self-resume of the current `/loop` invocation. Used by `/loop` dynamic mode.
- **Fit:** "I'm idle waiting for X; come back in N seconds." Bounded by cache-window
  economics (≤ 270s keeps cache warm; 1200–1800s for genuinely-idle waits).
- **Latency:** the chosen `delaySeconds`.
- **Example:** waiting for a long build to finish; check back every 270s.
- **Production status:** **available (Claude Code only).** Harness-specific.

### 2.8 `CronCreate` / `/schedule` — cross-conversation cron routines

- **Class:** C (agent-driven poll, persisted)
- **Shape:** `CronCreate` registers a routine; `/schedule` skill manages them. Routines
  fire on a cron schedule and dispatch a fresh agent context.
- **Fit:** "every morning, do X." Not for tight-loop polling — overhead is high.
- **Latency:** cron-precision.
- **Production status:** **available (Claude Code).**

### 2.9 `/loop` skill — recurring task driver

- **Class:** C (agent-driven poll)
- **Shape:** `.claude/skills/loop/SKILL.md`. Wraps a prompt or slash command in a recurring
  loop. Two modes: fixed interval (`/loop 5m /foo`) and dynamic (the model paces via
  `ScheduleWakeup`).
- **Fit:** "keep doing X every N." Caps polling cost at the chosen interval.
- **Latency:** the chosen interval (or model-chosen for dynamic).
- **Production status:** **available (Claude Code).**

### 2.10 `Monitor` — stream tail / wait-for-condition

- **Class:** C (agent-driven poll, but blocking with line-by-line notification)
- **Shape:** Claude Code deferred tool. Monitors a background process; each stdout line is
  a notification. Supports until-loops (`until <check>; do sleep 2; done`) for "wait until
  X."
- **Fit:** "watch this process / file / log stream until something happens." Right shape
  for tailing the `ask.wake` stdout from `LoggingWakeSignalSink`.
- **Latency:** sub-second once a line is written.
- **Production status:** **available (Claude Code).**

### 2.11 `mcp__minsky__session_pr_wait-for-review` — blocking review wait

- **Class:** C (agent-driven poll, server-side)
- **Shape:** MCP tool that polls the forge until a review appears (or timeout). Default
  `since` is the PR's `created_at` timestamp, so pre-existing reviews on the PR
  match by default; `reviewer: "minsky-reviewer[bot]"` filters identity. On timeout the
  result includes `lastSeenReviews` (each entry annotated with a `rejectionReason`) and
  `sinceUsed` so the caller can diagnose the miss without a separate
  `pull_request_read get_reviews` round-trip. Backends that don't implement
  `ReviewOperations.getPullRequestCreatedAt` fall back to call-start
  for the `since` threshold.
- **Setup, rate limit and progress:** `timeoutSeconds` covers the whole call, and a progress
  message is sent before the lookups that precede the first poll. If the time runs out there,
  the result names the unanswered lookup in `setupStalledAt`, with `pollCount: 0` and, without an
  explicit `since`, `sinceUsed: "unresolved"`; no review was read, so this is not the reviewer's
  silence. If GitHub's rate limit stopped the final re-read, `githubRateLimit` carries its
  headline. A rate limit during an earlier poll ends the wait with that error.
- **Which review it returns:** when several reviews pass the filters, the tool
  returns the reviewer's **standing verdict** — their latest decision-bearing review
  (APPROVED / CHANGES_REQUESTED / DISMISSED) — not the first in listing order. Since
  `listReviews` returns GitHub's chronological order, first-match would mean the
  EARLIEST match: an APPROVED could be returned while a newer CHANGES_REQUESTED from the
  same reviewer sat on the SAME commit, which `/implement-task §9` reads as merge
  authorization. `requireCurrentHead` does not disambiguate this — it bounds a review to
  the current CODE, not to the reviewer's current VERDICT, and admits every review on
  HEAD. A COMMENTED review still matches (`session_pr_drive` branches on it) but never
  supersedes a decision.
- **Fit:** **today's correct answer for "babysit a PR through reviewer-bot iteration."**
  See worked example §6.
- **Latency:** typical 30s–2min after push; bounded by the call's `timeoutSeconds`
  (1–1800).
- **Production status:** **available (DONE).** Cited by `/implement-task §9` as the
  default mechanism.

### 2.11a `mcp__minsky__session_pr_drive` — convergence-tail driver (review-wait + checks-wait)

- **Class:** C (agent-driven poll, server-side) — composes two existing Class-C waiters.
- **Shape:** MCP tool that sequences `session_pr_wait-for-review` then, on an
  APPROVED review, `session_pr_checks wait:true`, returning ONE terminal state:
  `READY_TO_MERGE` / `CHANGES_REQUESTED` / `COMMENT` / `CHECKS_FAILED` / `CHECKS_TIMEOUT` /
  `REVIEW_TIMEOUT` (plus `UNRECOGNIZED_REVIEW_STATE` for a forge review state neither
  case, e.g. `DISMISSED`). `NOT_FINISHED` is no outcome: the daemon restarts and ended the wait
  early, so make the same call again. `COMMENT` is never treated as approval. Reduces the ~6 manual
  calls an orchestrator would otherwise hand-drive per PR (wait → branch → checks wait → branch)
  to 2: `session.pr.drive`, then — on `READY_TO_MERGE` — the orchestrator's own
  `session.pr.merge` call.
- **Design decision — deliberately does NOT merge.** Every merge gate in this repo
  (bundle-boot-smoke, deploy-verification, bypass-merge guards, etc.) is a harness-side
  Claude Code PreToolUse hook matched on the MCP tool name `mcp__minsky__session_pr_merge`.
  A server-side driver that internally called the merge domain function would bypass every
  one of those hooks. So this tool stops at the terminal state and the caller makes the
  `session.pr.merge` call itself, so all gates fire normally. A server-side merge that
  re-hosts the full gate battery is out of scope pending ADR-028's dispatcher.
- **postMerge mode.** A second flag (`postMerge: true`) runs AFTER the caller's own merge
  succeeds: `deployment.wait-for-latest` across every deploy service the merged PR's
  changed files affect (via `servicesToVerify`, `@minsky/domain/deployment/restart-rule`;
  auto-detected from `RepositoryBackend.review.listChangedFiles`, or an explicit `services`
  override) and reports terminal deployment records per service.
- **Fit:** the correct answer for "drive an APPROVED-bound PR to a mergeable/blocked
  terminal state without hand-driving the wait → branch → wait sequence."
- **Latency:** sum of the two composed waiters' latencies; each independently bounded by
  its own `timeoutSeconds`.
- **Production status:** **available.**

### 2.11b `mcp__minsky__session_pr_checks` (`wait: true`) — blocking CI-check wait

- **Class:** C (agent-driven poll, server-side)
- **Shape:** MCP tool that polls the forge's check-runs + combined-status APIs until every
  check reaches a terminal state (or the timeout elapses). `wait: false` (default) is a
  single fetch with no polling or timeout semantics. `wait: true` blocks server-side;
  `timeoutSeconds` (default 600) and `intervalSeconds` (default 30) bound the wait.
- **Progress signal:** when the caller supplies an `onProgress`
  callback (the MCP `context.onProgress` hook), it fires:
  1. **Once at the very start of the call**, before session resolution and repository-backend
     construction run — the message is
     `"Resolving session and repository backend..."`.
  2. **Once per poll interval** thereafter, while checks remain pending, with a
     `"Waiting for N pending check(s)... (Ns remaining)"` message.
     A caller that renders `onProgress` messages as a progress indicator will therefore see one
     extra message at the very start of every `wait: true` call, before the first poll message —
     this is intentional: it is the only way to signal "the call is alive" during
     the setup phase, which has no other progress signal reachable.
- **Whole-call timeout bound:** `timeoutSeconds` bounds the ENTIRE call, not just the
  polling loop. A bound on the poll loop alone would leave a stall in
  session resolution or backend construction (both of which run BEFORE the first poll)
  completely unbounded; one observed call ran silent for 1824s
  against a 900s `timeoutSeconds`. A timeout during setup returns the SAME result shape a
  loop-side timeout returns —
  `{allPassed: false, summary: {total:0, passed:0, failed:0, pending:0}, failingChecks: [], timedOut: true}`
  — a caller cannot distinguish a setup-phase timeout from a loop-phase timeout from the result
  alone (nor does it need to; both mean "did not complete within `timeoutSeconds`").
- **Structured payload is trimmed by default.** The structured (`json`) result carries
  the summary counts always, plus `failingChecks` — the failed and still-pending entries — when
  not all checks passed; on an all-green result the per-check array is dropped entirely, giving a
  constant ~155-char payload. This is the `trimChecksResult` shape, which
  `session_pr_drive` (§2.11a) also uses; callers read `allPassed` and merge on the green path, and drill into a failing
  job's `runId` (recoverable from `failingChecks`) on the red one. Pass `fullBody: true` for the
  complete breakdown. **The CLI's text output is unaffected** and always renders every check.
- **Fit:** the correct answer for "block until CI finishes on this session's PR." Composed by
  `session_pr_drive` (§2.11a) as its checks-wait step after an APPROVED review.
- **Latency:** bounded by the call's `timeoutSeconds`; sub-interval for a PR whose checks are
  already all terminal at call time.
- **Production status:** **available (DONE).**

### 2.12 `mcp__minsky__pr_watch_create` + scheduler — registered PR-state watch

- **Class:** B (pull-on-tool-call) — agent-context delivery via `WakeSignalSink`. Also fires Class A (laptop) notifications via `OperatorNotify` for operators who want desktop alerts. See §2.3 for the operator-side path.
- **Shape:** `pr_watch_create` registers a DB row (including the registering agent's `parentSessionId` captured at call time); the scheduler invokes `pr_watch_run` periodically against the production `GithubPrClient`. On match, the watcher fires both `OperatorNotify` (desktop bell + native notification) AND emits a `pr.watch`-kind row to `wake_pending` keyed on `parentSessionId`. The `enrichWakeResponse` middleware drains the row on the registering agent's next allowlisted MCP tool call (per the §5 bridge's pull-on-tool-call seam).
- **Fit:** registered PR-state watch outliving the conversation. Right shape when the watch survives across session restarts AND for in-conversation delivery to the registering agent. Coverage profile inherits the v0 bridge's addressing constraints — wake delivers when the next MCP call carries a session arg (`session`/`sessionId`/`task`/`taskId`) that resolves to the registering session; otherwise telemetered as `wake.enrichment.no_session_id`.
- **Latency:** ≤ 1 polling interval for the predicate match + ≤ 1 tool-call interval for delivery to the registering agent.
- **Production status:** **wired** for both desktop notify and agent-context delivery. The InterfaceBinding model (not written yet) is the long-term retirement path for v0 addressing limitations.

### 2.13 `mcp__minsky__asks_list` — agent-driven query against Asks

- **Class:** C (agent-driven poll)
- **Shape:** MCP tool. Returns Asks filtered by state, kind, parent session, etc. The
  in-conversation agent calls it periodically to detect Asks that have transitioned to
  `responded`.
- **Fit:** universal — works for any consumer with Ask access. Cost: every poll is a tool
  call (model + transport overhead).
- **Latency:** the chosen polling interval.
- **Example:** wrap in `/loop 30s` while waiting on a `quality.review` Ask response.
- **Production status:** **available.** The dog-food consumer for the Ask system; works
  today without infrastructure changes.

### 2.13a `mcp__minsky__asks_wait-for-response` — blocking Ask-response wait

- **Class:** C (agent-driven poll, server-side)
- **Shape:** MCP tool that blocks until an Ask reaches a response-bearing state
  (`responded` / `closed`, returning the response payload), a non-response terminal
  state (`cancelled` / `expired` — returns immediately without blocking to timeout), or
  the timeout elapses (returns the still-pending state). Polls `AskRepository.getById`
  server-side; clamps mirror `session_pr_wait-for-review` (timeout default 600s / [1, 1800];
  interval [5, 60]), but the interval default here is 15s, where the review wait's is 30s. The agent-side analogue of `session_pr_wait-for-review`
  for the Ask system — supersedes the `/loop` + `asks_list` poll workaround
  for the "Ask responded" case.
- **Gating semantics:** caller-managed — the tool does the wait only; it does NOT mutate
  task status. Task↔ask linkage is the ask's `parentTaskId` (set at create time).
- **Fit:** the correct answer for "I filed a `direction.decide` / `authorization.approve`
  ask and need to block until the operator answers." Depends on the production advancement
  loop so the ask can actually reach `responded`.
- **Latency:** bounded by the call's `timeoutSeconds`; sub-interval for an already-resolved
  ask.
- **Production status:** **available.**

#### Before filing a decision

The owner of the work checks the current task, prior decisions and any open question first.
When resuming older work, verify that the answer would still change what happens next.
Keep missing evidence with the owner. The asks supervisor checks a disputed or unowned
question before bringing it back to the operator. Age alone grants no permission.

First look at what the operator already asked for. If their request includes the step, there
is nothing to ask: do it and report it. Otherwise quote the request in `whyNotCovered`
(`--why-not-covered`) and say why it does not include the step. The quotation stands in double
quotation marks and has at least three words. When there are no such words, name the places you
searched. A limit that an agent wrote in a task, a brief or a memory is no
reason. Without this text nothing is filed, and the refusal shows the operator's recorded
words for the task.

For an ordinary `direction.decide` or `authorization.approve` request, also give `asks_create`
two distinct reasons. In `whyOperator`, say what only the operator can decide. In `whyNow`,
name the current work the answer changes. The CLI flags are `--why-operator` and `--why-now`.
A permission request still needs `downsideIfWrong`. An operator incident can go through
without these texts. Acknowledging a wording warning cannot replace them.

If the command identifies an existing open decision, read that ask and update its evidence
as needed. This response gives you neither a new wait nor the authority to use an old answer.

#### Waiting after the turn has ended

Claude Code starts a new turn in a chat when a background command of that chat ends,
whatever the reason. So a Claude chat does not hold its turn for an operator's answer.
`asks_create` returns `waitCommand` to it, which is the command form of this tool:

```
minsky tools asks wait-for-response <id> --waiter-id <receipt> --until-answered
```

A Claude chat that will act on the answer starts it once, with Bash and
`run_in_background: true`, whatever else it is doing, then goes on with other work, or ends
its turn. The command looks at
the Ask every 30 seconds without a time limit, and costs no model calls. It reads the
database itself, so a restart of Minsky's server does not concern it. It ends with one of
these, and never with the answer:

| `status`               | What happened                                                                                                   | What the chat does                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ready`                | The operator answered                                                                                           | Claims the answer: `asks_wait-for-response` with that `id`, `waiterId` and `claim: true`                                    |
| `cancelled`, `expired` | The Ask ended without a decision                                                                                | Nothing is approved                                                                                                         |
| `edited`               | The question changed after it was filed                                                                         | Goes on with the `waiterId` and `waitCommand` that its own `asks_edit` returned. When someone else made the edit, see below |
| `closed`               | The operator did not answer. Minsky closed the Ask, for example because its task ended, or an agent answered it | Nothing is approved                                                                                                         |
| `unarmed`              | No receipt is left. The answer was already claimed, or the Ask was filed without a receipt                      | Nothing is approved                                                                                                         |

A receipt is bound to the title, the question, the options and the context refs. An edit that
names one of them ends the receipt, and a wait that runs with it ends as `edited`.

- **The chat that filed the Ask made the edit.** While the Ask has no answer, `asks_edit`
  returns a new `waiterId` with that edit, and to a Claude chat a new `waitCommand`. The chat
  starts that command and claims with that `waiterId`. The server knows a Claude chat by its
  conversation. Codex and the command line pass the `waiterId` they hold with the edit, as
  proof that they filed the Ask.
- **Someone else made the edit.** That edit returns no receipt and says that the receipt of
  the chat that filed the Ask no longer works. That chat reads the Ask again. If the wording
  is right, it names one of those fields again in `asks_edit`, with its `waiterId`, and is
  given a new receipt.
- **The Ask already has an answer.** The answer was given to the wording as it stands, so an
  edit by the chat that filed the Ask is refused and no receipt is issued. A receipt that was
  issued for that wording still takes the answer. One from before somebody else's edit takes
  nothing.

A wait that is lost ends with an error, for example after 120 failed reads in a row. That
takes one hour if they fail at once. It takes four if the database never answers, because a
read is given up after 90 seconds. Claude Code wakes the chat for an error too, and when the
command is killed. The chat then starts the command once more. If it fails again, for example
because this computer has no `minsky` or no access to the database, the chat keeps its turn
open instead, as described in the next section.

Limits:

- The command ends with the app that runs the chat, so closing the app or shutting down the
  computer ends the wait. A sleeping computer only pauses it.
- In sessions that run unattended (`claude -p`, the Agent SDK, cloud sessions) Claude Code stops
  a background command after 30 minutes, or two hours at most, and tells the chat. The chat
  starts it again.
- One waiting command holds about 90 to 150 MB of memory.

Over MCP the option is refused, because there it would hold the turn it is meant to free.
Run `bun scripts/verify-background-ask-wait.ts` to check the command against a real server
and a throwaway database.

#### Blocking an active agent

This is the way for Codex, and for every client that does not wake a chat. When an operator
decision gates all remaining work, generate a fresh UUID with
`bun -e 'console.log(crypto.randomUUID())'` and retain it before calling
`asks_create` with `blocking: true` and that `waiterId`. The shared command runs the first wait after routing and creation
events. Other requests remain asynchronous. The creation row describes filing,
and `wait` carries the decision or next step. The original agent keeps its turn
open and calls `asks_wait_for_response` (Codex spelling) with the returned `id`
and `waiterId` on every `pending` result. Renewals return the wait object directly.
Each call renews three 15-second polling windows, with progress where supported.
This bounds the sleep budget even for clients without progress support.

At the end of the last interval, Minsky reads the same Ask again and checks its owner,
route, question and receipt. An operator answer can now be `ready` even if it arrived
during the last sleep. On a server restart, a `pending` result with `notFinished` can
precede this check. Keep the receipt, follow the restart instructions and do not ask again.
A recovered filing identifies the original Ask. Renew its wait to learn the current outcome.

An ordinary `pending` result can go stale after the last read. An edit can keep the same ID
open while replacing the question and its receipt. Before presenting anything, check the
exact ID, wording, choices, owner, route and scope against the original filing. To recheck
the receipt, renew the wait with the original ID and `waiterId`, without claiming. If
anything changed, the question was resolved or the match is uncertain, do not prompt
even in plain text. Check each Ask independently.

Only if the same question still needs an answer on the original receipt and the repeat
rules allow it, explain it in ordinary prose with its original live link. Never open a
second response form. Minsky cannot dismiss a native form already shown by the client.
A late reply cannot reopen a closed Ask. Follow
[the refusal notice](asks-mutation-command-reference.md) if a typed reply crosses an edit
or answer. Another edit can still occur between the final lookup and the write.

Polling never consumes a decision, even when a client times out and the server
keeps polling. On `ready`, immediately repeat the wait with `claim: true` to
take the decision. Only an `answered` result carries a recorded operator response. Check the exact
choice against the original scope. Read any `response.note` alongside the choice and
respect its limits. A note cannot turn a refusal into permission. The `approved` field recognizes explicit
authorization responses and conveys no permission by itself. All existing
permission checks still apply. Ignore duplicate enrichment for the same id.
Cancellation, expiry, a changed question, lost ownership or an error grants nothing.
A conditional write consumes the receipt once. If the claim reply is lost,
stop. Read-only reconciliation via `asks_get` is for reporting only and cannot
authorize continuation. Proceed only after receiving the successful claim result
or separate explicit operator confirmation, subject to the same action guards.
Never repeat creation after a transport error.
If creation itself was interrupted, call `asks_list` with only `waiterId`.
This owner-scoped lookup bypasses pagination and never returns an answer.
Call it once. If the insert is not visible or routing is incomplete, the server
checks again after five seconds and then ten more. Resume only on the unique
`matched` id. Otherwise stop and report the uncertain filing and unarmed wait.
Never repeat the lookup or create a duplicate. The finite recovery limit applies
only to finding a filing. A confirmed pending decision still needs renewal.

For an asynchronous operator Ask that now blocks, adopt it with its id and the
`waiterId` returned at filing. This uses the same owner and single-claim checks.
Legacy rows without receipts support read-only polling only. A pending result needs
an active caller to renew. Neither this command nor wake enrichment launches a
stopped or disconnected Codex conversation. Restarting requires a new turn.
Run `bun scripts/replay-blocking-ask.ts` to exercise the SDK timeout, recovery, three
simulated minutes of renewals and the local Cockpit response endpoint.

### 2.14 `RemoteTrigger` / `PushNotification`

- **Class:** A (push) — Claude Code-internal primitives.
- **Shape:** Claude Code deferred tools. Not yet exercised in Minsky workflows; mentioned
  in deferred-tool list.
- **Fit:** unknown without spike. Likely useful for cross-conversation wake-up if the
  harness exposes them.
- **Production status:** **untested in Minsky.** Investigate as part of the event-resumption skill
  step or as a dedicated spike.

### 2.15 `scripts/hourly-watch.ts` — a look at all chats while the principal is away

- **Class:** A (push), for the chat that coordinates the others: a background command that ends
  wakes its chat (§2.13a). The other chats get their message from that chat with `SendMessage`.
- **Shape:** a plain program without a model. `/sign-off` starts it with
  `bun scripts/hourly-watch.ts --execute --start`. It looks once an hour and ends only when there
  is something to pass on, so a quiet night costs no model turn. The chat does what the output
  says and starts it again.
- **What it looks for:**
  - _Stalled chats:_ idle for 15 minutes, nothing running, and a task of their own that could be
    begun now. Own means filed or taken on by the chat and not claimed by another chat since. A
    task that is blocked, has an open ask, or says in its spec that nobody should begin it yet does
    not count. A wait for an ask is not running work. Any other wait counts for one hour. What the
    chat itself said counts for 12 hours: that its work is paused, or what a task, named by its id
    in the same sentence, waits for. So a chat that answers a message does not get it again.
  - _A broken main branch:_ open GitHub issues labelled `main-red`.
  - _A reviewer without quota:_ `reviewer_route_fallback` in the reviewer's log. The same event
    also stands for a refused sign-in, so the message says which of the two it is. Only when no
    provider is left does it ask for an ask with `severity: "incident"`, which reaches the phone.
  - _Main goals that stand still:_ with `--execute`, every look also runs the look the Cockpit
    runs every hour (`docs/standing-goals.md`). Unlike the three checks above, that look tells
    chats itself: it writes one message row per chat whose goal has stood still for three hours,
    and Minsky hands the row to that chat with its next tool result. Its findings go to the card
    on the Cockpit's first page, not into the report for the coordinating chat. What it did is
    written to the log of looks.
- **Limits:** one message per stop of a chat, at most 12 a night. The rest stands in the morning
  report. The messages about main goals are not among these: there the limit is one per
  standstill and chat.
- **When it cannot look:** each check answers found, clear or could not look. A failed check is
  repeated after five minutes, then reported once until it has worked again. A gap of more than
  90 minutes without a look, also right after the start or before the principal's return, stands
  in the next report.
- **How it ends:** with the principal's next typed message in that chat. It then prints the
  morning report, with the tokens of the turns it caused.
- **Try it:** without `--execute` it looks once, prints what it would report, and why each idle
  chat would get no message. It does not look at the main goals then. `--interval <minutes>`,
  `--idle <minutes>` and `--only <conversation id>` make a test short and keep it away from
  other chats. A run with `--only` does not look at the main goals either, so it tells no chat
  anything; the log of looks says `not-looked`. To have that look in a narrowed run, name it:
  `--only main-goals` looks at the goals of every chat, and together with
  `--only <conversation id>` at the goals of that chat alone.
- **Files:** state and a log of every look (`looks.jsonl`) under `~/.local/state/minsky/hourly-watch/`.
  The look at the main goals writes message rows into the database table `wake_pending` and,
  unless narrowed to some chats, `~/.local/state/minsky/standing-goals/looks.json`.
- **Not covered:** the Claude app closed or the Mac asleep, because it does not run then. Busy
  chats with the wrong work. Questions that stand only in a chat. Chats outside the desktop app.
  Chats that have been idle for more than 24 hours, because the list of running chats drops them.
- **Production status:** **available (Claude desktop app).**

### 2.16 `capacity-notices` — the Ops loop that messages the principal about the Claude plan

- **Class:** A (push), but pushed to the **principal's phone**, NOT agent context.
- **Shape:** local Ops runs it every minute on a Mac enrolled for Conductor sampling
  (`src/commands/ops/conductor.ts`). A child process decides from stored readings and files each
  event once in a local file; Ops sends what is waiting with `notifyPrincipal`. No model and no
  provider request.
- **What it tells:** a renewed week, stopped readings, a reset that is due, a shared week at 95%,
  capacity that is back after a used reset.
- **Database load:** the child reads the local tick file first and connects only after a newly
  stored Claude reading, or every five minutes.
- **Limits:** one message per event, at most six in 24 hours. "Capacity is back" is never held
  back and is not counted among the six.
- **Not covered:** Ops not running, or the Mac off or asleep.
- **Chats:** a chat that waits for capacity runs `minsky observability capacity wait` in the
  background (Class B, a local file poll every 20 seconds, no model, no database, no provider). It
  ends on the filed event and that wakes the chat. See
  [the notices](conductor-notices.md#chats-that-wait-for-capacity).
- **The checker near the limit:** while the local usage cache shows the shared week or Fable at 95%
  or more, `capacity-claude-refresh` keeps its 10-minute spacing when no chat works, instead of 60
  minutes. The limit of 150 checks a day holds; a whole day in that phase is 144. One usage command
  killed at its deadline without any output is a failed check with the normal backoff; the third
  in a row stops the checker.
- **Details:** [conductor-notices.md](conductor-notices.md).
- **Production status:** **wired.**

---

## 3. Decision matrix

For each event, the _right class_ first, then the _concrete mechanism_ within it.

| Event                                                 | Class today | Mechanism today                                             | Class with bridge | Mechanism with bridge  |
| ----------------------------------------------------- | ----------- | ----------------------------------------------------------- | ----------------- | ---------------------- |
| Reviewer-bot review posted on PR                      | C           | `session_pr_wait-for-review`                                | B                 | enrichment + wake sink |
| PR convergence tail (review -> checks -> merge-ready) | C           | `session_pr_drive` (composes wait-for-review + checks-wait) | B                 | enrichment + wake sink |
| `quality.review` Ask responded                        | C           | `asks_wait-for-response` OR `asks_list` poll                | B                 | enrichment + wake sink |
| `direction.decide` Ask responded (Claude chat)        | A           | `waitCommand` as a background command (§2.13a)              | (no change)       | (no change)            |
| `direction.decide` Ask responded (other clients)      | C           | `asks_wait-for-response`                                    | B                 | enrichment + wake sink |
| Sibling PR merged on `main`                           | C / B       | `git_log` poll OR `pr_watch_create` (B)                     | A (mesh push)     | mesh push subscriber   |
| CI completed on a PR                                  | C           | `pull_request_read get_check_runs` poll                     | A (mesh push)     | mesh push subscriber   |
| Another chat stopped while the principal is away      | A           | `scripts/hourly-watch.ts`, started by `/sign-off` (§2.15)   | (no change)       | (no change)            |
| Long subprocess finished                              | C           | `Monitor` (line-by-line)                                    | (no change)       | (no change)            |
| Sweeper output ready                                  | C           | `asks_list` poll                                            | B                 | enrichment + wake sink |
| Cron-fired routine                                    | C           | `CronCreate` / `/schedule`                                  | (no change)       | (no change)            |
| MCP server became stale                               | A (limited) | `notifications/message` + exit                              | (no change)       | (no change)            |

**Reading the table:** the "today" columns describe what works now. The
"with bridge" columns describe what would work after the §5 short-term bridge ships and
the §4 wake-signal transport gap closes. The bridge primarily upgrades Ask-mediated
events from C (poll) to B (pull-on-tool-call).

---

## 4. Wake-signal transport gap

This section names the gap concretely so an implementer can target it.

### 4.1 What `LoggingWakeSignalSink` solves

- Captures every `quality.review.responded` transition with the seven canonical fields
  (`askId`, `parentSessionId`, `parentTaskId`, `reviewBody`, `reviewState`, `reviewAuthor`,
  `prNumber`) — see `src/domain/ask/wake-on-respond.ts:28-43`.
- Emits an `ask.wake <JSON>` line on the program logger so it appears regardless of
  log mode.
- Provides a structural extension point: the `WakeSignalSink` interface
  (`wake-on-respond.ts:53-60`) is the DI seam for additional sinks.

### 4.2 What `LoggingWakeSignalSink` does NOT solve

- **Delivery target is operator stdout, not agent context.** Operators tail and grep the
  stream; the in-conversation agent that filed the originating Ask has no path to the
  line. The signal exists in the operator's terminal, not in the model's context.
- **No queryable store.** The line is the only artifact. To learn about a wake after the
  fact, an agent must replay logs, which is brittle.
- **No durable replay.** If the line scrolls past or the operator restarts the terminal,
  the signal is gone.

### 4.3 Closure of the pr_watch gap (historical)

- The _production wiring_ is complete (real `GithubPrClient`, scheduled `pr_watch_run`). On a match, `operatorNotify.bell() + operatorNotify.notify(...)` fires reliably to the operator's laptop.
- **Operator-notify alone would leave an agent-context delivery gap identical in shape to §4.2 above**: the delivery target would be the operator's laptop (terminal bell + native OS notification), not the agent's conversation, and the agent that registered the watch would have no path to the firing.
- **WakeSignalSink integration closes this gap.** `pr_watch_create` captures `parentSessionId` at registration; the watcher emits a `pr.watch`-kind wake-signal row to `wake_pending` alongside the existing `OperatorNotify` call; `enrichWakeResponse` drains it on the registering agent's next allowlisted MCP tool call. This is the same Class B (pull-on-tool-call) pattern §5's bridge established for Ask-mediated wakes — `pr_watch` matches now ride the same delivery infrastructure.

### 4.4 Which class closes the gap

- **Push (Class A)** would close it cleanly — but mesh push is not built yet and `notifications/message`
  has no in-context render path today.
- **Pull-on-tool-call (Class B)** closes it on the agent side without harness changes:
  the agent learns about the wake at its next tool call, bounded latency, no model
  invocations between events. `enrichToolResponse` is the existing seam.
- **Agent-driven poll (Class C)** closes it but at a per-poll cost; works today but is the
  wrong steady-state answer for an active agent.

The structural recommendation: **extend the enrichment middleware to inject pending wakes**. See §5.

---

## 5. Short-term bridge spec

The smallest feasible primitive that closes the in-conversation wake-signal gap before mesh push exists.

> **Status:** v0 is shipped. Schema, sinks, middleware, and
> composition wiring are live; see §5.6 for as-built notes and where the
> implementation diverges from this spec. v0 deliberately covers only the
> unambiguous addressing case (caller args carry `session`/`sessionId`/`task`/`taskId`)
> and emits a `wake.enrichment.no_session_id` telemetry counter for the cases it
> can't deliver — that counter is the design input for the `InterfaceBinding` model.
>
> **Retirement:** when the `InterfaceBinding` model (not written yet) is integrated with
> `WakeSignalSink`, OR when mesh push supersedes the persistent table.

### 5.1 Mechanism

A second `WakeSignalSink` implementation (`PersistentWakeSignalSink`, working name)
persists wake events to a `wake_pending` table keyed by `parentSessionId`. The enrichment
middleware (`enrichToolResponse`) is extended to drain wakes for the calling session at
every allowlisted tool call and inject them as a content block into the response.

### 5.2 Data flow

```
quality.review reconciler (src/domain/ask/reconciler.ts)
  → respondAsk() succeeds (suspended → responded)
  → dispatchWake(sink, args)
    → sink.emit(payload)            ← BOTH SINKS FIRE
      ├─ LoggingWakeSignalSink          (existing — operator stdout)
      └─ PersistentWakeSignalSink       (NEW — wake_pending table)

Later, when ANY agent calls an allowlisted MCP tool:
  CallToolRequestSchema handler (src/mcp/server.ts:652)
    → tool.handler(args) returns
    → enrichToolResponse(name, args, memoryService, wakeService)   ← EXTENDED
      ├─ memory enrichment block (existing)
      └─ wake events block        (NEW — drains wake_pending for caller session)
    → returned to agent in tool response

Agent sees the wake in the next tool result it would have received anyway.
```

### 5.3 Smallest-feasible primitive

**Schema (one new table, drizzle migration):**

```sql
CREATE TABLE wake_pending (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL,
  parent_task_id TEXT,
  ask_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,            -- full WakeSignalPayload
  emitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  drained_at TIMESTAMPTZ,                 -- nullable; set when delivered to agent
  drained_for_tool TEXT                   -- which tool call drained it
);
CREATE INDEX wake_pending_undelivered
  ON wake_pending (parent_session_id) WHERE drained_at IS NULL;
```

> **The sketch above is the v0 proposal, not the shipped shape.** As built, `id` is
> `uuid`, `parent_session_id` is nullable (a conversation-grain
> `agent_id` key sits alongside it, with a CHECK requiring one of the two), and there are
> three indexes. **Rows are not kept forever:** a cockpit sweep deletes
> delivered rows past a retention window and undelivered rows whose addressee no longer
> exists — never an undelivered row that could still be delivered. The authoritative
> shape is `packages/domain/src/storage/schemas/wake-pending-schema.ts`; the retention
> policy and its derivation are in `packages/domain/src/ask/wake-pending-retention.ts`.

**Domain seam:**

- `src/domain/ask/wake-on-respond.ts` — add `PersistentWakeSignalSink` implementing
  `WakeSignalSink`, writing one row per emit.
- `src/mcp/middleware/wake-enrichment.ts` (new) — sibling to `memory-enrichment.ts`,
  exports `enrichWakeResponse(toolName, args, wakeService)`. Reads `parentSessionId` from
  call context (or args), drains undelivered rows in a transaction, returns one
  `{type:"text"}` block.
- `src/mcp/server.ts` — chain both enrichments at the existing seam (line 705 area).
- Composition root — register both sinks in the reconciler dependency graph.

**Allowlist:**

The wake-enrichment middleware uses the _same_ allowlist as memory-enrichment, OR a
broader one if wakes need delivery on a wider set of tool calls. Decision deferred to the
implementation task; default is "match memory-enrichment's allowlist" to keep blast
radius narrow.

### 5.4 Failure modes

- **Caller session unknown** — middleware skips silently. Wakes remain in `wake_pending`
  with `drained_at = NULL`; next call from the right session drains them.
- **DB unavailable** — middleware logs and skips (per the existing `enrichToolResponse`
  pattern of "enrichment must never break the tool call"). Wakes remain in `wake_pending`
  if the write succeeded; the read failure is transient.
- **Duplicate delivery** — the `drained_at` column prevents re-delivery on subsequent
  calls. If the agent loses context after seeing the wake, that's a different layer's
  problem (the wake was delivered).

### 5.5 What this does NOT include (out of scope for the bridge)

- Mesh push (separate work; this is the bridge that precedes it).
- The cockpit shell (separate work; this is in-context delivery, not UI).
- Push to non-MCP transports (e.g., AG-UI clients) — the bridge is MCP-only.

### 5.6 As-built notes (v0)

The shipped implementation diverges from §5.3's spec in three
non-substantive ways:

- **No `parent_task_id` column** in `wake_pending`. Omitted
  because the full `WakeSignalPayload` (which includes `parentTaskId`) is stored as
  jsonb in `payload_json`; a separate column would duplicate it without enabling any
  query the producer/consumer needs in v0. Consumers that need to filter by task
  read the JSON.
- **Composition via `CompositeWakeSignalSink`** rather than amending `reconcile()`'s
  signature to take `wakeSinks: WakeSignalSink[]`. The composite class wraps both
  sinks and presents the existing single-sink contract. Smallest blast radius;
  reconciler signature unchanged.
- **Telemetry seam** — every `enrichWakeResponse` call emits one of three structured
  log events: `wake.enrichment.delivered` (with count), `wake.enrichment.no_session_id`
  (with tool name), or no event (silent no-op when session resolves but no pending
  wakes). `no_session_id` is the v0-inadequacy signal feeding the `InterfaceBinding` model.

Local and remote Cockpit answers and the `asks.respond` command use the same
best-effort notification path. An Ask with a recorded filing conversation can deliver
an `ask.answered` wake through a later eligible MCP tool response. The requester
payload includes the Ask ID, responder and a bounded preview of the answer. The
diagnostic wake log records the kind and Ask ID and omits the answer and responder.
The separate activity event records the Ask ID, responder and channel.

A wake does not launch a conversation, claim a receipt or grant permission. An eligible
requester must still collect a blocking decision with its original receipt. If delivery
fails, the saved answer remains authoritative.

The session-resolver in v0 maps `args.session`/`args.sessionId` directly and
`args.task`/`args.taskId` via the existing `sessionProvider.getSessionByTaskId`
primitive. Tools without any of these args are out of v0's eligibility profile by
design — that's the case the `InterfaceBinding` model needs to handle.

---

## 6. Worked example: babysit a PR through reviewer-bot iteration

**Scenario:** I just pushed a PR. I want to know when `minsky-reviewer[bot]` posts a
review so I can address findings.

### 6.1 Today's pattern (no infrastructure changes)

Use `mcp__minsky__session_pr_wait-for-review`. This is the canonical answer cited by
`/implement-task §9`.

```
mcp__minsky__session_pr_wait-for-review({
  task: "mt#NNNN",
  reviewer: "minsky-reviewer[bot]",
  timeoutSeconds: 1200
})
```

The tool blocks server-side until a matching review appears or the timeout elapses.
Returns the review payload; the agent unblocks with full context. **This is Class C
(agent-driven poll) but server-side, so the agent doesn't burn context per poll.**

If the bot has already posted on this HEAD before the call, the default `since` is the
PR's `created_at` timestamp so the existing review matches on the first poll —
no separate `session_pr_get` / `pull_request_read get_reviews` pre-fetch needed. Backends
that don't implement `ReviewOperations.getPullRequestCreatedAt` fall back to call-start
(the default), in which case a manual pre-fetch is still required. Pass an
explicit `since` to narrow the window past a known-stale review.

### 6.2 Bridged pattern (post-§5 implementation)

The same scenario, but for an Ask-mediated review (`quality.review` Ask filed by the
implementer, responded by the reviewer-bot via `asks_respond`). Today this requires
`/loop` + `asks_list` poll. After the §5 bridge:

1. Implementer files `quality.review` Ask (suspends conversation context).
2. Reviewer-bot calls `mcp__minsky__asks_respond` when the review is ready.
3. Reconciler transitions Ask `suspended → responded`, calls `dispatchWake`.
4. **Both** sinks fire: `LoggingWakeSignalSink` (operator stdout) AND `PersistentWakeSignalSink`
   (writes row to `wake_pending` keyed by `parentSessionId`).
5. Implementer agent makes its next MCP tool call (any allowlisted tool — `tasks_get`,
   `git_log`, anything).
6. `enrichToolResponse` chain runs:
   - memory-enrichment block appended (existing)
   - **wake-enrichment block appended (new)** — drains undelivered wakes for the calling
     session, returns `[wake-event-1, wake-event-2, ...]` as JSON in a `{type:"text"}` block.
7. Implementer agent sees the wake in the tool response. Latency = next tool call.

**Class transition:** C (poll) → B (pull-on-tool-call). Cost transition: per-poll model
invocation → zero (signal piggybacks on tool calls already happening).

### 6.3 What about `pr_watch` for in-conversation delivery?

**Yes, `pr_watch_create` is a viable in-conversation mechanism.** Use it when you want fire-and-forget notification that arrives on your next MCP tool call rather than a blocking `session_pr_wait-for-review` wait. The watch persists across short context boundaries; the wake-events block is drained when you next call any allowlisted tool with the registering session's arg.

```
mcp__minsky__pr_watch_create({
  owner: "edobry",
  repo: "minsky",
  number: 999,
  event: "review-posted",
  // session arg captured automatically from MCP call context
})
// ... do other work ...
// On any allowlisted tool call (e.g., tasks.status.get, session.pr.get):
//   { content: [tool-result, wake-events-block] }
// The wake-events block surfaces the matched watch firing.
```

For PR-review-class waits where the agent intends to immediately act on the review, both `session_pr_wait-for-review` (blocking, sub-minute latency) and `pr_watch_create` + arbitrary follow-up tool call are valid. Use the wait tool when the agent will block; use the watch when the agent intends to do other work between PR-creation and review-arrival.

Operator-side delivery (terminal bell + native OS notification via `OperatorNotify` — see §2.3) continues to fire alongside the agent-context delivery; both paths are wired.

---

## 7. Cross-references and follow-ups

### 7.1 Tracked tasks

- **Mesh signal push** (not built yet) — long-term Class A subscriber. Should expose a
  shape compatible with `WakeSignalPayload` so the §5 bridge can be retired cleanly when
  it lands.
- **Cockpit shell** (planned) — long-term UI consumer. Shape should match
  `WakeSignalPayload` rendering.
- **`LoggingWakeSignalSink`** (built) — producer-side seam this catalog builds on.
- **MCP middleware enrichment** (built) — pull-on-tool-call seam the §5 bridge extends.
- **Event-resumption skill step** (not built yet) — **downstream consumer of
  this catalog.** The skill should recommend mechanisms by class first, then by concrete tool,
  citing this doc.
- **pr-watch scheduler + production GithubPrClient** (built) — closes the pr-watch wiring gap;
  the residual operator-notify-only gap named in §4.3 is closed by the WakeSignalSink
  integration below.
- **`pr_watch` WakeSignalSink integration** (built) — captures `parentSessionId`
  at registration, routes firings via `WakeSignalSink` to the registering agent's
  conversation context. Closes the §4.3 residual gap; promotes `pr_watch_create` from
  Class C (operator-only) to Class B (agent-context-deliverable).
- **`feedback_event_resumption_toolkit_survey`** memory — the
  three-gaps record for the event-resumption toolkit: all three named gaps (stub GitHub client,
  missing scheduler, desktop-only delivery) are closed. Read this
  memory when making toolkit-survey decisions about `pr_watch_create`; it is the
  canonical operational reference and parallels this doc's §2.12 + §4.3.
- **MCP signaling spike** (done) — `notifications/message` UI render path is
  unobserved from agent-side; the recommendation locks in `exit-plus-message` for staleness
  only. Cited in §2.1 as the reason Class A is mostly aspirational.

### 7.2 Implementation follow-up

The §5 short-term bridge was non-trivial — DB schema migration + new domain sink + new
middleware + composition wiring + tests. It was tracked as its own task: _"Implement persistent
wake-signal sink + pull-on-tool-call enrichment middleware"_, and is shipped as v0 (§5.6).

### 7.3 Long-term: shape for mesh push and the cockpit

The `WakeSignalPayload` shape (`src/domain/ask/wake-on-respond.ts:28-43`) is the canonical
event shape. Mesh push and the cockpit should both consume this shape so
the §5 bridge retires cleanly when mesh push lands — replace `PersistentWakeSignalSink` with
a `MeshPushWakeSignalSink` that publishes to LISTEN/NOTIFY, drop the `wake_pending` table
when subscribers can confirm delivery via the mesh layer.

---

## 8. Picking a mechanism — decision flow

```
Is this an external event the agent needs to know about?
├── No → just call the tool you already need.
└── Yes:
    │
    ├── Is it an operator's answer to your Ask, and are you a Claude chat?
    │   ├── Yes → run `waitCommand` in the background, then go on or end the turn (§2.13a).
    │   └── No → continue.
    │
    ├── Is the harness a Class A push transport (mesh push or a future Claude Code render path)?
    │   ├── Yes → use it. Class A is the goal state.
    │   └── No → continue.
    │
    ├── Is there a queryable in-context query tool you can call once and unblock?
    │   ├── Yes (e.g., `session_pr_wait-for-review`) → use it.
    │   └── No → continue.
    │
    ├── Has the §5 bridge shipped, AND is the event Ask-mediated?
    │   ├── Yes → no agent action needed. Pending wakes deliver on the next tool call.
    │   └── No → continue.
    │
    └── Fall back to Class C: agent-driven poll.
        ├── If you're going to be active anyway → just call the query tool inline.
        ├── If you're idle but the wait is ≤270s → ScheduleWakeup (cache-warm).
        ├── If you're idle but the wait is 5min–1h → ScheduleWakeup at 1200s.
        └── If the wait is multi-hour or cross-session → CronCreate / /schedule.
```

This decision flow is a starting point — concrete cases (matrix in §3) override it. When
in doubt, choose the _class_ first, then the cheapest _mechanism_ in that class.
