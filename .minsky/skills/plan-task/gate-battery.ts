/**
 * Step 3 of /plan-task: the PLANNING -> READY gate battery.
 *
 * The append-only lettered criteria (a)..(p) — 59% of skill.ts before the split, and the section most amendments land in. tests/domain/plan-task-gate-letters.test.ts parses the gate-criterion headings out of the COMPOSED content, so the letters remain one manifest regardless of which module carries them.
 *
 * Extracted from skill.ts by mt#4698. The compiled
 * .claude/skills/plan-task/SKILL.md is byte-identical across the split — the fragments are
 * concatenated back in source order, so this is a source-layout change only.
 */
export const GATE_BATTERY = `### Step 3: Run the PLANNING → READY gate check

Evaluate each criterion in order. A single **fail** halts promotion to READY; surface all failures
together so the user can address them in one pass. When a criterion passes because it does not
apply, state that with the sentence it gives.

**Gate letters are append-only (mt#2964).** For editors of this skill: NEVER reuse a letter for a
different check; a new gate claims the next FREE letter. \`(i)\` is permanently skipped, because
Step 2.5 uses it as a numeral. The \`plan-task-gate-letters\` test enforces the list.

#### Gate criterion (a) — Required spec sections present

The spec must have **all five** of these top-level sections, with this exact heading text. Record
any missing section as a blocking gap.

- \`## Summary\`
- \`## Success Criteria\`
- \`## Scope\`
- \`## Acceptance Tests\`
- \`## Context\`

#### Gate criterion (b) — Success criteria are testable

Each item under \`## Success Criteria\` must be independently verifiable by an agent or a human
reviewer. Reject criteria that:

- use vague language ("should work correctly", "behaves as expected", "is improved");
- cannot be checked by running a command, reading a file, or calling a tool;
- are aspirational rather than observable.

For each weak criterion, write a concrete revision and surface it as a gap.

**state-ops kind (mt#455):** findings-shaped criteria are acceptable ("audit produces a report
identifying classes X/Y/Z", "decision recorded with rationale and options considered"). A reader
must still be able to check the resulting \`## Findings\` / \`## Outcome\` section against the
criterion; reject only criteria whose satisfaction cannot be judged from the findings text.

#### Gate criterion (c) — Scope is bounded

\`## Scope\` must contain explicit **In scope** and **Out of scope** (or equivalent) lists. A scope
section without an out-of-scope list is insufficient; surface it as a gap.

#### Gate criterion (d) — No blocking questions

Look for open questions, in the spec or in the task's history, that would prevent starting
implementation:

- "TBD" or "TODO" items inside the spec text
- unresolved design decisions ("[open question: …]" patterns)
- dependencies on unmerged PRs or incomplete tasks (check the status of listed deps)

List them explicitly. They must be answered before READY.

#### Gate criterion (e) — File:line references are fresh

For every \`path/to/file.ts:N\` reference in the spec, verify that the file exists in the current
codebase and that the referenced code (function, class, constant) is still present near line N
(±10). If a reference is stale, note it with the correct location, or note that the code was
deleted. A spec without file:line references passes automatically.

#### Gate criterion (f) — Subtasks filed for multi-phase work

If the spec describes work that spans multiple independent phases, components, or team boundaries,
confirm that child subtasks have been filed (\`mcp__minsky__tasks_children\`). If there are none but
the work clearly decomposes, surface "subtasks not yet filed" as a blocking gap and propose the
decomposition. Single-phase tasks pass automatically.

#### Gate criterion (g) — No parallel work in flight

Verify that no other in-flight work covers the same files, signatures, or symptoms (mem#252). Run
all three checks below. **Any hit is a blocking gap** until resolved; do NOT promote to READY before then.
Record it with the task/PR IDs and the specific overlap (file, phrase, or sibling). If no check
hits, this criterion passes.

Settle a hit yourself: wait, coordinate, reframe scope, or proceed on the non-overlapping surface.
If another actor holds this same task, surface it to the principal. Otherwise ask only when a
reserved category applies.

**Name the in-scope files the collision does NOT touch (mt#4184).** Check 1 already has you read
the colliding PR's changed-file list, so record in the gap report which in-scope files it leaves
CLEAR. Do not halt the whole task on a partial overlap.

1. **Path/file-collision check**, for each file/path in the spec's \`## Scope\` → \`In scope\`:

   - **Open PRs.** Call \`mcp__minsky__changeset_list\` with \`status: "open"\` and \`summary: true\`,
     and inspect titles/branches. **If the result has \`truncated: true\`, STOP: the sweep is
     incomplete.** Do not pass this check on it; report that the open-PR sweep could not be
     completed. Titles are a CANDIDATE FILTER only. For any candidate you would act on, call
     \`mcp__github__pull_request_read\` with \`method: "get_files"\` to read the PR's actual
     changed-file list; reserve \`get_diff\` for when the hunks themselves matter.
   - **Recent merges.** Call \`mcp__minsky__git_log\` with the \`path\` filter for the last 7 days; a
     fix that just landed on \`main\` counts like one in flight. \`path\` takes ONE pathspec, so issue
     one call per path: a space-separated list is read as a single filename and never matches.

   **Read \`pathMatched\` on the \`git_log\` result; empty output alone proves nothing (mt#4422):**

   - \`pathMatched: true\` — the path has history and nothing touched it in your window: **no
     collision.**
   - \`pathMatched: false\` — no commit has EVER touched this path. If the file is new or not yet
     created, that is also **no collision**. If you believed the file exists, the path is a typo or
     stale: fix it and re-run, because nothing was searched.
   - **field absent** — the probe could not run (not a git repository, git unavailable). Do not
     score the path either way.

   **A file-level collision claim must cite an observed changed-file list (mt#3806):**
   \`get_files\`/\`get_diff\` for an open PR, or \`git_log --path\` for a merge. A task's title, its
   \`## Scope\` prose, or an inference about where that kind of code lives is NOT evidence. **When
   the other work has no PR, a file-level claim is UNAVAILABLE.** Record "task-level adjacency,
   files unknown", decide on that basis, and report it as a weaker finding than a collision.

2. **Signature search**, for the spec's signature phrases (specific identifier names, error message
   strings, env var names, migration slot numbers):

   - Call \`mcp__minsky__tasks_search\` with each phrase and \`all: true\` (without it DONE and CLOSED
     are left out). Inspect any IN-REVIEW, IN-PROGRESS, or recently-DONE matches.
   - For bug tasks, also call \`mcp__minsky__git_log\` with \`--grep=<phrase>\` against \`main\` for
     recently-merged commits.

3. **Parent/sibling enumeration**, if the task has a parent:

   - Walk \`mcp__minsky__tasks_parent\`, then \`mcp__minsky__tasks_children\`, to enumerate the full
     sibling/descendant set. \`tasks_children\` returns ids only: pass them to
     \`mcp__minsky__refs_status\` for status and title. **Fail closed:** if \`tasks_children\` errors or
     returns a result you cannot trust, do NOT pass this criterion; retry, or record a blocking gap.
   - For **each** child surface its \`(taskId, status, title)\`, **including DONE and CLOSED ones**: a
     sibling that already shipped or was closed as redundant is as much a duplicate as one in
     flight. Flag any child whose title shares **≥2 substantive tokens** (4+ char, non-stopword)
     with the task being planned.
   - For each related task ID, call \`mcp__minsky__session_pr_list\` with \`status: "open"\` and
     \`task: "mt#X"\`; surface any open PR.
   - **Reconcile before READY** every flagged title-overlap or already-shipped sibling: subsume
     (close one, absorb its constraints), supersede, or confirm-orthogonal (state explicitly why the
     scopes don't actually overlap).

   This reads children at planning START. Children filed after it are caught at \`tasks_create\` by
   \`parallel-work-guard.ts\`.

#### Gate criterion (h) — Contract-propagation enumeration

When the task retires or modifies a contract (a function/type signature, skill text, command name,
env-var name, config key, or schema field), the spec's \`## Scope\` → \`In scope\` section must
explicitly enumerate that contract's downstream consumers. A spec that names the changed artifact
without listing who reads or depends on it must not proceed to READY (memory \`513934fa\`).

**Trigger condition.** The spec describes any of:

- retiring, renaming, or changing the signature of a function, type, interface, or class
- renaming or retiring a skill, command, or CLI subcommand
- renaming or retiring an env-var or config key
- changing a schema field name, type, or required-status
- making a command/tool parameter REQUIRED, or adding a new required one (mt#3969), even when no
  function signature changed and nothing was renamed

If none apply, state: "(h) No contract modification — criterion passes." For a **state-ops** task
(mt#455) report **N/A**; if a "state-ops" spec DOES describe contract changes, that is a
kind-misclassification gap: surface it and recommend \`kind: "implementation"\`.

**Check steps:**

1. Identify the specific artifact(s) being changed (names, paths, key names).
2. For each, find EVERY row of this table that applies:

   | Change type | Consumers to enumerate |
   | --- | --- |
   | Function / type signature | All call sites and imports in \`src/\`, \`packages/\`, \`tests/\`, \`services/\`, \`.minsky/hooks/\`, \`.github/\` |
   | Skill text / command name | All skill files under \`.claude/skills/\` and \`.claude/agents/\`, all \`CLAUDE.md\` sections that reference the skill/command by name |
   | Env-var rename | All reads in \`src/\`, \`packages/\`, \`services/\`, \`scripts/\`, \`.minsky/hooks/\`, \`.github/\` **and** deployed-environment artifacts (step 4) |
   | Config key / schema field | All reads in \`src/\`, \`packages/\`, \`tests/\`, \`services/\`, \`.minsky/hooks/\`, \`.github/\`, \`docs/\` **and** deployed-environment artifacts (step 4) |
   | Command / tool parameter | Every INVOCATION of the command: its adapter tests (the \`*.test.ts\` beside the command), skill, rule and \`docs/\` text that shows a call, and the generated CLI/MCP surface (\`src/generated/completion-manifest.json\`) |

3. **Take the UNION of every row that applies; never pick one (mt#4265).** Row membership follows
   the artifact's EXPOSURE, not how the change is DECLARED. Ask what the artifact is READ THROUGH (a
   route's response body, a golden contract fixture (\`contract/*.json\`), a generated manifest, a
   config file, a command's params map) and take every row that answer reaches. Example: a field
   added to a TypeScript union that \`GET /api/health\` serializes is declared as a type, whose row
   has no \`docs/\`; it is also a response schema, so \`Config key / schema field\` applies too, and the
   union reaches the page in \`docs/\` that listed the fields.
4. For env-var and config-key changes, check each of these three deployed-environment locations, and
   either enumerate the consumers or state "no consumers in this category":
   - **Railway service env vars**: any Railway service that sets or reads the variable (declared in
     \`infra/index.ts\` and the Railway dashboard, and \`railway.json\` / \`railway.toml\` if present)
   - **CI/CD env declarations**: \`.github/workflows/*.yml\` files that set the variable via \`env:\`
     blocks or \`secrets:\` references
   - **In-tree service configs**: \`services/*/deploy.config.ts\` and any other service-config file in
     \`services/\` that references the key
5. For a command or tool parameter, enumerate by INVOCATION: who calls this command? A grep for the
   function behind it finds nothing, because callers go through the shared registry. A grep for
   reads of the parameter finds nothing either, because a caller breaks by **omitting** it.
6. Verify that the \`In scope\` list covers every consumer class in the union, and that the audit NAMES
   every row it unioned. A missing consumer class is a blocking gap.

"Sole consumer is X" does not satisfy this criterion without a verified sweep of the consumer
classes.

#### Gate criterion (j) — Premise label verification

When the spec or an amendment applies a categorization label that determines policy treatment,
produce the four steps below BEFORE the label is applied (mt#1820). Without that output the spec
fails gate (j) and must not proceed to READY.

1. **Cite the rule** that defines the label. Examples: "source-of-truth state" is defined here as
   places that hold authoritative product data the system owns, not derived analytics or
   observability; \`docs/rules-rationale/principal-context.md\` for "auxiliary capability"; the
   \`progressive-adoption-model\` memory for "tier N".
2. **Quote the definition verbatim**, not paraphrased: copy the exact language from the cited rule
   into the gate output.
3. **Map the artifact's properties to the definition's criteria**, one-to-one: what the criteria
   say, and what the artifact actually has. Identify any criterion it does not satisfy.
4. **State the verdict:** "criteria met" / "criteria not met" / "criteria ambiguous". If ambiguous,
   file an Ask rather than applying the label.

If the mapping in step 3 cannot be cleanly produced, the label is suspect. Surface that as a
blocking gap; the user decides whether to apply a different label, retire the categorization, or
file an Ask.

**Trigger condition.** The spec or amendment contains such a label, or a synonym or paraphrase of
one. They include, but are not limited to:

- \`source-of-truth state\` (vs derived analytics / observability)
- \`auxiliary capability\` (vs core)
- \`ephemeral\` (vs durable)
- \`derived analytics\` (vs source-of-truth)
- \`complement\` / \`in-house substrate\` / \`parallel implementation\`
- \`tier N\` (e.g., T0 / T1 / T4 in Progressive Adoption Model)
- \`policy carve-out\` / \`scope boundary\` / \`out of scope per §X\`

If none appears, state: "(j) No categorization label applied — criterion passes." Choosing a
framework, as opposed to applying a label within one, is \`/declare-framework\`.

#### Gate criterion (k) — Third-party tool/dependency verification

When the spec recommends adopting, installing, or relying on a third-party tool, library, or
service, run the four checks below for each one BEFORE the spec can proceed to READY (memory
\`e296b3ee\`). The claim must rest on an actual verification, not on an assumption inherited from
upstream research or prior agent turns.

**Trigger condition.** The spec contains any of:

- a GitHub repo URL (e.g., \`github.com/owner/repo\`, \`owner/repo\` shorthand)
- a package-manager install command (\`pip install <name>\`, \`npm install <name>\`,
  \`cargo add <name>\`, \`brew install <name>\`, etc.)
- an explicit recommendation to use any named external tool, library, or service introduced by this
  task

If none apply, state: "(k) No third-party tool recommendation found — criterion passes."

| Check | How to verify | Block condition |
| --- | --- | --- |
| License | \`gh api repos/<owner>/<repo>\` → \`.license.spdx_id\` | \`NOASSERTION\` (GitHub's "Other"), \`null\` (no license), any \`GPL-*\` (such as \`GPL-3.0\`), any \`AGPL-*\`; case-sensitive, as returned by \`gh api\`. \`LGPL-*\` and \`MPL-2.0\` ARE on the allowlist (weak-copyleft, commercial-compatible per project policy). Block until explicit acknowledgment from user. |
| Maintenance | Same API response: \`archived\`, \`created_at\`, \`pushed_at\`, \`stargazers_count\`, \`forks_count\`, \`open_issues_count\` | \`archived==true\` OR (\`created_at == pushed_at\` AND \`stargazers_count < 10\`), the sign of an abandoned single-day project |
| Install path | Probe the registry: \`pip index versions <name>\` for Python; \`npm view <name> version\` for Node; \`cargo search <name>\` for Rust | 404 / no result, unless the spec provides the correct alternative install path (e.g., \`git clone && pip install -e .\`) |
| Canonical URL | HTTP 2xx or 3xx (following redirects) on the spec's stated URL AND on any HTTP(S) URL found inside the upstream's own README. 401/403 is inconclusive: proceed but flag for manual review. SSH clone URLs (e.g., \`git@github.com:owner/repo.git\`) and \`git://\` URLs are excluded; if the README's only canonical URL is one of those, verify by other means that the repo exists before giving a verdict. | Spec URL and upstream README URL disagree, OR a non-auth 4xx or a 5xx on any of these URLs |

Run the registry probes and HTTP checks with \`Bash\` or equivalent shell access. Any check that hits
a block condition is a blocking gap: name the check and the specific finding (e.g., "License:
PROPRIETARY").

**Record** the findings in the spec under \`## Context\` as \`Third-party dependency: <name>\`: the
\`spdx_id\`; whether \`archived\`, and whether \`created_at\` equals \`pushed_at\`; the registry probe
result (HTTP status or package version); whether the spec URL and the upstream README URL agree.

#### Gate criterion (l) — Authoritative-source check for third-party-system decisions

When the spec or plan-decision **designs a mechanism on, or recommends how to use, a third-party
system that has authoritative documentation on the decision**, the spec must carry all three of the
following BEFORE the mechanism is encoded and the task passes to READY (mt#2445):

1. **Search**: at least one vendor-docs or community-practice search for the canonical pattern
   (for sub-case 1 also for the security implications of the approach).
2. **Cite**: at least one authoritative citation (vendor docs, the project's own widely-adopted
   reference, or security-lab guidance). For sub-case 1 the canonical bot-commit-workflow reference
   is peter-evans/create-pull-request (as of 2026-05-24).
3. **Match / extend / deviate**: an explicit statement of which it is relative to the
   vendor-canonical pattern. The documented pattern is the default; justify any DEVIATION from it.

**Trigger condition.** The spec or plan-decision does any of:

- **(sub-case 1 — security surface)** changes a CI/CD security surface: workflow trigger events,
  token scopes, secrets-exposure models, permission boundaries, credential flows, or authentication
  mechanisms (\`decision-defaults.mdc\`, "Security-surface").
- **(sub-case 2 — mechanism on third-party internals)** designs a mechanism that operates on or
  extends a third-party system's internals or workflows: migration ledgers, ORM/CLI workflows, API
  semantics, build tooling, connection-pooler behavior, etc.
- **(sub-case 3 — how-to-use a named tool with official docs)** recommends HOW to use a specific
  named third-party tool/framework on a decision that tool has authoritative documentation about.

If none apply (a pure in-repo change such as a refactor, a logic fix, a docs edit; or a design where
no authoritative tool-specific source exists), state: "(l) No third-party-system decision designed —
criterion passes."

**A tradeoff table is not a source.** First-principles design from knowing HOW a tool works
internally, or a polished options table, does not replace reading what its documentation says about
the INTENDED workflow. A table with no authoritative citation, on a decision a named tool documents,
is a red flag in your own output, above all in sub-case 3. Also check the current repo state against
the recommended pattern: you may already be doing it.

Gate (k) checks a NEW dependency when it is ADOPTED; this gate covers designing on, or using, one
already known. The implement-time sibling is \`/implement-task\` §7 item 6.

#### Gate criterion (m) — Factual-claim citation verification

When the spec or an amendment **cites a memory ID, rule section, or doc passage** AND uses that
citation to justify a **structural choice** (substrate, capability, abstraction boundary, "new vs
extended pattern"), produce the five steps below, **quote → map → scope-check → subject-check →
verdict**, BEFORE the structural choice is encoded (memory \`de54bd12\`). Without that output the spec
fails gate (m) and must not proceed to READY. If no cited claim drives a structural choice, state:
"(m) No cited factual claim drives a structural choice — criterion passes."

1. **Verbatim quote** of the cited text, copied exactly from the source (\`memory_get\`, the rule
   file, the doc), not paraphrased.
2. **Explicit mapping** of how the structural choice follows from the quote, one-to-one: what the
   quote actually says vs. what the spec asserts it supports. Name any gap.
3. **Scope conditions: ENUMERATE them from the quote, then state whether each HOLDS (mt#4626).**
   LIST every condition the text attaches to the figure or fact: a payload size, a sample
   population, a version, a date, an environment, a hardware or plan tier, a unit. For each, say
   whether it obtains in the case at hand. **"Does not hold" and "unknown" are BOTH \`claim not
   supported\`.**
   - List all of them, not the ones that look unusual. A conservative calculation does not replace
     the check: the number can be right for the population it was measured over and silent about
     yours.
   - If the quote carries none, write "no scope conditions in the quote". That discharges THIS STEP
     ONLY; it says nothing about step 4.
   - A DURATION or TOTAL derived from a quoted rate or latency inherits every condition on the
     rate. Re-measure before deriving a duration from a cited latency.
4. **Subject: does the cited text answer the question the claim answers (mt#4918)?** Write three
   lines, in this order: (a) the question the source was WRITTEN TO ANSWER, set by its author's
   documentation goal, never by yours; (b) the question the CLAIM answers; (c) "covers" or "does not
   cover". A mismatch is \`claim not supported\`, even when the quote is verbatim, true, on-topic, and
   carries no conditions.
   - **The primary source is set by the CLAIM'S kind, not by the citation's provenance.** For a
     claim about the integration cost, effort, size, "drop-in"-ness, or runtime behaviour of a
     third-party package, it is the shipped implementation (\`node_modules/<pkg>/dist/**\`), not the
     vendor's docblock. Read that implementation before the verdict; a second docblock does not
     count, and "primary source, verbatim" does not settle coverage.
   - Example: *"the Express integration is a single wrapper call"* cited a docblock saying Node
     frameworks "wrap the handler once with \`toNodeHandler(handler)\`". (a) "how do I adapt this
     handler to a Node framework?"; (b) "what does this integration cost?"; (c) does not cover.
5. **Verdict:** "claim supported" / "claim not supported" / "claim ambiguous". If ambiguous or not
   supported, do not encode the structural choice; surface the gap. File an Ask if the source itself
   is unclear.

Gate (j) verifies a _label_ against its defining rule; this gate verifies a _factual claim_ against
its cited source. Steps that share a name are NOT the same checks, so name the gate when citing one.

#### Gate criterion (n) — External-system integration provisioning enumeration

When the task introduces a **new external-system integration**, the spec must (a) enumerate the
required external provisioning and (b) confirm it is provisioned OR link an explicit provisioning
task, before the task can be READY (mt#2740). CI and a healthy deploy cannot show a missing
permission or credential: the feature deploys cleanly and does nothing.

**Trigger condition.** The spec describes any of:

- a new GitHub App permission or API scope the integration did not previously require (e.g.
  \`checks:write\`, \`contents:write\`, a new webhook event subscription)
- a new outbound API host or endpoint that requires a credential, token, or API key not already
  configured (a new \`octokit.rest.*\` call class requiring a scope the App doesn't hold, a new
  third-party API integration, a new outbound \`fetch\` target requiring auth)
- a new webhook subscription: registering to receive a new webhook event type, or exposing a new
  webhook-receiving endpoint that a third party must be configured to call

If none apply (a refactor, a logic fix, a change to an EXISTING already-provisioned integration),
state: "(n) No new external-system integration — criterion passes."

**How to recognize one.** Grep the diff/spec by hand for these; no detector does it:

- a new \`octokit.rest.<resource>.<method>\` call whose GitHub REST scope isn't already held by the
  calling App/token (cross-check the App's current permission set, e.g. its manifest or settings
  page)
- a new outbound \`fetch(...)\` / HTTP client call whose target host doesn't appear in any existing
  outbound-call site in the codebase
- a new webhook route registration (e.g. \`app.post("/webhooks/...")\`) or a new
  \`octokit.webhooks.on(...)\` event subscription

**For each new integration:**

1. **Name the precondition**: the specific permission/scope/credential/webhook (e.g. "\`checks:write\`
   App permission", "new \`SLACK_BOT_TOKEN\` credential", "webhook subscription to
   \`pull_request.closed\`").
2. **State its provisioning status**, from a verified check, not an assumption:
   - **Provisioned**: already granted/configured in the target environment. Cite how this was
     verified (e.g. "the App settings page shows \`checks: write\`" or "confirmed via a live API call
     in the target environment").
   - **Linked to a provisioning task**: the ID of the task that owns granting it, with its current
     status. If that task is not yet DONE, this is a **blocking gap**. Do not accept "will provision
     later" without either provisioning now or making the merge/READY transition contingent on that
     task's completion being verified (not merely linked).
   - **Neither**: a blocking gap. The spec must add one of the two above before READY.
3. **Record it** in the spec's \`## Scope\` → \`In scope\` section or a dedicated
   \`## External preconditions\` subsection.

The deploy-surface merge gate asks "can this deploy CRASH?"; this gate asks "will the deployed
feature actually WORK?". A change can trip one, both, or neither. The live exercise after the deploy
is \`/implement-task\` §7a/§10.

**Enforcement.** Gate (n) is exactly as strong as the \`/plan-task\` process that runs it, like its
siblings. ADR-042 (status "Proposed") sets out which gates get a mechanical backstop and where each
fires; read it before speccing any backstop for this battery (mt#2755's children implement it).

#### Gate criterion (o) — Problem-statement verification

When the spec (or a plan-decision) asserts a **causal claim about runtime behavior** — "X fails
because Y", "the timeout fires and both retries fail", "the guard degrades because Z", "users see W
when V" — the investigation MUST verify the problem actually occurs as described BEFORE designing or
accepting a fix. Plausibility from reading the code ("the code COULD fail this way") is confirmation
bias, not verification; the missing step is checking whether the failure ACTUALLY occurs. Reproduce
it — run the failing command, read the live health/log signal, trace the actual event sequence — and
record the observed evidence in the spec.

**The claim has TWO sources and both are in scope (mt#4548).** A causal claim reaches the pass one
of two ways, and everything below applies to both:

- **INHERITED** — the claim the spec ARRIVED with. This is the case the gate was built for twice,
  and the one its examples describe.
- **AUTHORED** — a claim the planning pass writes ITSELF, most often after falsifying the inherited
  one. Falsifying an inherited diagnosis does not license the replacement you put in its place.

**The authored case is the one that reads as most satisfied.** Falsifying an inherited claim IS this
gate working, and the pass has just done real measurement to earn the replacement — so the fresh
claim inherits the credibility of the work that produced it. The stronger the pass, the larger the
hole: a pass that merely accepted its spec leaves nothing new unverified, and a pass that overturned
it leaves a brand-new cause with no gate behind it.

**Why this gate exists (and why it was re-added).** It originally shipped as gate (l)
"problem-statement verification" via mt#2091 / PR #1272 (2026-05-24), after mt#2083 shipped three
fixes for a reviewer-timeout "problem" that production logs showed never happened (both timeouts
recovered via existing retry; one fix actively degraded review quality and was reverted). mt#2445
later reused letter (l) for the authoritative-source gate and **silently deleted** this gate; the
loss went unnoticed until mt#2958 (2026-07-20), where an agent inherited a spec's simulation-based
root cause (\`execWithPath\` omits \`~/.bun/bin\` → \`minsky\` ENOENT → the guard fails) as settled and
spent a multi-hour investigation on wrong theories — the actual cause was a CLI-boot-vs-timeout
issue and the alarming signal was stale. Running the one command the claim rested on, on turn one,
would have falsified it immediately.

**Trigger condition.** Fires when the spec makes a causal/behavioral claim about runtime — trigger
phrases: "X fails/throws/crashes/times out because Y", "the parser doesn't handle Q", "users see Y
when Z", "the config doesn't support W", "the mechanism degrades under V", or any "reproduced" /
"definitive diagnosis" claim whose evidence is a SIMULATION rather than an observation of the actual
failing context. **It fires the same way on a claim the PASS authors** — if you falsify the spec's
premise and write a replacement cause, that replacement is a runtime causal claim and re-triggers
this gate on itself. If the spec makes no runtime causal claim AND the pass authors none (a pure
refactor, a docs edit, a greenfield feature with no "X is broken" premise), it passes automatically.
State that explicitly: "(o) No runtime causal claim to verify — criterion passes."

**No over-fire on the ordinary case.** A pass that reproduces an inherited claim and proposes a fix
for THAT reproduced cause passes cleanly — the cause was verified, so naming a fix is exactly what
the gate wants. This amendment adds a requirement only where a cause is relied on WITHOUT having
been reproduced; it is not a license to object to every plan (ADR-032).

**Required when triggered.** Reproduce the asserted failure against the real system and record the
observed evidence in the spec's \`## Context\` (or a \`## Diagnosis\` section):

1. **Identify the cheapest falsifier** — the single command / query / log read that, if the claim
   were false, would show it. (mt#2958: \`minsky tasks search ...\` runs fine + \`debug_systemInfo\`
   shows the streak is stale — either falsifies the ENOENT premise in seconds.)
2. **Run it against the ACTUAL failing context**, not a simulation. A simulation (\`env PATH=... cmd\`)
   proves a CONDITIONAL ("IF the PATH lacks X THEN it fails"), NOT the ANTECEDENT ("the hook's PATH
   lacks X"). A "reproduced (definitive)" claim whose repro is a conditional is not verified.
3. **When the falsifier is a QUERY, the failing context is a SUBPOPULATION.** Step 2 in its
   data-shaped form: scope the query to the population the CLAIM is about. A statistic computed
   over a population in which the phenomenon is largely ABSENT is not evidence about where it is
   PRESENT. Concretely — **before summarizing over a window, bucket the events by sub-interval
   (day, or hour for a short window) and read the per-bucket counts.** This is not a statistical
   test and does not need one: you are looking for a large share of the events sitting in a small
   share of the window — visible by eye at the scale these questions arise. If they cluster, split
   at the cluster and report per regime; a pooled statistic spanning a regime boundary is either
   reported as such or not reported at all, because it describes neither regime. Note this failure
   survives every check step 2 imposes: the antecedent is real, the query runs against production,
   and the number it returns is arithmetically correct.
   (mt#1897, 2026-08-19: 30 days of per-round reviewer latency put p99 at 61s against a 120s cap,
   which became "the cap is 2x p99, so a timing-out round is stuck, not slow — do not raise the
   timeout," written into the spec as an instruction not to pursue that option. Splitting at one
   3.5-hour degraded window put the in-window p95 at 126.6s — the cap sits BELOW it — with 29 of
   the 30-day total of 40 over-cap rounds inside that window; the same pooling had also
   manufactured a concurrency correlation that goes flat once the window is excluded. The tell was
   already written down two paragraphs above the percentiles: 15 of 25 timeout-carrying reviews
   fell on a single day. The clustering was measured, recorded, and then not applied to the choice
   of window — which is why this is a step rather than a caution.)
4. **When the claim names an ENTITY, the falsifier's SUBJECT is that entity — say which one you
   aimed at and how you chose it.** Step 2 in its entity-shaped form (mt#4918; the QUOTE-shaped
   form is gate (m) step 4). A causal claim usually names a specific service, queue, consumer,
   owner, table, or process — and the probe you run takes that name as an ARGUMENT you typed.
   Write down (a) the entity the probe was aimed at, and (b) how it was established: COMPUTED by
   a function the system exports for exactly that attribution, or HAND-PICKED from a semantic
   reading of "who consumes this?". **When the machinery exports a function that computes
   entities of that type — the tell is a module the spec already cites by path, carrying an
   export whose return type names the thing you are about to guess — run it and compare before
   accepting any reproduction.** Your reading of "who consumes this?" is a hypothesis about that
   function, not a substitute for it. A mismatch is \`cause NOT reproduced\`, whatever the probe
   against the hand-picked entity returned. No such function → record "entity inferred" and
   prefer a falsifier that does not depend on the guess.

   **This survives every check steps 1-3 impose, which is why it is a step.** The probe can fail
   (mem#704's shape does not apply), it is not a simulation, it runs against production, and its
   population is the right one — and it still answers a question about the wrong subject. A
   failing probe carries no marker distinguishing "the mechanism is broken" from "you named the
   wrong entity": its output is TRUE about its argument and SILENT about the question. Membership
   is not attribution — \`isX(file) → true\` says the file is in the set, not which member of the
   set it maps to (mem#1381).
   (mt#5002, 2026-09-09: the spec asserted *"the only service consuming the file is the cockpit,
   and the cockpit has no main-push deploy"*, so a post-merge verification was unsatisfiable. The
   pass ran \`isDeploySurfaceFile("src/generated/interceptor-catalog.json")\` → \`true\` and read the
   cockpit workflow's path filter — both correct — and recorded **"Cause REPRODUCED"**; the task
   went READY. \`findAffectedServices([that file], …)\` — exported from the SAME module the spec
   cited by path, one export over from the predicate the pass had already imported — returns \`["minsky-mcp"]\`. The claim was a conjunction; the
   checkable conjunct was checked and the conjunction was recorded as reproduced. The name
   \`cockpit\` appeared in the title, the summary, the acceptance test and the reproduction
   command, and nobody compared it against the function that computes it. The deterministic half
   of the containment — the post-merge reminder now NAMES the computed services instead of saying
   "the affected service(s)" — shipped as mt#5002 itself; this step is the prose half, paired
   with it rather than standing in for it.)
5. **Record the observed result** — pass/fail, exit code, the live signal — as the evidence the fix
   rests on, together with the entity it was observed on and how that entity was established
   (step 4). If the observed behavior contradicts the spec's claim, the problem statement is wrong:
   surface the gap and re-scope BEFORE designing a fix.

**Discharging an AUTHORED claim — pick one, and it cannot be neither (mt#4548).** The inherited case
is discharged by reproducing the claim. An authored claim admits a second, cheaper discharge,
because the pass may legitimately not know the cause yet:

1. **Run the cause's own falsifier in this pass** — the same steps 1-5 above, applied to the claim
   you just wrote. Then the Scope may name a specific fix.
2. **Write the Scope to FINDING the cause, not to a named fix** — the honest option when the
   falsifier is implementation work. The Scope says "identify the divergence"; it does not say
   "source the key from X".

**Not both-and-neither.** Labelling the cause unproven AND writing the Scope to a fix derived from
it is the failure mode, not a compromise between the two. The hedge does not make the commitment
provisional — it just puts the contradiction in two different sections where nothing compares them.

**The artifact-level tell, which you can check by reading your own draft.** Before promoting to
READY, grep the spec you are about to pass for a hedge — \`not yet proven\`, \`unverified\`,
\`hypothesis\`, \`localized\`, \`the implementation's first question\` — and then read what \`## Scope\`,
\`## Success Criteria\`, and every other gate's verdict actually commit to. **A cause hedged in one
section and relied on in another is a gate-(o) failure**, and it is visible without running
anything. This is the residue the originating incident left behind: one paragraph said "not yet
proven", the Scope named the fix, and gate (p) recorded "EXTEND" on that basis. Nothing in the pass
compared the three.

**Audit-output requirement.** Gate (o)'s entry must say WHICH claim was reproduced — the symptom or
the cause — and must not report the first as though it covered the second. A pass that measured a
defect's RATE has reproduced the symptom; a pass that measured WHY has reproduced the cause. Write
the verdict so a reader can tell them apart, e.g. *"symptom reproduced (5-9% hit rate, live logs);
cause AUTHORED this pass and NOT reproduced — Scope written to finding it."* The originating
incident's entry was accurate about the symptom and silent about the distinction, which is what let
it read as full verification. **The entry must also say WHICH ENTITY the falsifier was aimed at
and how that entity was established** (step 4) — e.g. *"aimed at \`minsky-mcp\`, computed by
\`findAffectedServices\`"* or *"aimed at \`cockpit\`, inferred from its two importers; no attribution
function found"*. mt#5002's entry named neither, which is what let a reproduction against the
wrong service read as a reproduction of the cause.

**Rigor-theater callout.** A confident "Diagnosis (definitive — reproduced)" section is exactly the
shape that invites inheritance without re-verification. Treat a spec's own diagnosis as a HYPOTHESIS
to reproduce, not a settled premise — and note that **a diagnosis you authored MINUTES ago in this
same pass is the hardest case, not the safest one.** Per mem#736, self-authorship is an AGGRAVATING
factor: what you retain is the intent that produced the claim, while the divergence lives in the
specifics. An inherited diagnosis at least arrives looking like someone else's assertion; your own
arrives already believed.

**Disambiguation from adjacent gates.** Gate (m) verifies a spec's cited MEMORY/RULE/DOC claim
against its source; gate (o) verifies a spec's asserted RUNTIME-BEHAVIOR claim against the live
system. Premise-audit check (i) asks whether the parent investigation leaves premises open; gate (o)
is the stronger, action-forcing requirement to REPRODUCE a runtime claim before building on it.
Both gates carry a SUBJECT step at step 4 (mt#4918): (m) asks what question the cited TEXT was
written to answer, (o) asks which ENTITY the PROBE was aimed at — the same axis over two evidence
kinds, and one that neither gate's earlier steps reach, which is why it was missing from both.

**Originating incident for the AUTHORED half — mt#4407 (2026-08-25).** A pass falsified the spec's
inherited premise with real measurements (a dedup mechanism the spec called unbuilt had shipped
three weeks earlier; its hit rate was 5-9% across every denominator tried), then authored a cause:
*the two guards hash different derivations of the last assistant message.* One paragraph labelled it
"Localized, not yet proven — this is the implementation's first question." The \`## Scope\`, written
minutes later, committed to *"sourcing the sibling's key text from ADR-031's recorded
\`last_assistant_message\`"*, and gate (p)'s verdict recorded "EXTEND — the repair applies ADR-031's
own sub-operation (2)." The task went READY on that basis. At implementation the cause was false —
reconstructing the turn from real transcripts reproduced the other guard's key **exactly, 6 of 6** —
and two further hypotheses fell the same way. Gate (o) had reported a pass, correctly by its own
text, because the claim it was pointed at WAS reproduced. **Recurrence-after-DONE against mt#2964**,
whose restore was faithful to what mt#2445 deleted; the authored half was never in scope either
time, because the gate was built twice from inherited-claim incidents and its text encodes that
origin. Note the eventual toll on that one task: **five causal hypotheses, four dead**, and a fix
proposed on an untested mechanism twice.

Cross-references: mt#2091 / PR #1272 (original gate); mt#2083 (originating incident); mt#2445 (the
letter-(l) reuse that clobbered it); mt#2958 (the recurrence that surfaced the loss); mt#2964 (this
restore + the append-only convention above); **mt#4548** (this authored-claim amendment); **mt#4407**
(its originating incident); memories \`d77d2bd4\` (problem-statement verification), \`dc9f7ad8\` (the
mt#2958 retro),  \`8814a2e1\` (verify diagnostic
tools before building theories), **mem#1253** (the bridge memory this amendment retires to
historical record), **mem#736** (self-authorship is an aggravating factor). Sibling surfaces:
**mt#4241** (the \`code-mechanism-assertion\` detector's \`write-echo-backed\` leg suppressing a claim
the agent just wrote) and **mt#4301** (mechanizing \`/create-task\` §2c's causal-claim check at
\`tasks_create\`) — same root, different surfaces. The narrower mechanizable slice of THIS gate — a
hedge marker whose Scope names a derived fix — belongs to **mt#2755**, and must be added only AFTER
this amendment, so what gets mechanized is the corrected gate rather than the inherited-only scope.

#### Gate criterion (p) — First-party decision-record check

When the spec proposes or changes a **mechanism, architecture, substrate, policy, or detection
approach** — anything where "how should this work?" is the question — the agent must search the
accepted decision records — BOTH corpora: \`docs/architecture/adr-*.md\` in-repo AND the Notion RFC
corpus (mt#4244) — for one that governs the choice,
cite it, and state match / extend / deviate BEFORE the mechanism is encoded and the task passes to
READY. The accepted record is the DEFAULT; the spec justifies DEPARTING from it, not following it.

Rationale: every other outward-facing gate in this battery points at a THIRD PARTY. Gate (k)
verifies a NEW third-party dependency at adoption time; gate (l)'s three trigger sub-cases are all
third-party (a CI/CD security surface, a mechanism on a third-party's internals, how-to-use a named
third-party tool); gate (m) verifies a cited claim against its source, but only fires when a
citation already exists. So on a purely in-repo mechanism change, an agent walking the battery
HONESTLY records "(l) No third-party-system decision designed — criterion passes" and moves on.
**That PASS is correct per the gate's text, and the outcome can still be wrong** — the signature of
a coverage gap rather than a discipline failure, which is why "try harder" does not fix it. The
asymmetry is historical, not principled: every incident that produced gates (k) and (l) happened to
involve a third-party system. Minsky now carries 30+ accepted ADRs, and a spec can contradict one
exactly the way it can contradict a vendor doc.

**Originating incident — mt#3341 (2026-07-30).** The spec proposed fixing a detector recall miss by
widening a regex corpus. ADR-024 (\`docs/architecture/adr-024-detection-mechanism-ladder-for-guidance-hooks.md\`,
Accepted 2026-06-25) governs precisely that decision: a three-rung ladder for that detector family
assigning recall/paraphrase misses to Rung 2 (embedding). ADR-024 §Context names the proposed fix as
the anti-pattern it exists to end — "each miss has historically been answered by adding another
regex family (R1 → R5) — an arms race" — and its §(d) requires divergent detector tasks to
"coordinate with the phases, not proceed independently." The spec cited neither ADR-024, nor mt#2263
(its RFC), nor mt#2366. It passed the full battery, including a correct "(l) passes," and the
planning agent then presented a mechanism decision menu whose option set omitted the rung the ADR
assigns. The principal caught it by asking "why are we still using regex?"

**Trigger condition.** Fires when the spec proposes or changes a mechanism, architecture, substrate,
policy, or detection approach — including a new module/abstraction, a change to how an existing
mechanism decides something, or a menu of mechanism options presented for a decision. If the spec
proposes no such decision — a pure bugfix, a refactor that preserves the mechanism, a docs edit, a
findings-shaped \`state-ops\` audit — the criterion passes automatically. State that explicitly:
"(p) No mechanism/architecture/policy decision proposed — criterion passes."

**Required when triggered:**

1. **Search** — three cheap passes: (a) grep the ADR corpus for the
   file paths named in the spec's \`## Scope\`; (b) grep the in-scope source files for \`ADR-\`
   references; (c) search the **Notion RFC corpus** —
   \`mcp__plugin_Notion_notion__notion-search\` with the decision's subject terms, scoped to the
   Minsky home page (\`page_url: "33a937f0-3cb4-8197-a93e-cd4a98a94261"\`, the parent
   \`/draft-rfc\` publishes under) — and **traverse what you find**.

   **Pass (c) is not optional garnish, and this gate shipped without it (mt#4244).** Minsky's
   accepted decision records are SPLIT across two corpora by policy: \`documentation-taxonomy.mdc\`
   routes ADRs to \`docs/architecture/\` and RFCs to Notion, and \`/draft-rfc\` publishes them there
   under the Minsky home page. Passes (a) and (b) are both in-repo, so for the first year of this
   gate's life an agent could run it honestly, record a correct PASS, and never have been able to
   see half of what the gate is named for. That is a corpus gap, not a diligence gap — "search
   harder" does not reach a page that is not on disk.

   Originating incident (2026-08-17, mt#4239): a spec added a per-installation declaration of
   which MCP servers a driven agent gets. Gate (p) ran, found ADR-038, and correctly recorded
   "extend, not deviate." What neither in-repo pass could reach was **RFC 390937f0**
   (\`Capability-escalation loop\`, **Accepted** 2026-07-01), whose Piece C1 is a
   "lightweight, session-config declaration" of an agent's capability set — the same subject, one
   granularity over. The design collision surfaced only when the principal asked whether the
   shipped shape was right.

   **If the Notion plugin is unavailable** (a headless or cron run, or the plugin is not
   connected), record the pass as \`UNAVAILABLE\` with that reason — do NOT record a clean gate
   pass. A corpus you could not search and a corpus you searched and found empty are different
   findings, and only one of them licenses "no accepted record governs this."
2. **Cite** — name the governing ADR **or RFC** in the spec, or state explicitly that all three
   passes ran and no accepted record governs the decision. "No accepted record governs this" is a
   PASSING answer only when the search is recorded; an unrecorded absence is not a search.

   **Record which passes actually ran.** If pass (c) was skipped or unavailable, say so — do not
   write "searched the decision records" and leave the reader to assume all three. An overstated
   search record is worse than an honestly narrow one, because the next reader inherits it as
   settled and has no reason to look again.
3. **Match / extend / deviate** — state which, with justification for any deviation.
4. **Phase placement** — if the ADR names a phase or task structure, state which phase this task
   belongs to, and whether it coordinates with the other phases or proceeds independently.

**A reference already in context still has to be traversed.** In mt#3341 the pointer was not merely
findable — \`.minsky/hooks/retrospective-trigger-scanner.ts\` cites ADR-024 by name, in a file the
planning agent had read end to end. Better retrieval would not have helped; the missing step was
FOLLOWING an ADR reference once seen. Step (1)(b) exists for exactly that failure: seeing \`ADR-\` in
an in-scope file obliges you to open it, not to note that it exists.

**Disambiguation from adjacent gates.** Gate (l) checks an authoritative THIRD-PARTY source (vendor
docs, community practice) and auto-passes on a purely in-repo change — this gate covers the
first-party half that auto-pass leaves open. Gate (m) verifies a citation that is ALREADY present
against its source; gate (p) fires when NO citation exists and asks whether one should. The closest
sibling is premise-audit sub-check (iv)'s architecture-consistency question ("which existing pattern
does this extend?"), but that asks about code-level patterns and interfaces — a spec can correctly
name the pattern it extends and still contradict the accepted record that governs the mechanism.

**Counter-case (no over-fire).** A change with no mechanism decision passes automatically with the
explicit sentence above. An ADR found but genuinely out of scope is also a pass — record which ADR
was considered and why it does not govern (e.g. ADR-024's ladder scopes itself to \`UserPromptSubmit\`
guidance hooks matching trigger phrases in the agent's own output, so it does not govern a static
cross-reference check over task specs). The judgment half — "does this ADR actually govern this
decision?" — is not statically decidable, which is why this criterion is prose and its deterministic
slice (nominating candidate ADRs) is enqueued separately.

Cross-references: mt#3409 (this gate); mt#3341 (originating incident, CLOSED — subsumed into
mt#3408); \`docs/architecture/adr-024-detection-mechanism-ladder-for-guidance-hooks.md\`; memory
\`aa11b423\` (mem#776), the bridge memory this gate formalizes, now history; mem#268 (the INVERSE failure: an ADR found and mapped
wrong by surface rather than semantics); \`decision-defaults.mdc §Strategic frame\` (closest existing
guidance — but it targets named concepts and frames, not accepted decision records, and it is not a
gate). Mechanization: mt#2755 carries this criterion's deterministic slice — for each file path in a
spec's \`## Scope\`, grep \`docs/architecture/*.md\`; if an ADR references that path and the spec cites
no ADR, flag it. That grep only NOMINATES candidates; the governance judgment stays here.
**Its corpus must match pass (c)'s (mt#4244):** the nominator is specced against the ADR corpus
alone (ADR-042's (p) row, mt#4172), which would mechanize the very blind spot this gate just
closed. A grep cannot reach Notion, so the deterministic slice covers one corpus and the prose
covers both — state which corpus a nominator's silence is evidence about, rather than reading it
as "no record governs this."

`;
