# `/implement-task` — the incidents behind its checks

> The skill (`.minsky/skills/implement-task/skill.ts`) carries the directives. This file holds
> incident accounts that were taken out of it. Nothing here changes agent behavior.

## Probe before deferring (step 7, item 3)

**A deferral while the tool was on hand (PR #1100).** The PR body and the spec's outcome section
both said "deferred — requires Railway access" while the `railway` CLI was on PATH, the
`railway:use-railway` skill was loaded and a relevant memory had been injected. The principal
asked "Are you sure you need me for that?", and the fix took under 5 minutes.

**A deferral to a later time (PR #2282).** Live verification was "deferred to post-merge" on the
ground that the measurement needed merged main. No phrase about a person matched, so no probe
ran, and the reason was false: a cockpit served from the session workspace gave the verification
in about 2 minutes. The reviewer bot posted a blocking finding.

## Guard documentation (step 7, item 4)

A deploy-domain ownership guard shipped without its section in the rule where every sibling guard
is documented (PR #1453). The reviewer's documentation-impact check blocked it, which cost an extra
round.

## Spec-decision reconciliation (step 7, item 5)

The spec said `project_id` was a `uuid` foreign key to `projects.id`. Mid-implementation this was
changed to a plain reference with no key, after reading one file's "no FK constraints" comment,
without checking that the agent-transcripts tables do use `uuid` keys and without re-reading the
spec. The reviewer's spec-verification table caught it with 2 blocking findings (PR #1711).

## Community-practice check (step 7, item 6)

The `packages/domain/` extraction chose a barrel re-export to avoid rewriting imports in 224
files. It failed at once at runtime (`getConfigValue` export not found), and a 30-second search
found consensus that barrel re-exports in a monorepo are an anti-pattern.

## Test-file gates (step 7, item 7)

One session hit three merge blocks in a row (placeholder assertions, then missing execution
evidence, then a heading without its colon), each fixed in its own round. A second session hit
the missing `Execution evidence:` block two days later.

**Passing tests written after the fix.** Three defects shipped in one session, each with a test
written after the fix and every gate green. One test asserted the bug itself as the correct
invariant, and the reviewer approved it.

**A control that covered one member of the class (PR #2531).** The control reverted one oversized
value and three tests went red. The reviewer then found a case they never reached, where the bulk
was many small fields and long key names. The regression written for it surfaced a second defect,
envelope overhead.

**A control that did not revert the whole fix.** A control that moved one line passed, because the
method being reordered also reset the counter the assertion read. The full revert failed
correctly and exposed an inert test underneath. The earlier control above (PR #2531) ran in the
real runtime and was still blind on the class axis, so the axes are independent.

## Success criteria that name a command (step 7, item 7)

A spec's first criterion was that a repo-wide search for `<select` return no hits outside the new
primitive. It was never run: 21 of 22 call sites were migrated, and the missed one was the control
in the principal's screenshot.

## Production wiring (step 7, item 8)

A helper shipped with 20 passing tests and no callers at the production sites its criterion named.
A project-stamping setting shipped that the task service factory never passed, so 18 of 18
acceptance tests were green while inserts stored NULL.

A dashboard widget's database layer threw `NOT_TAGGED_CALL` on every query for about 5 weeks
while it showed healthy zeros, and three follow-on features shipped on top of it, each tested at
the seam and each approved. A tray mouse-navigation handler shipped with execution evidence and a
negative control, both run in Chromium. The real webview is WKWebView, where the handler was
never reached.

## Reviewer iteration (step 7, items 9 and 10)

Fixing only the flagged site cost one PR 3 or more reviewer rounds before it was abandoned (PR
#796), and another 5 rounds (PR #847).

## Structural changes (step 7a)

A backfill script's `--execute` branch imported a package path that did not resolve. Only the
dry-run had been run before merge, so it failed the first time the operator used `--execute`.

The output-tools smoke script and the cluster replay script are the two verification-gap cases
that step names. The third former regression example, the check-run permission gap, is told in the
step's external-system subsection.

No unit test could have caught a misconfigured tool-call schema, and none covers the full corpus
distribution.
