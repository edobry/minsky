/**
 * Step 3 of /plan-task: the PLANNING -> READY gate battery.
 *
 * The append-only lettered criteria (a)..(p). tests/domain/plan-task-gate-letters.test.ts parses
 * the gate-criterion headings out of the COMPOSED content, so the letters remain one manifest
 * regardless of which module carries them.
 *
 * Extracted from skill.ts by mt#4698; the fragments are concatenated back in source order.
 */
export const GATE_BATTERY = `### Step 3: Run the PLANNING → READY gate check

Evaluate every criterion, in order. A single **fail** halts promotion to READY; Step 4 says who
settles it. When a criterion passes because it does not apply, state that with the sentence it gives.

- **\`## Scope\` names no paths** where a gate needs them: use those named elsewhere in the spec, else
  search by subject and record that.
- **Options are still open:** judge (l), (n) and (p) for the one you recommend. The re-run after the
  decision judges the chosen one.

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

List them explicitly. They must be answered before READY. A criterion that has this task decide
something is work, not an open question, unless the rest cannot start without the answer or a
reserved category covers it (Step 4).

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
all three checks below; a search this pass already made with the same words and flags counts. **Any
hit is a blocking gap** until settled; do NOT promote to READY before then. Record it with the
task/PR IDs and the specific overlap (file, phrase, or sibling). If no check hits, this criterion
passes.

Settle a hit yourself and write the choice into the spec. To coordinate, reframe scope, or proceed on
the non-overlapping surface settles it; to wait leaves the gap open until the other work lands. To
proceed, first cut \`In scope\` to the clear files and say where the rest goes; to coordinate, write
who does what first. "They go first" is waiting: then the gap stays open. If another actor holds this
same task, surface it to the principal. Otherwise ask only when a reserved category applies.

**Record in the gap report which in-scope files the collision leaves CLEAR (mt#4184)**, from the
file list you read in check 1. Do not halt the whole task on a partial overlap.

1. **Path/file-collision check**, for each file/path in the spec's \`## Scope\` → \`In scope\`:

   - **Open PRs.** Call \`mcp__minsky__changeset_list\` with \`status: "open"\` and \`summary: true\`,
     and inspect titles/branches. **If the result has \`truncated: true\`, STOP: the sweep is
     incomplete.** Do not pass this check on it; report that the open-PR sweep could not be
     completed. Titles are a CANDIDATE FILTER only: a candidate names a file, subsystem or task that
     this spec names. For any candidate you would act on, call \`mcp__github__pull_request_read\` with
     \`method: "get_files"\` to read the PR's actual changed-file list; reserve \`get_diff\` for when the
     hunks themselves matter.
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
   - Surface any open PR of a related task: check 1's list has it, with the task's id in the title
     or branch.
   - **Reconcile before READY** every flagged title-overlap or already-shipped sibling: subsume
     (same outcome and one task is a subset of the other: close one, absorb its constraints),
     coordinate (same outcome but independent work), supersede, or confirm-orthogonal (state
     explicitly why the scopes don't actually overlap).

\`parallel-work-guard.ts\` looks again: at \`tasks_create\` for children filed since, at \`session_start\`
for shared files that no PR title showed (within a time limit).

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
- making a command/tool parameter REQUIRED, adding a new required one (mt#3969), or removing one,
  optional ones too, even when no function signature changed and nothing was renamed

If none apply, state: "(h) No contract modification — criterion passes." For a **state-ops** task
(mt#455) report **N/A**; if a "state-ops" spec DOES describe contract changes, that is a
kind-misclassification gap: surface it and recommend \`kind: "implementation"\`.

**Check steps:**

1. Identify the specific artifact(s) being changed (names, paths, key names).
2. For each, find EVERY row of this table that applies. **Code folders** are \`src/\`, \`packages/\`,
   \`tests/\`, \`services/\`, \`scripts/\`, \`.minsky/hooks/\` and \`.github/\`:

   | Change type | Consumers to enumerate |
   | --- | --- |
   | Function / type signature | All call sites and imports in the code folders |
   | Skill text / command name | All skill files under \`.claude/skills/\` and \`.claude/agents/\`, all \`CLAUDE.md\` sections that reference the skill/command by name |
   | Env-var rename | All reads in the code folders, all mentions in \`docs/\`, **and** deployed-environment artifacts (step 4) |
   | Config key / schema field | The same as for an env var |
   | Command / tool parameter | Every INVOCATION of the command: its adapter tests (the \`*.test.ts\` beside the command), skill, rule and \`docs/\` text that shows a call, and the generated CLI/MCP surface (\`src/generated/completion-manifest.json\`) |

3. **Take the UNION of every row that applies; never pick one (mt#4265).** Row membership follows
   the artifact's EXPOSURE, not how the change is DECLARED. Ask what the artifact is READ THROUGH (a
   route's response body, a golden contract fixture (\`contract/*.json\`), a generated manifest, a
   config file, a command's params map) and take every row that answer reaches. Example: a field
   added to a TypeScript union that \`GET /api/health\` serializes is declared as a type, whose row
   has no \`docs/\`; it is also a response schema, so \`Config key / schema field\` applies too, and the
   union reaches the page in \`docs/\` that listed the fields.
4. For env-var and config-key changes, check each of these three deployed-environment locations. For
   each, the SPEC must either enumerate the consumers or state "no consumers in this category":
   - **Railway service env vars**: any Railway service that sets or reads the variable (declared in
     \`infra/index.ts\` and the Railway dashboard, and \`railway.json\` / \`railway.toml\` if present)
   - **CI/CD env declarations**: \`.github/workflows/*.yml\` files that set the variable via \`env:\`
     blocks or \`secrets:\` references
   - **In-tree service configs**: \`services/*/deploy.config.ts\` and any other service-config file in
     \`services/\` that references the key
5. For a command or tool parameter, enumerate by INVOCATION: who calls this command? A grep for the
   function behind it finds nothing, because callers go through the shared registry. A grep for
   reads of a newly required parameter finds nothing either: a caller breaks by **omitting** it.
6. Verify that the \`In scope\` list covers every consumer class in the union, and that the audit NAMES
   every row it unioned. A missing consumer class is a blocking gap.

"Sole consumer is X" does not satisfy this criterion without a verified sweep of the consumer
classes.

#### Gate criterion (j) — Premise label verification

When the spec or an amendment applies a categorization label that determines policy treatment,
produce the four steps below BEFORE the label is applied (mt#1820). Without that output the spec
fails gate (j).

1. **Cite the rule** that defines the label. Examples: "source-of-truth state" is defined here as
   places that hold authoritative product data the system owns, not derived analytics or
   observability; \`docs/rules-rationale/principal-context.md\` for "auxiliary capability"; the
   \`progressive-adoption-model\` memory for "tier N".
2. **Quote the definition verbatim**, not paraphrased: copy the exact language from the cited rule
   into the gate output.
3. **Map the artifact's properties to the definition's criteria**, one-to-one: what the criteria
   say, and what the artifact actually has. Identify any criterion it does not satisfy.
4. **State the verdict:** "criteria met" / "criteria not met" / "criteria ambiguous". If not met, do
   not apply the label or the policy treatment it implies. If ambiguous, file an Ask rather than
   applying the label.

If the mapping in step 3 cannot be cleanly produced, the label is suspect: a blocking gap, and yours
to settle, unless what the label decides falls in a reserved category (Step 4). Use a label that
passes these steps, or retire the categorization; its policy treatment goes with it. A mapping that
can be argued both ways is "ambiguous".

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
| License | \`gh api repos/<owner>/<repo>\` → \`.license.spdx_id\` | \`NOASSERTION\` (GitHub's "Other"), \`null\` (no license), any \`GPL-*\` (such as \`GPL-3.0\`), any \`AGPL-*\`; case-sensitive, as returned by \`gh api\`. Allowed: \`MIT\`, \`Apache-2.0\`, \`BSD-*\`, \`ISC\`, and also \`LGPL-*\` and \`MPL-2.0\` (weak-copyleft, commercial-compatible per project policy). Block until explicit acknowledgment from user. |
| Maintenance | Same API response: \`archived\`, \`created_at\`, \`pushed_at\`, \`stargazers_count\`, \`forks_count\`, \`open_issues_count\` | \`archived==true\` OR (\`created_at == pushed_at\` AND \`stargazers_count < 10\`), the sign of an abandoned single-day project |
| Install path | Probe the registry: \`pip index versions <name>\` for Python; \`npm view <name> version\` for Node; \`cargo search <name>\` for Rust | 404 / no result, unless the spec provides the correct alternative install path (e.g., \`git clone && pip install -e .\`) |
| Canonical URL | HTTP 2xx or 3xx (following redirects) on the spec's stated URL AND on any HTTP(S) URL found inside the upstream's own README. 401/403 is inconclusive: proceed but flag for manual review. SSH clone URLs (e.g., \`git@github.com:owner/repo.git\`) and \`git://\` URLs are excluded, and finding them in the README is fine; if the README's only canonical URL is one of those, verify by other means that the repo exists before giving a verdict. | Spec URL and upstream README URL disagree, OR a non-auth 4xx or a 5xx on any of these URLs |

Run the registry probes and HTTP checks with \`Bash\` or equivalent shell access. Any check that hits
a block condition is a blocking gap: name the check and the specific finding (e.g., "License:
PROPRIETARY").

**Record** the findings in the spec under \`## Context\` as \`Third-party dependency: <name>\`: the
\`spdx_id\`; whether \`archived\`, and whether \`created_at\` equals \`pushed_at\`; the registry probe
result (HTTP status or package version); whether the spec URL and the upstream README URL agree.

#### Gate criterion (l) — Authoritative-source check for third-party-system decisions

When the spec or plan-decision **designs a mechanism on, or recommends how to use, a third-party
system that has authoritative documentation on the decision, or changes a CI/CD security surface or
permission, in this repository too, or designs a new mechanism of our own for a problem others have
met**, the spec must carry all three of the following BEFORE the
mechanism is encoded and the task passes to READY (mt#2445):

1. **Search**: at least one vendor-docs or community-practice search for the canonical pattern.
   For sub-case 1 vendor docs do not suffice: search community practice AND the security
   implications of the approach.
2. **Cite**: at least one authoritative citation (vendor docs, the project's own widely-adopted
   reference, or security-lab guidance). For sub-case 1 the canonical bot-commit-workflow reference
   is peter-evans/create-pull-request (as of 2026-05-24). For sub-case 4 a named pattern, a widely
   used tool or a write-up by people who ran into the same problem counts; so does **"searched,
   nothing found"**, but only with the queries written beside it.
3. **Match / extend / deviate**: an explicit statement of which it is relative to the
   vendor-canonical pattern. The documented pattern is the default; justify any DEVIATION from it.

**Trigger condition.** The spec or plan-decision does any of:

- **(sub-case 1 — security surface)** changes a CI/CD security surface: workflow trigger events,
  token scopes, secrets-exposure models, permission boundaries, credential flows, or authentication
  mechanisms (\`decision-defaults.mdc\`, "Security-surface"). It fires for purely in-repo changes too,
  such as a check on who may merge.
- **(sub-case 2 — mechanism on third-party internals)** designs a mechanism that operates on or
  extends a third-party system's internals or workflows: migration ledgers, ORM/CLI workflows, API
  semantics, build tooling, connection-pooler behavior, etc.
- **(sub-case 3 — how-to-use a named tool with official docs)** recommends HOW to use a specific
  named third-party tool/framework on a decision that tool has authoritative documentation about.
- **(sub-case 4 — a new mechanism of our own)** designs something NEW that we would build and keep:
  a guard, a detector, a sweeper, a queue, a lock, a protocol, a file format, a way to coordinate
  agents or processes. It fires even when no third-party system is named, because that is when
  nobody looks: the problem is rarely ours alone, and the first design that comes to mind is rarely
  the one others settled on. **Search for how others solve the SAME PROBLEM before the design is
  written**, by the problem's general name and not by our words for it. Then say whether the plan
  takes their solution, adapts it, or departs from it and why. A change inside a mechanism we
  already have does not fire it.

If none apply (a refactor, a logic fix, a docs edit; or a design where no authoritative tool-specific
source exists and nothing new is built), state: "(l) No third-party-system decision and no new
mechanism designed — criterion passes."

**A tradeoff table is not a source.** First-principles design from knowing HOW a tool works
internally, or a polished options table, does not replace reading what its documentation says about
the INTENDED workflow. A table with no authoritative citation, on a decision a named tool documents,
is a red flag in your own output, above all in sub-case 3. Also check the current repo state against
the recommended pattern: you may already be doing it.

Gate (k) checks a NEW dependency when it is ADOPTED; this gate covers designing on, or using, one
already known. Choosing WHICH tool is \`/declare-framework\`; this gate covers how to use it. The
implement-time sibling is \`/implement-task\` §7 item 6. Sub-case 4 asks about OTHER people's
solutions; our own accepted records are gate (p), and a new mechanism usually owes both.

#### Gate criterion (m) — Factual-claim citation verification

When the spec or an amendment **cites a memory ID, rule section, or doc passage** AND uses that
citation to justify a **structural choice** (substrate, capability, abstraction boundary, "new vs
extended pattern"), produce the five steps below, **quote → map → scope-check → subject-check →
verdict**, BEFORE the structural choice is encoded (memory \`de54bd12\`). A comment in source code
and a task's recorded outcome count as doc passages, and a limit or timeout derived from one counts
as a structural choice. Without that output the spec fails gate (m). If no cited claim drives a
structural choice, state: "(m) No cited factual claim drives a structural choice — criterion passes."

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
   supported, do not encode the structural choice; surface the gap. Then re-frame the choice to match
   the source, or cite one that supports it. File an Ask if the source itself is unclear.

Gate (j) verifies a _label_ against its defining rule; this gate verifies a _factual claim_ against
its cited source. Steps that share a name are NOT the same checks, so name the gate when citing one.

#### Gate criterion (n) — External-system integration provisioning enumeration

When the task introduces a **new external-system integration**, the spec must (a) enumerate the
required external provisioning and (b) show for each item that it is provisioned, has its own task,
or is set up by this task (below), before the task can be READY (mt#2740). CI and a healthy deploy
cannot show a missing permission or credential: the feature deploys cleanly and does nothing.

**Trigger condition.** The spec describes any of:

- a new GitHub App permission or API scope the integration did not previously require (e.g.
  \`checks:write\`, \`contents:write\`, a new webhook event subscription)
- a new outbound API host or endpoint that requires a credential, token, or API key not already
  configured (a new \`octokit.rest.*\` call class requiring a scope the App doesn't hold, a new
  third-party API integration, a new outbound \`fetch\` target requiring auth)
- a new webhook subscription: registering to receive a new webhook event type, or exposing a new
  webhook-receiving endpoint that a third party must be configured to call
- a new public host of our own that needs an account, deploy token or DNS record not already set up

If none apply (a refactor, a logic fix, a change to an EXISTING already-provisioned integration),
state: "(n) No new external-system integration — criterion passes."

**How to recognize one.** Look for these by hand in what the spec plans; no detector does it. They
are a starting point, not the full list:

- a new \`octokit.rest.<resource>.<method>\` call whose GitHub REST scope isn't already held by the
  calling App/token (cross-check the App's current permission set, e.g. its manifest or settings
  page)
- a new outbound \`fetch(...)\` / HTTP client call whose target host doesn't appear in any existing
  outbound-call site in the codebase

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
   - **Set up by this task itself**: the setup comes first in the Scope, and an acceptance test calls
     the real thing.
   - **None of these**: a blocking gap. The spec must add one of them before READY.
3. **Record it** in the spec's \`## Scope\` → \`In scope\` section or a dedicated
   \`## External preconditions\` subsection.

The deploy-surface merge gate asks "can this deploy CRASH?"; this gate asks "will the deployed
feature actually WORK?". A change can trip one, both, or neither. The live exercise after the deploy
is \`/implement-task\` §7a/§10.

Before speccing a mechanical backstop for any gate, read ADR-042 (status "Proposed"; mt#2755's
children implement it).

#### Gate criterion (o) — Problem-statement verification

When the spec, or a plan-decision, asserts a **causal claim about runtime behavior** ("X fails
because Y"), verify that the problem actually occurs as described BEFORE designing or accepting a
fix (mt#2964). Reading that the code COULD fail this way is not verification. Reproduce the asserted failure
against the real system (run the failing command, read the live health/log signal, trace the actual
event sequence) and record the observed evidence in the spec's \`## Context\` or a \`## Diagnosis\`
section.

**The claim has TWO sources and both are in scope (mt#4548):**

- **INHERITED** — the claim the spec ARRIVED with. Treat a spec's own diagnosis as a HYPOTHESIS,
  above all a confident "Diagnosis (definitive — reproduced)".
- **AUTHORED** — a claim this pass writes ITSELF, most often after falsifying the inherited one.
  Falsifying an inherited diagnosis does not license the replacement you put in its place. A
  diagnosis you wrote minutes ago is the hardest case, not the safest one (mem#736).

**Trigger condition.** The spec makes a causal/behavioral claim about runtime: "X
fails/throws/crashes/times out because Y", "the parser doesn't handle Q", "users see Y when Z", "the
config doesn't support W", "the mechanism degrades under V", or any "reproduced" / "definitive
diagnosis" claim whose evidence is a SIMULATION, not an observation of the actual failing context.

If the spec makes no runtime causal claim AND the pass authors none (a pure refactor, a docs edit, a
greenfield feature with no "X is broken" premise), state: "(o) No runtime causal claim to verify —
criterion passes." A pass that reproduces an inherited claim and proposes a fix for THAT cause also
passes. The gate asks more only where a cause is relied on WITHOUT having been reproduced; it is not
a license to object to every plan (ADR-032).

**Steps:**

1. **Identify the cheapest falsifier**: the single command / query / log read that, if the claim
   were false, would show it.
2. **Run it against the ACTUAL failing context**, not a simulation. A simulation
   (\`env PATH=... cmd\`) proves a CONDITIONAL ("IF the PATH lacks X THEN it fails"), NOT the
   ANTECEDENT ("the hook's PATH lacks X"). A "reproduced (definitive)" claim whose repro is a
   conditional is not verified. If the real run would do harm (a merge, a deletion, a message), run
   the real code on made-up input, but only where a dry run or stub stops it before the act. Show
   separately that such input can occur, and record what stays unproven. The gate passes for what was
   shown; the Scope may not rest on the rest.
3. **When the falsifier is a QUERY, scope it to the population the CLAIM is about** (mem#1105).
   **Before summarizing over a window, bucket the events by sub-interval (day, or hour for a short
   window) and read the per-bucket counts.** No statistical test is needed: look for a large share
   of the events in a small share of the window. If they cluster, split at the cluster and report
   per regime. A pooled statistic that spans a regime boundary is reported as such or not at all.
4. **When the claim names an ENTITY** (a service, queue, consumer, owner, table, or process), **the
   falsifier's SUBJECT is that entity** (mem#1381). Write down (a) the entity the probe was aimed at,
   and (b) how it was established: COMPUTED by a function the system exports for that attribution, or
   HAND-PICKED from your reading of "who consumes this?".
   - **If the system exports a function that computes entities of that type, run it and compare
     before accepting any reproduction.** The tell is a module the spec already cites by path, with
     an export whose return type names the thing you are about to guess. A mismatch is \`cause NOT
     reproduced\`, whatever the probe against the hand-picked entity returned.
   - A membership check is not attribution: \`isX(file) → true\` says the file is in the set, not
     which member it maps to.
   - No such function → record "entity inferred" and prefer a falsifier that does not depend on the
     guess.
5. **Record the observed result** (pass/fail, exit code, the live signal) as the evidence the fix
   rests on. If the observed behavior contradicts the claim, the problem statement is wrong: surface
   the gap and re-scope BEFORE designing a fix. If only a claim about its extent or limits is wrong,
   correct that and re-check the Scope; the problem statement stands.

**Discharging an AUTHORED claim: pick one, and it cannot be neither.**

1. **Run the cause's own falsifier in this pass**, by steps 1-5. Then the Scope may name a specific
   fix.
2. **Write the Scope to FINDING the cause, not to a named fix**, when the falsifier is implementation
   work: "identify the divergence", not "source the key from X".

Labelling the cause unproven AND writing the Scope to a fix derived from it is the failure mode, not
a compromise. So before promoting to READY, grep your own draft for a hedge (\`not yet proven\`,
\`unverified\`, \`hypothesis\`, \`localized\`, \`the implementation's first question\`) and read what
\`## Scope\`, \`## Success Criteria\`, and every other gate's verdict commit to. **A cause hedged in one
section and relied on in another is a gate-(o) failure.**

**How to record it.** The entry must say WHICH claim was reproduced, the symptom or the cause, and
must not report the first as though it covered the second: measuring a defect's RATE reproduces the
symptom; measuring WHY reproduces the cause. It must also say WHICH ENTITY the falsifier was aimed at
and how that entity was established. Two examples, from different cases: *"symptom reproduced (5-9%
hit rate, live logs); cause AUTHORED this pass and NOT reproduced — Scope written to finding it"*,
and *"aimed at \`minsky-mcp\`, computed by \`findAffectedServices\`"*.

Gate (m) checks a cited MEMORY/RULE/DOC claim against its source; this gate checks a RUNTIME claim
against the live system. Premise check (i) asks whether premises were left open; this gate requires
you to REPRODUCE the claim before building on it.

#### Gate criterion (p) — First-party decision-record check

When the spec proposes or changes a **mechanism, architecture, substrate, policy, or detection
approach**, the agent must search the accepted decision records — BOTH corpora:
\`docs/architecture/adr-*.md\` in-repo AND the Notion RFC corpus — for one that governs the choice,
cite it, and state match / extend / deviate BEFORE the mechanism is encoded and the task passes to
READY (mt#3409, mt#4244). The accepted record is the DEFAULT; the spec justifies DEPARTING from it, not
following it.

**Trigger condition.** Any question of "how should this work?": a new module/abstraction, a change to
how an existing mechanism decides something, or a menu of mechanism options presented for a decision.
If the spec proposes no such decision (a pure bugfix, a refactor that preserves the mechanism, a docs
edit, a findings-shaped \`state-ops\` audit), state: "(p) No mechanism/architecture/policy decision
proposed — criterion passes."

1. **Search**, in three passes, and traverse what you find:
   - (a) grep the ADR corpus for the file paths named in the spec's \`## Scope\`;
   - (b) grep the in-scope source files for \`ADR-\` references. Seeing one obliges you to open that
     ADR, not to note that it exists;
   - (c) search the **Notion RFC corpus**: \`mcp__plugin_Notion_notion__notion-search\` with the
     decision's subject terms, scoped to the Minsky home page
     (\`page_url: "33a937f0-3cb4-8197-a93e-cd4a98a94261"\`, the parent \`/draft-rfc\` publishes under).
     **If the Notion plugin is unavailable** (a headless or cron run, or not connected), record the
     pass as \`UNAVAILABLE\` with that reason. Do NOT record a clean gate pass.
2. **Cite** the governing ADR **or RFC** in the spec, or state explicitly that all three passes ran
   and no accepted record governs the decision. That is a PASSING answer only when the search is
   recorded. **Record which passes actually ran**; if pass (c) was skipped or unavailable, say so.
3. **Match / extend / deviate**: state which, with justification for any deviation.
4. **Phase placement**: if the ADR names a phase or task structure, state which phase this task
   belongs to, and whether it coordinates with the other phases or proceeds independently.

An ADR found but genuinely out of scope is also a pass: record which ADR was considered and why it
does not govern.

Gate (l) covers THIRD-PARTY sources and CI/CD security surfaces; gate (m) checks a citation that is
ALREADY there; this gate fires when there is none and asks whether there should be. Naming
the pattern a spec extends (premise check (iv)) does not replace it: the spec can still contradict
the record that governs the mechanism.

No automatic check nominates ADRs yet. The one planned (mt#4172) would cover only the in-repo corpus,
so its silence would not be evidence about Notion.

`;
