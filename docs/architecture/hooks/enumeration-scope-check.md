# `enumeration-scope-check`

Records when a PR changes a **serialized contract** and the session's gate-(h) consumer sweep
never reached `docs/`.

- **Role:** the backstop for ADR-042's gate-(h) row
- **Event / matcher:** `PreToolUse` on `mcp__minsky__session_pr_create`
- **Family:** `registry-pr-create-guards.ts`
- **Posture:** RECORD-ONLY (calibration-first per ADR-024; `tuningOwnership: advisory`)
- **Override:** `MINSKY_SKIP_ENUMERATION_SCOPE=1`
- **Calibration log:** `enumeration-scope`
- **Replay:** `bun scripts/replay-enumeration-scope.ts --sweep <transcript-dir> [--seam-compare]`

## The question it asks, and why it is not its siblings'

`duplicate-check-search-provenance` asks whether a search happened. `claim-provenance-scan` asks
whether a claim has a call behind it. Gate (h)'s recorded failures are neither — in every one, the
agent **did** sweep, and the sweep missed a prescribed directory. The failure modes it guards
against:

- A sweep that enumerated 25+ code sites but missed three `docs/` files, and then missed the
  Railway env-var consumers entirely, crashing production.
- A correct grep of one symbol that missed seven callers that never mention it.
- A six-row consumer table that ruled the Rust side out by READING `rustConsumedFields`, and missed
  `docs/principal-channel.md`, whose "exhaustive per variant" sentence the change made false.

So the checkable question is the strictly stronger one: **the sweep ran — did it cover the
prescribed set?**

## Why it fires at `session_pr_create`, against ADR-042's table

ADR-042 originally assigned gate (h)'s backstop to `PreToolUse` on `tasks_status_set` at READY. Its
**discriminator**, stated in the same Decision section, is to "place each mechanizable one at the
seam where its evidence first exists." Two premises under the READY assignment are measurably false,
and the ADR's own rule then points at `pr`:

**1. The sweep's directories are not structured arguments.** Measured across the 589 on-disk
transcripts in this project, by tool name:

```
Bash                       27561
session_grep_search          339
repo_search                  180
Grep                          21
git_search                     9
Glob                           5
```

~98% of searching is a shell command string. (Handled — the shared table parses it.)

**2. The change type is not inferable at READY, because the spec does not yet name the artifact.**
Checked against a recorded failure directly: the spec as surfaced at its own READY transition is
**7,590 characters containing zero `/api/…` routes, zero `contract/` references, zero
`-shape.json`, and zero `docs/` paths.** It says "principal-channel" and "health" as bare words. A
trigger able to fire there would have to key on those bare words — prose, with a paraphrase axis,
which is the ADR-024 arms race.

A READY-seam version therefore misses its own founding failure, which disqualifies it: _"a check
that cannot see it is not this check."_

**This is the ADR's own move.** ADR-042 §Sibling reconciliation re-scoped gate (n) on identical
reasoning: _"Its mechanism reads a diff and its title promises the gap 'surfaces at plan time.' No
diff exists at plan time. It moves to the `pr` seam… Its value is unchanged; its claim about WHEN
is not."_

ADR-042 was amended accordingly: its (h) row reads `pr` + `merge`, its §Sibling reconciliation
carries the two measured premises above, and §Family placement names the owner of the
`registry-status-set-guards.ts` family module and the `tasks_status_set` dispatcher wiring this row
no longer pays for. The (h) row's ADR-031 column stays **`match`**, not `deviate` — this guard reads
`ctx.transcriptLines`, so it IS the transcript tool-call join ADR-031 is about. What does not apply
is ADR-031's REMEDY (move the read to `UserPromptSubmit` for more flush time), which is unavailable
at a mid-turn PreToolUse boundary.

## Mechanism

Three exact reads, all over the same window, none of them a matcher over prose.

**The window** is every call since the previous `session_pr_create`. A long conversation ships
several PRs — one measured session created **seven** — and reading the whole prefix credits every
edit in the conversation to whichever PR is being created now. That produced a measured false
positive: a `contract/cockpit-health-shape.json` edit belonging to an earlier task flagged a later
PR ("Restart the cockpit daemon by signal") that touched no contract at all. Sweeps are read from
the same window, or a sweep from an earlier task would discharge this PR's claim.

**The trigger** is the session's own edit-call paths against a fixed serialized-surface list:
`contract/*.json`, `src/generated/*.json`, `*-shape.json`. Membership follows **exposure, not
declaration**: an internal-only type and a type serialized into an HTTP response produce
identical-looking diffs, and only the second one's consumers include `docs/`.

Two exclusions, both measured:

- **A route handler is not a serialized surface.** An earlier revision also matched `**/routes/**`,
  `**/api/**` and `**/handlers/**`; that put the flag rate at 35.8% of decided cases, dominated by
  internal cockpit route handlers. Editing a route handler is not evidence its response _shape_
  changed — one in that set was a 500→503 status fix. The path cannot discriminate a shape change
  from a behavior change.
- **`contract/README.md` is not one either.** Prose _about_ the contract prescribes no sweep.

**The discharge** is `sessionSweptDirectories` from the shared table, plus a direct `docs/` edit —
reaching the consumer is stronger evidence than sweeping for it, so either counts.

## Three defects the replay caught that a read-through would not

Each was found by measuring, and each is pinned by a test.

1. **A can't-fail probe.** A whole-tree regex ending in `…(?:\s\.\s|\s\.$|$)/m` has a trailing `$`
   that matches the end of any line — so every `grep` took the whole-tree branch and credited all
   ten directories. The tell was the output, not the code: `contract` came back swept in **86.4%**
   of READY transitions, which is not a thing anyone does.
2. **A filter that dropped the structure binding a path to its command.** A recognizer that asks
   "does ANY segment run a search?" and then pulls directory tokens from the WHOLE command string
   pairs a verb from one segment with a path from another. In one session a `Bash` call ran
   `grep -rn … src/cockpit/principal-channel-poller.ts` in one segment and
   `sed -n '1,80p' docs/architecture/adr-035-….md` in another; `docs` was credited off a
   single-file `sed` read — which suppressed the guard on its own originating failure. Extraction is
   per-segment.
3. **A splitter that severed a grep alternation.** Splitting segments on a single `|` tears
   `grep -rn "A\s*=\|B\s*=" src/foo.ts` in half, leaving a segment with a search verb and no
   directory and another with a directory and no verb. Caught by the guard's own **liveness**
   assertion on a verbatim fixture — the test that proves a fixture matches _something_ before any
   test asserts what it does not match.

## Three more defects, found by review rather than by replay

Replay measures the guard against real transcripts but cannot tell that the RECOGNIZER's vocabulary
is wrong, because a wrong recognizer produces a plausible number. The recognizer's rules therefore
state their reasons directly. Rules 1 and 2 prevent over-credits; an over-credit here is a false
`clean` — the direction that costs this guard its purpose. Rule 3 prevents a trigger miss instead:
without it the guard would return `declined` for a change it should have seen.

1. **`ls` does not count as a search.** `ls docs/` names a path without searching it, so crediting
   it would mark `docs` as swept. The recognizer's constant lists commands that SEARCH, as opposed
   to ones that merely name a path, and `ls` is not in it.
2. **Operand roles determine path scope.** Deciding "does this segment name a path" by requiring a
   `/` makes `rg foo src` — an ordinary directory operand without a trailing slash — look pathless,
   so it would take the tree-defaulting branch and credit every prescribable directory including
   `docs`. The recognizer instead tokenizes the segment, drops flags, resolves the command's
   operand role (pattern-first for `grep`/`rg`/`fd`, path-first for `find`), and takes what
   remains. Whole-tree is decided by operand COUNT rather than by punctuation.
3. **Move and rename calls contribute both paths.** `EDIT_TOOL_NAMES` covering write/edit/
   search-replace only would make renaming or moving a serialized contract return `declined`, a
   silent gap in a trigger whose whole premise is "what did this session change?".
   `session_move_file` and `session_rename_file` are read, both ends of a move.

Resolving operand ROLE also prevents a fourth over-credit: a bare `docs` inside a PATTERN
(`rg "docs" src/`) cannot credit `docs`, because only operands after the pattern are paths.

## A subtree is not its directory

A search naming `docs/architecture/adr-*.md` has **not** swept `docs/`. It has read one subtree
under a glob that structurally cannot reach `docs/principal-channel.md`, which sits at the `docs/`
root. Crediting it would be a defect inside the guard: a path argument that names a directory is
not proof the directory was searched.

This is precisely how the founding failure escapes a looser recognizer — a session ran
`grep -rln "principal-channel\|principal channel" docs/architecture/adr-*.md`, which would credit
`docs` and suppress the fire, while the file the change falsified sat one level above everything
that grep could see.

So a reference counts only when it addresses the directory itself: `docs/`, `docs/*`, `docs/**`, or
a file directly inside it. This trades a small false-positive risk — an author who sweeps several
subtrees separately reads as not having swept the root — for not silently discharging the claim the
gate exists to check. The guard is record-only, so that risk costs a calibration record rather than
a denial.

## Measured behavior

Replay over all on-disk transcripts, running the shipped `run()` against the prefix before each
`session_pr_create`. Figures below are over 595 transcripts; the corpus grows as sessions land, so
re-run rather than quoting these as fixed:

|                                                  | count | of    |
| ------------------------------------------------ | ----- | ----- |
| PR-create calls                                  | 1142  | —     |
| `declined` (no serialized surface in the window) | 1128  | 98.8% |
| `clean` (swept or edited `docs/`)                | 8     | 0.7%  |
| `matched`                                        | 6     | 0.5%  |

**Classification is incomplete and is stated as such.** One of the six is confirmed: the founding
failure, reviewer-caught as BLOCKING. The rest are unclassified pending live calibration — which is
the reason this ships record-only rather than injecting. A detector emitting unmatchable output
erodes trust in its correct output, and precision here is measured on a single confirmed case.

`declined` is a distinct outcome from `clean` on purpose: conflating them would report "we checked
and found nothing" for a case that was never checked.

The figures above are for row 1. With row 2 (the replaced-message check) added, a replay over 1,124 windows had the
two rows together decide 29.7%, against 1.2% for row 1 alone; in live use row 1 had decided 0 of
86 invocations. The check runs at `session_pr_create`, not at ADR-042's READY seam.

## v1 coverage

- **Decides:** the `Config key / schema field` row of gate (h)'s consumer table — the only row whose
  prescribed set includes `docs/`, and the omission every recorded failure shares.
- **Asserts:** `docs` only. The row also prescribes `src`, `packages`, `.minsky/hooks`, `tests`, `services` and `.github`; those
  are listed in `CONFIG_KEY_ROW_DIRECTORIES` but not asserted, because `src` is swept by
  essentially every session (measured 92.1%) so requiring it adds fires carrying no information,
  and `services`/`.github` are legitimately irrelevant to many serialized changes.
- **Declines:** every other change type, recorded as `declined`.

## Cross-references

ADR-042 (the seam discriminator this applies, and the row it amends) · ADR-024 (the ladder this
sits outside — no paraphrase axis) · ADR-028 D1/D2/D6 (`needsTranscript` is load-bearing) ·
`evidence-provenance-table.ts` (the shared table this consumes) · `claim-provenance-scan` and
`duplicate-check-search-provenance` (the weaker siblings on the same substrate) · a path argument
is not proof the path was searched · take the UNION of applicable rows; membership follows exposure
· the merge-seam venue is a different question.
