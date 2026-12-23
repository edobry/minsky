# `new-surface-design-pass` — did anyone JUDGE the surface, not just photograph it

**Seam:** `PreToolUse` on `mcp__minsky__session_pr_create` ·
**Posture:** calibration-first (injects a warning, never denies) · **Override:** `MINSKY_SKIP_NEW_SURFACE_DESIGN_PASS=1`

## The gap this closes

The execution-evidence gate's render-path surface exists so that a PR changing something whose
purpose is to be LOOKED AT hands the principal something to look at. It checks the PR body for a
URL or an image.

That check cannot distinguish two different things:

| Proposition                                         | Does artifact-presence discriminate?                         |
| --------------------------------------------------- | ------------------------------------------------------------ |
| "I produced an artifact"                            | **Yes** — stripping every URL and image from a body flips it |
| "I looked at this surface and judged it acceptable" | **No** — same answer either way                              |

A probe that returns the same result whether or not the thing is true carries no information. On
the judgment axis, artifact-presence is that probe. This guard asks the other half.

Note the per-proposition nuance: the artifact-presence check is not useless, and this does not
replace it. It is accurate about the proposition it tests and silent on the one the pipeline was
reading it as answering.

## The incident

The failure mode is a PR that satisfies the artifact-presence check while the judgment is absent.
A render-path change can carry two browser screenshots of the running surface, evidence that the
branch was served and the right build asserted via `/api/health` identity, a step-by-step
reproduce recipe in the PR body, and even a real visual defect caught that way (a pane titled
with 36 characters of raw UUID) — and still ship with zero padding, page-scale typography in a
~416px column, and a card border plus a second scrollbar nested inside the pane's own scroller.

Replayed against such a PR's real 12,562-byte body and real file list, the gate returns
`applicable: true`, `hasArtifact: true`, no warning emitted: the artifact-presence check is
satisfied while the visible layout defects (no padding) remain, which is the gap the second
trigger's judgment requirement addresses.

### Why the artifact was produced and the judgment was not

The screenshots were examined **against a checklist of the spec's criteria**, and the spec's only
aesthetic criterion was conformance-shaped — "uses the semantic token layer and the dark-first
elevation convention" — which is satisfiable by reading class names. A checklist-driven look at a
badly-styled pane returns PASS on every item.

That is also why the raw-UUID title WAS caught and the padding was not: the UUID collided with a
criterion being held (the readable-label convention); the padding collided with nothing.

## Why the discriminator is skill invocation

The obvious fix — "add a looks-good criterion to the spec" — fails for a structural reason. The
agent authoring the spec is the agent verifying it, in the same session, and will author an equally
weak criterion. Self-authorship is an **aggravating** factor, not a mitigating one. A
criterion-tier fix has exactly the problem the criterion had.

**The discriminator has to be something the agent cannot satisfy by writing prose about itself.**

`/impeccable` and `/cockpit-design` both exist, are correctly scoped to this work (visual hierarchy,
spacing, typography, density), and in the failure case neither was invoked at any point across the
entire feature. That was established empirically, not assumed: extracting every `Skill` tool_use
from the authoring conversation yields only planning, implementation, retrospective and handoff
skills — no design skill of any kind.

This mirrors the discriminator the corpus already trusts elsewhere ("was this symbol read this
turn?") rather than asking the agent to self-report diligence.

**The content was already correct; only the invocation was missing.** `/cockpit-design`'s
"Verifying a render change, and handing it over" section already prescribes exercising the
surface as a user, capturing the FULL uncropped render at ≥1440×900, and presenting it without an
aesthetic verdict. Coverage was not the failing variable: guidance existed and was not consulted.

## What fires

A branch **ADDS** a render-path file (git status `A`) **and** no design skill ran in the authoring
conversation.

- **Render-path classification** is `isRenderPathFile` from `render-path-evidence.ts`, reused rather
  than re-derived: `src/cockpit/web/**/*.tsx` and `cockpit-tray/**/*.tsx`, test files excluded.
- **Design skills** are a fixed enumeration: `impeccable`, `cockpit-design`, `frontend-design`,
  `interface-design`, `web-design-guidelines`, `product-thinking`. A skill added to the tree later
  does not silently join — joining is a decision about what counts as design review, not a naming
  coincidence.
- **Skill names** are normalized for the three spellings the harness accepts: bare, `/`-prefixed,
  and `plugin:skill`. The TOOL name goes through the shared `normalizeToolName` from
  `evidence-provenance-table.ts` rather than a second local normalizer.

### Why ADDED-only

Skill invocation unqualified is too blunt: a one-line CSS tweak on a render path should not demand a
design pass. `git diff --name-status main...HEAD` yields A/M status, so "adds a new user-facing
surface" is decidable without a semantic guess, and an edit is `M` and never fires on this trigger.

A **rename** (`R`) is deliberately not counted. Relocating an existing component is not designing a
new surface, and counting it would fire on every refactor that moves a file.

A PR adding a peek body, a peek host and a UI sheet component survives the narrowing — which is the
point of choosing it as the worked example.

## The second trigger, and why the first one was not enough

The first trigger fires only on an **ADDED** render-path file, deliberately: a one-line tweak to
an existing component should not demand a design pass, and `A` vs `M` decides that without a
semantic guess.

**That proxy misses the largest class of design work — changing how an existing surface looks.** A
deliverable that is a visual treatment across five controls can modify two render-path files and
add none, so the first trigger cannot fire, and the principal reports the appearance of the merged
result. The whole cockpit redesign sequence is `M`-only and purely visual, and every part of it is
invisible to a detector keyed on added files.

So there are two triggers:

1. **`added-surface`** — the branch ADDS a render-path file.
2. **`modified-surface-visual-spec`** — the branch MODIFIES one AND the bound task's spec declares
   the change is visually judged (`SPEC_VISUAL_PHRASES`: screenshot, viewport, "for the principal
   to judge", "aesthetic acceptance", …).

Trigger 2's discriminator is the SPEC, not the diff, because the diff cannot answer it: a one-line
functional fix and a one-line visual retreatment produce identical `M` status and similar hunks,
and only the spec says which the author was making. Trigger 1 is checked first and wins, so the
spec fetch — a CLI round trip — runs only when it can change the answer.

### Measured split

Replayed over three real transcripts (`scripts/replay-new-surface-design-pass.ts`), reading each
PR's real per-file statuses from `gh api` and each bound spec from the `minsky` CLI:

| Verdict                          | Count |
| -------------------------------- | ----- |
| FIRES                            | 3     |
| NOT-APPLICABLE                   | 6     |
| UNKNOWN (PR number unresolvable) | 3     |

3 of 9 measured calls fire, and all three are cockpit visual work; the six silent ones are ordinary
non-render PRs. **Both directions are represented** — the discriminator is not firing on
everything, which is the property a widened trigger most needs to demonstrate. UNKNOWN is reported
separately and excluded from the rate rather than counted as a pass.

Note what this corpus does NOT establish: it is nine calls from three transcripts, not a systematic
sample, and it contains no example of a MODIFIED render-path file whose spec is non-visual — the
false-positive case trigger 2 is designed to exclude. That case is covered by fixture
(`new-surface-design-pass.test.ts`, "does NOT fire on the same diff when the spec is not visual")
and remains unmeasured against real PRs. The posture stays advisory; the calibration log is what
supplies the larger sample.

### Harness note worth keeping

A replay that derives the bound task id from the PR **title** reports `NOT-APPLICABLE` for known
positives — a clean zero that is entirely an artifact. `session_pr_create` titles are
description-only by convention (the `fix(mt#NNNN):` prefix is added by the tool afterwards), so the
id is always `null`, no spec is ever fetched, and trigger 2 can never fire. The live guard reads
`tool_input.task` and is unaffected; the replay reads the same param. A measurement harness that
cannot reproduce a known positive is not measuring anything, and its zero is indistinguishable from
a clean corpus.

## Why this seam and not the merge gate

The discriminator's input is a `Skill` tool_use in the conversation that **wrote the code**. At merge
time that conversation is not at hand: the merge gate holds only the merging conversation's
`transcript_path`, and reaching the authoring one would need the `pr_author` link
(`minsky_session_links`) plus DB access from a merge gate, which no merge gate performs.

At `session_pr_create` the hook's own `transcript_path` IS the authoring conversation.

**Corollary:** the merge-time artifact-presence check in `render-path-evidence.ts` is unchanged.
This is a sibling surface, not a replacement — the two ask different questions at different seams.

## Posture

**Advisory: injects a warning on a match, never denies.** The fire rate against real render-path PRs has not been measured, and
the narrowing that makes the check plausible is itself what calibration has to size. The risk of
injecting before that is noise, which trains the reader to discount the true positives.

ADR-024's ladder does **not** govern this module (ADR-024 scopes itself to `UserPromptSubmit`
guidance hooks matching trigger phrases in the agent's own output; this is a PreToolUse seam guard
reading a diff and a tool list) but its cheapest-sufficient-first discipline is the nearest
accepted precedent. The sibling `render-path-evidence.ts` records the same extend-not-govern
relationship for itself.

Registered per **ADR-028 §D7**: a registry entry in `registry-pr-create-guards.ts`, receiving the
dispatcher-resolved transcript as a parameter rather than re-deriving it. Not a standalone
`PreToolUse` hook.

## The absent-transcript case

**A run with no transcript records `skipped`, never `matched`.**

This guard's entire discriminator is session state, so with no session state there is no finding to
report. "I could not look" is not "it did not happen" — recording a fire there would flag every
transcript-less invocation, which is precisely the unmatchable output that erodes trust in a
detector's correct output.

`needsTranscript: true` is load-bearing on the registration for the same reason: `ctx.transcriptLines`
is populated ONLY for a registration that declares it (ADR-028 D6). Without it the guard would record
`skipped` on every live run — present, tested, green, and inert.

Every evaluation is recorded, fired or not, so the MISS rate is measurable rather than only the fire
count. A fire-only log cannot support a rung decision.

## Cross-references

- The execution-evidence gate's render-path surface — the mechanism whose containment this repairs
- The rule-tier sibling, `humility.mdc §Stakes filter → Subjective quality is not yours to
certify`. It governs what an agent may ASSERT about a finished render; this governs
  whether design guidance was consulted while BUILDING it. They do not overlap: a PR can comply
  with that rule's substance and still ship the defect.
- A probe that cannot fail carries no information · self-authorship aggravates · why a noisy
  detector costs its own true positives (the corresponding memory entries)
- `.minsky/hooks/render-path-evidence.ts` · `.minsky/hooks/evidence-provenance-table.ts`
