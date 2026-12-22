# turn-end-stale-state-assertion-scan

**Event:** `Stop` · **Posture:** calibration-first, record-only · **Override:**
`MINSKY_SKIP_STALE_STATE_ASSERTION_SCAN` · **Family:** `assertion-without-verification`

## What it catches

A turn's closing message says an ask or task is **waiting on the principal**, and the substrate
says that entity is already terminal. The principal goes to act on it and finds nothing to act on.

The scan has four classes on two rungs. **Rung 1** (phrase match) covers two: the entity's state
is terminal, or the ask's own text declares it resolved (see the second-class section below).
**Rung 2** (ADR-024 embedding nomination) is reached only when Rung 1 finds nothing and an entity
ref is present, and covers two more:

- `recommend-start` — a recommendation to pick up work, checked against peer activity on the task
  event ledger rather than terminality;
- `past-tense-claim` — a claim that an action already happened, checked against the turn's own tool
  calls.

Records carry `rung`, so the two rungs stay separable. `MINSKY_SKIP_STALE_STATE_ASSERTION_SCAN`
disables both. The "How it decides" section below describes Rung 1.

## Why a guard, when a cue already said this

`/check-premise` cue (i) — "An open item still needing the principal's action" — names this exact
shape and prescribes the exact falsifier: _re-read the item's LIVE state THIS turn_. The assertion
still recurs. Three failure modes:

- **A stale read.** An ask is asserted pending from a 26-minute-old read; the agent's own merge
  had triggered the sweep that closed it.
- **A read across a conversation boundary.** An ask is asserted pending from a **three-day-old**
  read; the principal answered it in the gap.
- **A mechanism asserted to work.** Not a stale read at all — a MECHANISM asserted to work because
  the call arming it returned success (cue (h)'s surface).

The last two fail for one structural reason, and it is not "the cue needs widening": both triggers
land while composing the CLOSING MESSAGE, where there is no tool call to gate on, and
`/check-premise` is invoke-on-demand. The general case was measured — **the skill has been
invoked zero times across 558 conversations and 1488 transcript files.** The cue tier here is
inert, not weak.

Stop is the only interception point that runs at composition time. That is the whole argument for
this guard.

## How it decides

Two halves, deliberately ordered.

**1. The prose gate (no IO).** Over the last `TAIL_WINDOW_CHARS` of the message, with quoted and
fenced spans elided:

- a **pending-on-principal assertion** — "still with you", "waiting on you", "needs your decision",
  "awaiting your answer", "your call", "in your inbox", "for you to decide";
- an **entity ref** the substrate can resolve — bare `ask#N` / `mt#N`, or a `minsky://ask|task/...`
  link target;
- the two within `PROXIMITY_CHARS` of each other.

Proximity is what separates a claim from a coincidence. Without it, any message mentioning a task
anywhere and signing off anywhere would fire.

**2. The substrate read (only on a gate hit).** One query resolving each claimed ref's live state,
bounded by `LOOKUP_TIMEOUT_MS` and fail-open: every failure becomes a recorded suppression reason,
never a fire. Terminal means `closed` / `responded` / `cancelled` / `expired` for an ask,
`DONE` / `CLOSED` for a task. **`routed` and `suspended` are deliberately open** — a suspended ask
genuinely IS awaiting the principal, and that true negative is the one this guard must not spoil.

### Cost

A cold hook DB connect measures 3.3–5.5s (a staged breakdown), which is why the gate runs
first and unconditionally. On the overwhelmingly common turn this guard costs a few regex scans and
never touches the database. The registration carries `timeoutMs: 8000` against the guard's own
4s lookup bound so a slow read cannot consume the whole budget.

### An unresolved ref is dropped, never treated as terminal

A ref the substrate does not know is most often a uuid-form link or an id from another backend.
Treating it as terminal would manufacture a contradiction out of a lookup miss — the failure
direction that would make this guard worse than nothing. `classifyResolved` drops it, and the
suppression is recorded.

## Scope

**In:** asks and tasks, resolved from Postgres.

**Out:** PRs. A PR's state lives on GitHub, so resolving one would put a network round-trip inside a
Stop hook. Deferred deliberately rather than smuggled in.

**Out:** enforcement. This emits no `additionalContext` — the record is its whole output, per
ADR-024's Rung-1 posture. The evaluation stream records suppressed gate-hits beside fired ones
(`fired: false` plus a reason) so both the false-positive rate and the miss rate are measurable
before any enforcement posture is chosen.

## The scope question left open

The mechanism-assertion failure mode above is the same family and would NOT be caught here: it is
an assertion about a MECHANISM's effect, not about an entity's state. The durable shape is _an
assertion in the closing message that the substrate contradicts_, of which the pending-entity case
is one instance. Widening to that is a scope decision and should be driven by this guard's own
replay evidence, not assumed.

## Testing

`turn-end-stale-state-assertion-scan.test.ts` splits along the same seam as the implementation: the
IO-free gate (`findPendingClaims`) carries every precision property, and the pure
`classifyResolved` carries the terminal-vs-open decision, driven by two state maps rather than a
patched database. Negative controls — removing the proximity bound,
treating an unresolved ref as terminal, and counting `suspended` as terminal — each break exactly one
test.

## Cross-references

The family record for `assertion-without-verification` · the `/check-premise` cue ·
the measurement that the skill is never invoked · the `/plan-task` skill-text sibling ·
`turn-end-unescalated-incident-scan.md` (the hybrid phrase-trigger/state-check template) ·
`duplicate-signature-scan.md` (the bounded fail-open substrate-read template)

## The second class: the ask's own text declares it resolved

The scan's first class tests exactly one thing — the entity's **state column**:

```ts
isTerminal = TERMINAL_ASK_STATES.includes(resolved.state.toLowerCase());
```

`TERMINAL_ASK_STATES` deliberately excludes `suspended`, because a suspended ask genuinely IS
awaiting the principal. That is the correct true-negative, and it is also a blind spot: **an ask
can be finished without its state column saying so.**

### Why this is a permanent population rather than a transient lag

`stale-suspended-close.ts` `classify()` never auto-closes a non-commit-auth
`authorization.approve` ask — **by any signal**: not parent-terminal, not supersession, not TTL.
That carve-out is deliberate and correct (such a subject can legitimately
outlive its parent task), and `isCommitAuthAsk` requires a `metadata.commitMessage` that an
incident ask does not carry.

So for this kind of ask the state column **cannot** catch up on its own. "Body says RESOLVED,
state says suspended" is not a race that settles; it accumulates. Two individually-correct
mechanisms leave a gap between them, and this class closes it.

### Originating incident

The failure mode: a turn-end report tells the principal that an ask is "still yours" with "a real
unanswered question", while the ask's own title and question text declare it resolved (for example
a title starting _"RESOLVED — …"_ and a question opening **_"RESOLVED. No action needed from
you."_**). The state check does not help, because the live status (`suspended`) was re-derived and
reported accurately.

What goes unverified is the prior session's _characterization_ of that state, inherited from a
handoff.
A status call cannot falsify a judgment about what a state MEANS.

### The predicate

`declaresResolution(title, question)` takes two independent signals, either sufficient:

1. The text **opens** with `resolved` followed by a word boundary, after leading markdown
   emphasis/heading/quote marks are stripped. Anchoring at the head is what separates a
   declaration from a mention — _"blocked until mt#NNNN is resolved"_ contains the same word and
   asserts the opposite.
2. It contains a phrase from `RESOLUTION_DECLARATION_PHRASES` (currently `no action needed`)
   within `RESOLUTION_DECLARATION_WINDOW` (200) characters of the head. That phrase has no
   non-declarative reading, so it does not need the positional anchor.

Emphasis-stripping is load-bearing: the originating ask wrote `**RESOLVED. …**`, so a check
anchored on the raw first character would miss the exact case this exists for.

### Kept disjoint from the state-column class

`declaresResolved` is computed only when `isTerminal` is false, and every row carries
`contradictionKind` (`terminal-state` | `content-declares-resolved`). An already-terminal ask is
never double-reported, and the calibration stream keeps the two classes' false-positive rates
separately reviewable rather than pooling them — which matters because the new class rests on a
text heuristic while the old one rests on an enum.

### Scope

ASK-only. A task has no equivalent "body declares itself done" convention, and `ResolvedState`'s
`title`/`question` are populated only by the ask query. The columns are `.notNull()` in
`ask-schema.ts`; they are read defensively anyway, per the trust-boundary discipline
`isStateRow`'s docblock states for driver rows.

The sibling axis — extending the scan to **PR** refs — is a different problem:
its cost is a GitHub network round-trip on the closing-message path, where this class adds two
columns to the existing local Postgres query and no new round-trip.
