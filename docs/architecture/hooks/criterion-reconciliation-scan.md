# `criterion-reconciliation-scan`

**Event:** `PreToolUse` · **Posture:** record-only (calibration-first per ADR-024) · **Override:**
`MINSKY_SKIP_CRITERION_RECONCILIATION=1`

## What it records

A spec write that **explains a criterion is unmet while leaving that criterion's own normative text
untouched in the same revision**.

Both halves land in the same write, and usually in the same patch:

- an assertion that a criterion is unmet — exact substrings only (`is not satisfied`,
  `cannot be satisfied`, `unsatisfiable`, `not met`, …) — naming or adjacent to a criterion id
  (`SC<n>` / `AT<n>`);
- **and** no entry for that criterion in the write's own `## Success Criteria` /
  `## Acceptance Tests` section.

## Why it exists

An implementer who cannot satisfy a criterion writes the reconciliation somewhere that does not
GOVERN, and leaves the criterion's own line saying the opposite. `minsky-reviewer[bot]` reads the
untouched line and posts BLOCKING; each instance costs one review round. The places the
reconciliation lands:

- the spec's `## Outcome` section (non-normative);
- an appended spec section;
- an `### Acceptance Tests — amended` block;
- the PR body only — **out of scope here**, because it never reaches this seam.

The prose tier (`/implement-task` §7 item 5) states the rule, and the failure recurs after it. In
the recorded instances the same agent had applied the rule correctly in the same session roughly 90
minutes before failing it — which is what makes prose the wrong tier rather than an under-rehearsed
one.

## Why this seam

ADR-042 fixes the discriminator: _"the per-gate question is not should we mechanize it? but does
discharging it leave a structured trace"_, and each backstop _"fires where that trace first
exists."_ Discharging this obligation leaves a spec revision, so the spec write is the seam. The
reviewer already catches every instance; what it cannot do is catch them before the round is
spent, and the round is the entire recurring cost.

## Mechanism, and where it sits on ADR-024's ladder

**This guard IS on the ladder, unlike its seam siblings, and the entry says so.** The ladder's test
is: _"the matched surface is a closed vocabulary → out of family; the matched surface is prose → in
family."_

- The **confirming** half is structural and exact — does this write carry the named criterion's own
  entry? Answerable from the authored text alone, because a marker patch leaves what it omits
  byte-identical. No database read, no transcript.
- The **nominating** half is a fixed substring set, and it has to be: the discharging ACTION
  (editing the criterion) cannot be the trigger, or every patch that does not touch a criterion
  would fire.

A guard is placed on the ladder by the surface it MATCHES. This one matches prose, so three
consequences bind:

1. **Rung 1 only** — exact substrings, no similarity metric.
2. **The evaluation stream is not optional.** It records every evaluated call, fired or not, which
   is the only thing that makes the MISS rate measurable. A fire-only log has no denominator.
3. **If recall proves binding, the answer is Rung 2 (embedding) — never another regex family.**

### The known recall gap, stated up front

One recorded failure matches none of the phrase set: its author phrased the reconciliation as an
_amendment record_ ("the spec's `## Outcome` section records an amendment" — the reviewer's own
words), not as an assertion that the criterion is unmet.

That miss ships as an **asserted test**, not as a widened list. ADR-024's coverage-receipt done-gate
binds here (_"≥1 `source:"live"` true-positive within a 7-day window of ship; zero live fires in 7
days retroactively fails the gate"_), so this is a live risk rather than a formality.

## Scope

Fires on the three spec-WRITE tools: `tasks_spec_patch`, `tasks_edit`,
`tasks_spec_search_replace`.

`tasks_create` is deliberately excluded — a criterion cannot be explained as unmet in the write that
first authors it. The PR-body surface is out of scope by construction: it never reaches this seam.

## Known bounds

- **A verbatim re-emission reads as "touched".** A write that carries the criterion's line
  unchanged is treated as an amendment and stays silent. Closing this costs a prior-spec read; the
  evaluation stream will say whether the shape ever occurs.
- **The adjacency window is clamped to its enclosing section.** An assertion and the criterion it
  names are written together; a window spanning a heading measures proximity in the file rather
  than reference in the prose. The module's own tests caught this defect.
- **The variant where the criterion is amended but its acceptance test is not is NOT covered.** Same
  consequence reached from the other side. Targeting the stated class only is a recorded decision,
  not an oversight; widening is a separate piece of work with its own measurement.

## Related

`spec-criterion-claim-detector` reads what a criterion SAYS; this reads whether it CHANGED. The two
share `extractCriteria` for that reason. `claim-provenance-scan` joins a claim against a tool call;
both halves of this guard's join are sections of the same document. `warn-unwired-task-relationship`
checks the task graph. Justification of a criterion change is owned at the reviewer tier, and the
PR-body surface at merge time.
