# Calibration-Review Cadence Detector

> Extracted from `.minsky/rules/hook-files.mdc` — full narration, cross-references, and worked
> examples for this hook/guard. The compiled rule corpus carries only a terse index entry; this
> file is the durable detail.

**Dispatcher status:** runs on the ADR-028 guard-dispatcher framework, in-process via
`dispatch-userpromptsubmit.ts`'s `GUARD_REGISTRY` entry `calibration-review-cadence-detector`
(the LAST entry, preserving this hook's position after the other dispatcher slot in the
`settings.json` order). Its note informs: it says who reviews, and that a chat busy with other
work need not act. So it is placed with the informing notes (`contextPriority: 10`), behind every
note that asks for an action. See `guard-dispatcher-framework.md`.

That place has a cost. When the merged block is over its size limit, this note is dropped before
the notes that ask for an action and before the other notes at 10. The hook records a log as
named before the dispatcher composes the block, so a dropped note is not repeated until the
cooldown ends. It is placed at 10 rather than with no priority so that it is not the first note
dropped.

A `UserPromptSubmit` hook that warns when a hook-calibration JSONL log has
crossed its review threshold, or has sat unreviewed for too long, so a
calibration review cannot silently lapse. Without it, calibration reviews lapse unnoticed:
detectors sit permanently gated at `INJECTION_ENABLED=false` past their own documented "review
after ~10 fires" thresholds, and logs grow with zero reviews. The `/calibration-review` skill and
the `mcp__minsky__observability_calibration-review` command do the mechanical sweep; this hook
keeps the due logs visible in chats so that the review is not forgotten.

**Hook file:** `.claude/hooks/calibration-review-cadence-detector.ts`

**Two independent review-due conditions** (reuses
`src/domain/calibration/calibration-sweep.ts`'s pure `runSweep` /
`CALIBRATION_LOG_REGISTRY` directly — no logic duplication):

1. **`past-threshold`** — the existing count+diversity-aware bar from
   `calibration-sweep.ts`: fires-since-last-review >= `FIRES_THRESHOLD` (10)
   AND distinct-phrases >= `DIVERSITY_THRESHOLD` (3).
2. **`time-stale`** — the log HAS been reviewed before (a watermark exists),
   has >= 1 new fire since that review, AND the review is >= `STALE_DAYS_MS`
   (10 days) old. This covers a log that gathers new fires slowly and never crosses the
   10-fire count bar, which the mechanical sweep alone would never flag.
   `STALE_DAYS_MS` is grounded in `decision-defaults.mdc §Thresholds`'s
   "10 days for lynchpin tracking" anchor (a calibration log with unreviewed
   new fires is a tracking concern, not active in-flight work).

**Registry coverage:** `CALIBRATION_LOG_REGISTRY` (15 entries, counted in
`calibration-sweep.ts`) includes `code-mechanism-assertion`, `pre-narration`, `policy-coverage`, and `silent-stretch`
(`.minsky/silent-stretch-calibration.jsonl`, the heartbeat-cadence detector's calibration log).
`policy-coverage`'s record shape is NOT a matched-phrase detector log like most of the others (it
is a per-tool-call coverage-decision audit trail); its diversity signal is measured over distinct
`reason` values instead of distinct phrases. `silent-stretch` is likewise not a matched-phrase log
(no `matches`/`claims` field); its diversity signal is measured over distinct `session_id`
(conversation) values — "how many different conversations hit the cadence threshold" rather than
"how many different phrasings." A log with the same per-tool-call-volume shape as
`policy-coverage` (for example a wall-of-text detector's) follows the same registry-entry +
kind-variant + parsing-branch pattern.

**Re-warning suppression:** a small persisted state file in the project's state directory
(`calibration-review-cadence-last-warned.json`, keyed by log path →
`{lastWarnedAt, lastWarnedFireCount, pendingAskWarnedSessionId?, pendingAskWarnedSessionIds?,
pendingAskId?}`).
A log is named at most once per `COOLDOWN_MS` (3 days) while still unaddressed. Growth in its
fire count does not shorten that: a busy log grows between any two prompts, so a growth trigger
adds the note to nearly every prompt. A log that has never been named is named on the next
prompt once it is review-due. A review ends that period: a log whose watermark `lastReviewedAt`
is later than its `lastWarnedAt` counts as never named, so it is named again as soon as it is
review-due again. The state is shared by all chats of one project, so one chat sees
the note and the others do not.

**Which logs a prompt reads:** the calibration logs together are over 100 MB and every message waits
for this hook, so `sweepPromptLogs` does not read a log that is still in its cooldown: this prompt
could not name it. It always reads a log that was never named, was reviewed since it was last named,
or has an `openAskId`, because the pending line has its own rule per chat. After reading, it checks
the cooldowns again with the state file as it then is. If a skipped log could be named by now, since
its cooldown ended or another chat changed the file, it sweeps all logs, in the usual order. The
`observability.calibration-review` command always reads all of them.

**More due logs than fit:** the note is bounded in size. Only a log the note names is recorded.
One that only counts toward "…and K more" stays unrecorded, so a following prompt names it; each
note names at least one. Never-named logs are listed first, then the ones named longest ago. A
backlog therefore produces a few notes in a row, then none.

**Ask-aware suppression:** a due log whose watermark carries an
`openAskId` (written by the `/calibration-review` skill's Step 5 after filing
a disposition Ask) is NOT routed through the normal fire-count/cooldown
warning at all. Instead it shows a single low-noise "disposition pending on
ask `<id>`" line, at most once per `session_id` and ask (tracked via
`pendingAskWarnedSessionIds` and `pendingAskId`) — re-running the skill while the prior
flip/tune/keep decision is still awaiting the operator would otherwise just
reproduce the same pending question. The `openAskId` reference is cleared by
the skill (via `clearAskId`) once it confirms via `asks_list` that the ask
has reached a terminal state, at which point the normal cooldown applies. The pending line does
not count as naming the log: it neither starts nor extends a cooldown. The
`observability.calibration-review` command also refuses to silently `--ack`
(and thereby mark "reviewed") a past-threshold log whose watermark already
carries an `openAskId` when the call doesn't also supply `askId` — belt-and-
suspenders against the skill's own Step 1a skip being missed. The related symbols are the
`openAskId` watermark field and
`selectPendingAskLogs` / `formatPendingAskLines`.

**On fire:** injects `additionalContext` naming the due logs (fire counts,
distinct-phrase count, and which condition fired) and saying that whoever maintains the
detectors reviews them with `/calibration-review`, and that a chat busy with other work need not
act — except for openAskId-bearing logs, which get the pending-ask line
instead (see above).

**Fail-open posture:** any error reading the watermark store, the calibration
logs, or the last-warned state exits 0 with a stderr warning. The hook never
blocks the user prompt; a read/parse failure on any of its state files is
treated as "no signal yet," never a crash.

**Override mechanism:** Set `MINSKY_SKIP_CALIBRATION_CADENCE=1` (or `true` /
`yes`) to suppress the warning. The override emits an audit line to stdout
(non-JSON per sibling-hook convention) naming the env-var value and ISO
timestamp.

**Env-var registration:** `MINSKY_SKIP_CALIBRATION_CADENCE` is registered in
`HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override
env-var name's source of truth lives in the hook file as the exported
constant `OVERRIDE_ENV_VAR`.

**Not documented yet:** `code-mechanism-assertion-detector.ts`,
`pre-narration-detector.ts`, and `policy-coverage-detector.ts` are registered in the calibration
registry but have no dedicated section in the rule file, unlike their calibration-first siblings
(Causal-Premise Detector, Ask-Routing Deferral Detector). A mechanism without corpus visibility
is the "zombie detector" pattern that prompts no review.

**Cross-references:**

- `.claude/hooks/skill-staleness-detector.ts` — architectural template
  (re-warning suppression, per-turn injection)
- `.claude/hooks/inject-prod-state.ts` — sibling cache-staleness framing
- `src/domain/calibration/calibration-sweep.ts` — the pure sweep logic this
  hook reuses, including `LogWatermark.openAskId`, `advanceWatermarks`'s
  `askId` param, and `clearResolvedAskIds`
- `.claude/skills/calibration-review/SKILL.md` — the skill this hook points
  the agent at when a log is review-due; Step 1a / Step 4 / Step 5 record and
  reconcile `openAskId`
- The calibration-review sweep command/skill this hook keeps honest

## Ask-state verification

The pending line must not assert "awaiting operator response" for a log carrying an
`openAskId` without consulting the ask. When the operator has already answered and
closed it, such a line is simply false — and stays false for as long as the id sits in the
watermark. The cost is not cosmetic: the agent relays it to the principal as an open
item awaiting them, and the principal then tries to open and action an ask that is already
closed.

`resolveAskStates` looks each referenced ask up and `formatPendingAskLines` renders one of
four branches:

| Lookup                                                     | Rendered as                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| open (`routed` / `suspended`)                              | `disposition pending on ask <link> — awaiting operator response.`                                       |
| settled (`closed` / `responded` / `cancelled` / `expired`) | `prior ask <link> is <state> — this log still needs a disposition; the ask is spent.`                   |
| not found                                                  | `referenced ask <link> could not be found — disposition state unknown.`                                 |
| store unreachable                                          | `could not read the state of ask <link> — ask store unreachable (<reason>); disposition state unknown.` |

> The `store unreachable` row is refined: the lookup reads a cached snapshot, and that single row
> is split into four unavailable branches — see
> [Where the ask state comes from](#where-the-ask-state-comes-from) below, which
> supersedes it.

The header's "no action needed" is emitted only when EVERY referenced ask is genuinely open;
otherwise it reads "Calibration disposition status". Ask ids render as
`[<shortId>](minsky://ask/<uuid>)` so the line is openable (`cockpit-deeplinks.mdc`).

**Why not-found and unreachable are separate branches.** The lookup crosses the hook-bootstrap
boundary, where a swallowed failure is indistinguishable from a legitimately empty result.
Collapsing "store unreachable" into "unknown ask" would reproduce exactly that shape. The
unreachable branch therefore names the reason inline and writes a stderr line.

**Cost.** `resolveAskStates` is called only when at least one pending log will actually be
rendered, so an ordinary turn — nothing past threshold — opens no database connection.

**What this does NOT fix.** The stale `openAskId` still sits in the watermark after an ask
closes; the detector stops misreporting it, but clearing it remains the
disposition flow's job (`clearResolvedAskIds`). A write-side refresh would be the complementary
fix and is not implemented yet.

## Where the ask state comes from

The hook does not open a Postgres connection. The ask lookup is served from a cached snapshot.
The rendering contract holds for the two states that matter — an open ask reads "awaiting
operator response", a settled one reads "the ask is spent" — and the line says something
specific when the snapshot is unavailable.

### Why the live read had to go

The dispatcher routes "unbounded-latency network I/O inside a synchronous dispatcher budget" to
the cache-plus-sweep pattern rather than into a guard (ADR-028 D7(5)). A live lookup is exactly
that. Two measurements make it concrete:

- A cold Postgres connect from a hook-shaped process takes **2.5-5.5s**, against this
  guard's declared `timeoutMs: 10000` — so one lookup could consume most of the guard's budget.
- The dispatcher writes every guard's `additionalContext` in ONE end-of-loop write, so
  a guard that stalls does not just lose its own line; it can cost the whole turn's injections.

The motivation is latency and legibility, not correctness: a capped connect would resolve the
provider to null deterministically so every line would read "ask store unreachable", while an
uncapped connect is correct but _expensive_.

**Frequency, stated precisely.** The read is never per-turn. `resolveAskStates` is reached only
when `selectPendingAskLogs` returns something, which requires a past-threshold log carrying an
`openAskId` AND no prior turn in the same session having shown its line. In practice that is at
most once per conversation, and only while a calibration disposition ask is outstanding.

### The producer/consumer split

| Half         | Where                                                                                                                   | Does                                                                                                                                                                        |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Producer** | `src/cockpit/ask-state-cache.ts`, driven by `startAskStateRefreshSweeper` (`src/cockpit/sweepers.ts`, 5-minute cadence) | Reads the `openAskId` set out of `.minsky/calibration-review-watermarks.json`, resolves each ask's state over raw SQL, writes `<state-dir>/ask-state-cache.json` atomically |
| **Consumer** | `readAskStateCache` + `resolveAskStates` in this hook                                                                   | Reads that one local file. No domain bootstrap, no provider, no connection                                                                                                  |

Same shape as `inject-prod-state.ts` / `prod-state-cache.ts` and the short-id map. As with
those, the cache filename and the state-dir resolution are **duplicated** in
both halves rather than imported: the hook is a separate module graph. Keep them in sync.

**Why the ask ids come from the watermark file.** Caching "all open asks" cannot work — the
detector's whole job is to notice an ask that has become _settled_, so a settled ask must be
present in the snapshot **with its state**, not absent from it. Caching all asks (~7.8k at
last count) to guarantee that would trade a bounded ~14-entry file for a ~600KB one. The
watermark store names exactly the ids the consumer will ask about, so the producer reads that.

**`open` is precomputed by the producer.** `OPEN_ASK_STATES` lives in the producer and the
snapshot carries a boolean, so the consumer needs no policy knowledge and the two cannot drift.

### The four unavailable branches

Each unavailable condition is distinct, because each names a different thing to fix:

| Lookup            | Means                                                      | Rendered as                                                                                            |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `stale`           | Snapshot older than 30m — the cockpit sweep may be stopped | `the ask-state snapshot is <age> old (last refreshed <ts>); ... no disposition state is asserted.`     |
| `absent`          | No snapshot file at all — the refresh has never run here   | `no ask-state snapshot exists yet (the cockpit refresh has not run here); disposition state unknown.`  |
| `not-in-snapshot` | Fresh snapshot that does not cover this id                 | `not covered by the current ask-state snapshot (<age> old); the refresh did not ask about this id ...` |
| `unavailable`     | Snapshot present and unparseable — a real producer fault   | `the ask-state snapshot could not be read (<reason>); disposition state unknown.`                      |

`stale` and `absent` are snapshot-wide; `not-in-snapshot` is per id, so one uncovered ask never
degrades the rendering of its covered siblings. The staleness threshold (`ASK_STATE_STALENESS_MS`,
30m) is six ticks of the producer's 5-minute cadence, so only a stopped or failing producer trips
it. An unparseable `checkedAt` counts as infinitely old — erring toward `stale` is the only
direction that cannot assert an answered ask is still open.

### Fail-open, in both halves

The producer leaves the last-good snapshot in place on a failed read rather than blanking it, so
a transient outage degrades to `stale` rather than to `absent`. An id it looked up and did not
find is written as `{ found: false }` rather than omitted — omission is reserved for "never
asked", which the consumer renders as `not-in-snapshot`. Every tick reports a domain outcome via
`SweepTickResult`, so a persistently failing producer is visible at `GET /api/sweeps` instead of
looking like a healthy sweep with nothing to do.

### How this is verified

- **Unit** — the four rendering branches, the fresh/stale boundary, per-id `not-in-snapshot`,
  and the producer's snapshot shape.
- **Structural regression** — the per-turn functions are **synchronous**, so they can await none
  of the (necessarily async) persistence calls. The complementary source scan, asserting the
  module names no persistence symbol, lives in
  `scripts/verify-calibration-cadence-ask-lookup.ts` because `custom/no-real-fs-in-tests`
  forbids a test from reading source off disk. Both are construction checks: a timing assertion
  cannot distinguish a cache hit from a fast database.
- **Live** — that same script runs the real producer against the real ask store and reads the
  snapshot back through the consumer. A real closed ask resolves `settled` / `closed`, a
  nonexistent uuid resolves `not-found`, and the **consumer read takes 0.342 ms** — against the
  2.5-5.5s cold connect a live read would pay.
