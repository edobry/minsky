import { defineSkill } from "../../../packages/domain/src/definitions/factories";

export default defineSkill({
  name: "merge-coordination",
  description:
    "Main-agent skill for coordinating the merge of a PR after the canonical `minsky-reviewer[bot]` review. Covers: gathering bot review status, running the local smoke test, reading posted review prose before retriggering, diagnosing reviewer-bot silence, and handling a reviewer that does not converge.",
  userInvocable: true,
  content: `
# Merge Coordination Skill

Coordinate the merge of a PR after the \`minsky-reviewer[bot]\` posts its review.

## Arguments

The argument is a task ID (e.g., \`/merge-coordination mt#328\`) or a GitHub PR URL. The bot reviews automatically; this skill is invoked when you need to check merge status, or diagnose silence.

## Process

### 0. Load the merge toolset bundle (mt#2822)

Check first whether \`/implement-task\`'s Step 0b bundle already ran this conversation — its
19-tool bundle already covers \`tasks_spec_get\`, \`session_pr_wait-for-review\`,
\`session_pr_checks\`, \`forge_check_runs_list\`, \`session_pr_get\`, \`session_pr_merge\`, and
\`session_commit\`. Re-requesting an already-loaded tool via \`ToolSearch\` is harmless (the
harness dedupes), but the two call shapes below keep each entry point requesting only what it
actually still needs, so this step's own baseline-count evidence isn't diluted by counting
redundant re-selects as if they were new discovery:

**Chain-walked from \`/implement-task\` this conversation** — only 2 tools are genuinely new:

\`\`\`
ToolSearch(query: "select:mcp__minsky__session_pr_review_context,mcp__minsky__reviewer_retrigger", max_results: 10)
\`\`\`

**Invoked standalone** (this skill entered directly, no prior \`/implement-task\` bundle this
conversation) — load the full merge-coordination subset in one call:

\`\`\`
ToolSearch(query: "select:mcp__minsky__session_pr_review_context,mcp__minsky__tasks_spec_get,mcp__minsky__session_pr_wait-for-review,mcp__minsky__session_pr_checks,mcp__minsky__forge_check_runs_list,mcp__minsky__session_pr_get,mcp__minsky__session_pr_merge,mcp__minsky__session_commit,mcp__minsky__reviewer_retrigger", max_results: 15)
\`\`\`

### 1. Gather context

Use \`mcp__minsky__session_pr_review_context\` with the task ID or session ID to fetch all review data in a single call. This returns PR metadata, CI check runs, the raw diff, the task spec, and existing review threads with resolved/outdated state.

If the session tool fails (e.g., no session exists for this PR), fall back to fetching in parallel:

- PR metadata: \`mcp__github__pull_request_read\` with \`method: "get"\`
- CI status: \`mcp__github__pull_request_read\` with \`method: "get_check_runs"\`
- Bot review status: \`mcp__github__pull_request_read\` with \`method: "get_reviews"\` — look for a review by \`minsky-reviewer[bot]\`

The goal of this step is to surface: (a) whether the bot has posted a review, (b) the review state (APPROVED, CHANGES_REQUESTED, COMMENT), (c) whether CI is green, and (d) whether any BLOCKING findings remain open.

**Status is not content.** The reads above are for reviewing a PR. Waiting for its state to change is a different job and reads status only. First check whether someone already owns notifying you, and if so arm nothing. Otherwise wait with \`session_pr_wait-for-review\` (review) or \`session_pr_checks\` with \`wait: true\` (CI); for a one-off look use \`session_pr_get\` without \`reviews\` or \`content\`. Keep diff and comment reads for explicit content review. Filtering a downloaded result (\`jq\`, a local projection) does not reduce what was fetched. What each call requests: \`docs/rules-rationale/work-completion.md §External self-resolving waits\`.

To wait for a pull request review, use \`session_pr_drive\` or \`session_pr_wait-for-review\`; a supervising chat that must not hold its turn starts the returned \`waitCommand\` once with \`run_in_background: true\`; a fixed sleep is only for what has no wait tool.

### 2. Identify the task

Extract the task ID from the PR title or branch name (e.g., \`mt#671\` from \`task/mt-671\`). If the task spec was not already returned by step 1, fetch it with \`mcp__minsky__tasks_spec_get\`. This is needed for smoke test targeting (step 6.3) and bypass-merge audit trail (step 8).

### 3. Watch for bot review + CI in parallel

**When waiting for the bot's review and CI, kick off both in the same message.** Use a single tool-call message with TWO parallel calls:

1. \`mcp__minsky__session_pr_wait-for-review(task: "mt#X", reviewer: "minsky-reviewer[bot]")\` — waits for the next bot review
2. \`mcp__minsky__session_pr_checks(task: "mt#X", wait: true, timeoutSeconds: 600)\` — CI polling waits synchronously

The reviewer waits until a review arrives; CI polling waits synchronously. When both complete, the merge decision can be made in one step instead of two sequential round-trips. This pattern saves 5–10 minutes per merge cycle.

On subsequent waits (after pushing a fix — pass \`since\` set to the previous review's \`submittedAt\` timestamp so the call returns the NEW review, not the stale one):

\`\`\`
mcp__minsky__session_pr_wait-for-review(
  task: "mt#<id>",
  reviewer: "minsky-reviewer[bot]",
  since: "<previous review.submittedAt>",
  expectedHeadSha: "<session_commit's commitHash>"
)
\`\`\`

Reference: mem#274 for the broader parallel-dispatch pattern this is a special case of.

### 6.3 Smoke test

Run at least one CLI command that exercises the changed code path against the PR branch. Examples:

- DI-changing PR → \`bun src/cli.ts tasks list\` to verify the container initializes correctly
- Session-mutation PR → \`bun src/cli.ts session list\`
- New CLI command → invoke the new command with a representative argument
- Docs / prompt-only PR → may skip with rationale recorded in the pull request text

Write the result into the PR body under \`Execution evidence:\` as one of:

- \`pass — <command run>\` if the command exited 0
- \`fail — <command run>: <stderr summary>\` if it exited non-zero (BLOCKING finding)
- \`skipped — <rationale>\` for docs / prompt-only / config-only PRs where no code path runs

Do not merge on a \`fail\`, whatever CI says. No guard reads the PR body for this.

The merge guard reads the reviews instead. \`Smoke: fail\` in any review blocks the merge, also after a later \`pass\`: only a change to the failed review itself lifts it. If anyone but \`minsky-reviewer[bot]\` has posted a review, one review must also contain a line with the result: \`Smoke: pass — <command run>\` or \`Smoke: skipped — <rationale>\`. If the merge is refused because that line is missing, run the smoke test and post the line with \`mcp__minsky__session_pr_review_submit\` (\`event: "COMMENT"\`).

The smoke catches PR-introduced regressions that pre-merge CI may have missed (container init failures, command-registration breakage, etc.). It does **not** cover concurrent-merge interactions — those are tracked separately in mt#1592.

### 7a. Reviewer-bot silence on subsequent commits

After pushing a follow-up commit that addresses BLOCKING findings, \`minsky-reviewer[bot]\` should fire a new review within ~5 minutes. If it doesn't, it can be a missed webhook (mt#1110), a failed run or an empty usage plan: read the delivery record (step 5) first.

**Diagnosis steps:**

1. Confirm the latest push reached GitHub: pass \`expectedHeadSha\` to the wait, or look up the full local sha with \`forge_check_runs_list\`.
2. Check whether CI fired on the same push: \`mcp__minsky__session_pr_checks\` (or \`mcp__github__pull_request_read\` with \`method: "get_check_runs"\` if the Minsky tool is unavailable). If CI also produced 0 check_runs, that's a separate \`webhook/CI-trigger\` problem — note both classes when filing a reliability issue. The merge gate enforces this independently as of mt#1309. The CI-check-never-ran class (zero check_runs) is distinct from this section's reviewer-webhook-miss class and can co-occur on the same PR: work \`docs/ci-check-never-ran-playbook.md\` (mt#2800) for the CI piece, and continue this section's remaining steps below for the reviewer-silence piece.
3. **Check the service is serving the RIGHT app — read the health BODY, not just the status code (mt#3154).** A 200 from the reviewer host does NOT mean the reviewer is running there. A different app from the same repo also answers \`/health\` with 200 — so a status-only check reports "healthy" for a service that cannot review anything. Look at the body's field \`service\`: it must be \`minsky-reviewer\`.

   If it is not, **stop working this ladder** — this is not a webhook miss, and neither retriggering nor bypassing addresses it. Read \`/health\` and report it to the Local production chat: since 2026-12-22 the reviewer runs in the Minikube cluster, so its log is the cluster's (command under Deploy in \`deploy/minikube/DEPLOY.md\`) and a restart is theirs, not yours. See \`mem#700\`.
4. **Read the reviewer's own status comment on the PR (mem#1093).** The bot maintains one per PR (\`<!-- minsky-reviewer-status -->\`). \`Review skipped — concurrent_inflight\`, \`Review failed — …\` and \`Review in progress\` each mean it is NOT silent. Cheapest discriminator — and **best-effort**: the write is fire-and-forget, and on 2026-09-01 no status comment existed at all while the service had already failed four times on that PR. A comment answering "not silent" is conclusive; no comment is not an answer, and step 5 is what settles it.
5. **Read the reviewer's delivery record — the authoritative rung (mt#4118). Do not skip it to reach the bypass.**

   \`\`\`
   mcp__minsky__observability_reviewer-events(owner: "<owner>", repo: "<repo>", pr: <n>, json: true)
   \`\`\`

   It reads \`reviewer_webhook_events\`, the service's per-delivery outcome record, and returns a \`verdict\` plus the classified rows, the repo-wide failure classes, and the coverage bounds. **\`verdict.isSilence\` is true for exactly two values — \`no-record\` and \`not-a-review-trigger\`, the two readings under which no reviewer-triggering delivery arrived at all. Every other verdict means the service received one and acted on it, so this section's webhook-miss class does not apply and this ladder stops.** Read the field rather than the kind. Silence never permits a merge.

   | \`verdict.kind\` | What happened | What to do |
   | --- | --- | --- |
   | \`no-record\` | No delivery recorded in the window | Genuine silence — continue this ladder |
   | \`not-a-review-trigger\` | Only routine traffic (\`check_suite\` receipts, comments the reviewer ignores) | The reviewer was never asked — continue this ladder |
   | \`awaiting-routing\` | A trigger delivery arrived, still in flight | The webhook landed, so the miss did not happen — wait |
   | \`deliberately-skipped\` | Draft PR, or tier=skip | Not silence, and not reviewable in this state |
   | \`declined-to-run\` | Another caller held the in-flight marker | Push a NEW HEAD; a retrigger is refused (mem#1093) |
   | \`failed-before-dispatch\` | Signature or routing failed | Not silence |
   | \`awaiting-result\` (older reports say \`dispatched-never-finished\`) | Dispatch recorded. The review may still be running. | Check the review on the current commit. Use the existing review wait. If it ends without a result, check the delivery and Reviewer logs before deciding what happened. A pending result alone never justifies a retrigger. |
   | \`ran-and-failed\` | **Ran and could not complete** | **Do not bypass** — see below |
   | \`review-submitted\` | A review was posted for this delivery | Read it (§7b); if none is on the PR, that is a different problem |

   **\`ran-and-failed\` is what this rung exists for, and it routes AWAY from merging.** Read \`repoWideFailures\` in the same result: the same message class across several PRs is a service-side outage — mt#3852 was 32 submit-path 422s repo-wide, every affected PR permanently unmergeable — and bypassing one PR treats a systemic failure as a per-PR anomaly. One PR with one message is a PR-specific cause (mt#4879: one oversized diff, provider 400). Either way the reviewer is not silent: fix the cause, or leave the PR unmerged and report it, per §8's zero-review terminal state.

   **Read \`bounds\` before treating \`no-record\` as absence.** Three cases produce an empty result while the reviewer did run: a retrigger-initiated review writes no row at all (measured: 0 of 36,609 rows carry a \`retrigger-\` delivery id, and \`reviewer_retrigger\` is the rung right before this one); the window is bounded (default 7 days — pass \`since\` to widen); and rows are pruned at 90 days. Past that horizon the reviewer's own log is the fallback: ask the Local production chat for the cluster's log.
6. Wait at most 5 minutes. Do not loop indefinitely.

**Unblock options** (in preference order):

- **Empty commit to wake the webhook**: push an empty commit (\`session_commit\` with \`noFiles: true\` and \`noStage: true\`) and wait again. Often resolves the miss.
- **If still silent:** leave the PR open and report it in the chat with the verdict of step 5; nobody waives it. Never record "reviewer silent" for a reviewer that ran and was rejected. \`gh api PUT .../merge\` is refused for agents.
- **Track the instance** in the agent memory store (\`mcp__minsky__memory_create\`) so the calibration work has data points.

### 7b. Read posted review prose before retriggering (mt#2829)

**Before calling \`mcp__minsky__reviewer_retrigger\` for ANY reviewer-silence or defective-verdict situation** — including a CHANGES_REQUESTED or COMMENT review whose structured findings channel came back empty, or any verdict that looks wrong at a glance — read what the reviewer actually posted FIRST:

\`\`\`
mcp__minsky__session_pr_get(task: "mt#X", reviews: true)
\`\`\`

This returns every posted review on the PR — reviewer login, state, \`submitted_at\`, FULL body text, and per-review inline comments (path, line, body) — in submission order, across all rounds. Works for both bot and human reviews. Bodies are included (capped only if enormous, with the truncation stated explicitly via a \`[TRUNCATED: ...]\` marker and a \`bodyTruncated\` flag — never a silent cut); diffs are never included.

**Why this is mandatory, not optional.** A defective-looking verdict — e.g. \`CHANGES_REQUESTED\` with zero structured findings — usually still carries real diagnostic prose in the review's raw body. The structured channel being empty does not mean the reviewer had nothing to say. Retriggering blind discards that prose permanently: the re-review may return a different verdict (e.g. \`APPROVED\`) and the original content becomes unrecoverable.

**Originating incident (PR #1893, conversation \`bdf8f782\`):** after a defective \`CHANGES_REQUESTED\`-with-zero-findings verdict, the agent burned 3 ToolSearch queries plus \`session_pr_get(content:true)\` and \`session_pr_review_context\` attempts, found nothing that returns review text, and blind-retriggered via \`reviewer_retrigger\` — the re-review came back \`APPROVED\` and the original defective verdict's content was never seen or diagnosed. \`session_pr_get(reviews: true)\` is the in-band fix for that exact gap.

**Only retrigger after reading the posted review**, and only when either:

- the PR genuinely has zero reviews (an empty \`reviews: true\` result) — a legitimate webhook-miss or CI-not-fired situation; work the §7a ladder first, or
- the posted review's prose is itself uninformative (a truly empty body AND no inline comments) — a genuine defective-verdict case worth retriggering.

If the body has real diagnostic content, work from that content directly (fix the finding, or dispute it with evidence) rather than discarding it via retrigger.

**Composes with §8's mt#2777 SC#2 precondition, not a duplicate of it.** §8's "direct reviews-list read before citing silence" answers *does a review exist on the current HEAD* (existence, gating a bypass). This step answers *what does an existing review actually say* (content, gating a retrigger). Both checks read from the same underlying reviews list but serve different actions — run the one relevant to what you're about to do (bypass vs. retrigger), and both if you're evaluating both paths.

### 8. Bot-authored PR merge

**This section applies when the PR author is \`minsky-ai[bot]\` or any bot identity.**

Bot-authored PRs merge the normal way: APPROVED by \`minsky-reviewer[bot]\`, a separate App, then \`session_pr_merge\`.

**Prerequisite checks before merging:**

1. Chinese-wall reviewer (\`minsky-reviewer[bot]\`) has cleared all blocking findings (review posted to GitHub)
2. CI is green (all required checks passing)
3. No \`REQUEST_CHANGES\` reviews outstanding that haven't been resolved

**Standard merge path:**

Use \`mcp__minsky__session_pr_merge\`. This succeeds after an APPROVED review of the current HEAD.

It lets one merge at a time through and, when main has moved, first checks the change together with the newest main: \`would break main\` means tests, types, lint or format fail with both together (bring main in and repair), and \`has no result\` means the check could not run or took too long, which is not a pass (try again). See \`docs/merge-check.md\`.

**Mandatory precondition: direct reviews-list read before citing silence (mt#2777 SC#2).** Before citing reviewer-silence — even after the §7a diagnosis ladder or a \`session_pr_wait-for-review\` timeout — perform a DIRECT reviews-list read on the PR's current HEAD (\`mcp__github__pull_request_read\` method \`get_reviews\`, or a fresh short-\`timeoutSeconds\` \`session_pr_wait-for-review\` call) immediately before acting on it. A wait-for-review timeout alone is NOT sufficient evidence of silence — mt#2751's near-bypass timed out twice while a real review had landed mid-churn. (mt#2777 SC#1 folds a fresh re-read into the timeout payload itself — \`finalCheckPerformed\` / \`reviewerCheckRunState\` — but the decision moment is a SEPARATE point in time from when the wait returned, so this direct read is required again, not inferred from an earlier timeout.) If the direct read finds a review on the current HEAD, the silence premise is false — process the found review instead.

**Numbered step: verify the condition against its definition (mt#2777 SC#2).** Name which ONE of the documented conditions (1, 2 or 4) is firing and verify it against its precise definition — do not act on a name-level match alone:

1. **Self-reversal** — round N's BLOCKING finding contradicts an earlier round's ACCEPTED fix ON THE SAME ARTIFACT STATE. The reviewer re-reviewing DIFFERENT commit states the agent itself created (e.g. an add-then-revert churn across rounds) is NOT self-reversal — each round reviewed genuinely different code, so there is no contradiction to resolve by bypassing.
2. **CoT-leakage** — the reviewer emitted raw reasoning / chain-of-thought prose instead of structured findings, on the SAME HEAD, at least twice consecutively.
3. **Silence is not a condition.** A reviewer that does not answer is not waived: leave the PR open and report it in the chat.
4. **Verified-false-positive** — the cited code, when actually re-read, does NOT contain the claimed defect. An out-of-diff, pre-existing, but FACTUALLY TRUE finding is NOT a false positive — surface and file it rather than bypassing. **Before escalating this condition, retrigger once — see §8a.**

If the named condition, once checked against its definition, does not actually hold, do not bypass — continue waiting, fix the finding, or escalate instead.

### 8a. Retrigger ONCE before escalating a verified false positive (mt#3729)

Reviewer verdicts are **non-deterministic**. A finding you have correctly verified as false may simply not reappear on a re-review of the same commit — and when it doesn't, every downstream step (the bypass, the \`authorization.approve\` Ask, the operator-approved D8 grant) was avoidable.

So once condition 4 above holds, and before invoking ANY override path:

\`\`\`
mcp__minsky__reviewer_retrigger(pr: <n>, owner: "<owner>", repo: "<repo>")
mcp__minsky__session_pr_wait-for-review(task: "mt#<id>", reviewer: "minsky-reviewer[bot]", since: "<prior review submittedAt>")
\`\`\`

- **Re-review clears it** → merge normally. No bypass, no Ask, no operator attention.
- **Re-review re-fires the same finding** → the disagreement is durable, not a flake. NOW escalate; the re-fire is your evidence. Cite both review ids in the \`bypassReason\` / Ask.

**Exactly once.** This is not a retry loop — a second identical finding is the signal to escalate, not to retrigger again.

**This does NOT weaken §7b.** That rule forbids a *blind* retrigger that discards an unread verdict's diagnostic prose. This rung fires strictly AFTER §7b's read and after the finding has been verified false against its cited location (mem#354), so nothing diagnostic is thrown away. §7b governs *whether you may retrigger without reading*; this governs *whether you may escalate without retriggering*. Both can apply in one round, in that order.

**Worked counter-example — when escalation IS right (mt#2921).** A duplicate-section false positive was retriggered; round 2 re-flagged the identical claim at a different phantom line number. That re-fire is exactly the durable-disagreement case the operator grant exists for.

**Originating incident (PR #2640 / mt#3713, 2026-08-04).** One BLOCKING finding: a generated file "edited directly." Verified false — re-running the generator left \`git status\` on it empty — and unfixable, since the manifest is a committed generated artifact that any CLI-param PR necessarily touches. The agent escalated per the then-documented path, **paging the principal at 21:50**. A retrigger on the same HEAD returned APPROVED with zero blocking findings ~2 minutes later. Corpus correction recorded in mem#648 CORRECTION 3.

**The override needs the operator's approval (mt#2989).** Only a REQUEST_CHANGES on the current HEAD that is shown wrong (condition 1 or 4) can be overridden. File an \`authorization.approve\` Ask with an \`options\` list whose approving value is \`approve\` and a \`downsideIfWrong\` saying what reaches main if the finding is real after all. Go on only if \`response.responder\` is \`operator\`; if it is \`policy\`, nobody approved: file it again with \`options\`, issue no grant, and leave the PR unmerged. \`--ask\` takes the full UUID. After approval:

\`\`\`
bun scripts/grant-guard-override.ts --guard require-review-before-merge --scope <owner/repo>#<pr>@<sha> --ask <askId> --reason "<disproof>"
mcp__minsky__session_pr_merge(task: "mt#<id>", forceBypass: true,
  bypassReason: "<evidence: which review is a verified false-positive and why>")
\`\`\`

\`forceBypass\` requires a non-empty \`bypassReason\` and a present \`CHANGES_REQUESTED\` review, refuses on failing status checks or other merge blockers, dismisses the blocking review, writes the canonical audit signature into the merge-commit body, and always uses \`merge_method=merge\`. Condition 2 leaves no verdict to override: leave the PR unmerged and report it. \`gh api PUT .../merge\` is refused for agents. Nobody waives a silent reviewer. For an outdated review use a new commit or a retrigger.

**Reachability first — at ZERO reviews, nothing below is reachable (mt#4266).** The \`R ≥ 1\` precondition fails outright, so none of the conditions can be reached either. \`forceBypass\` needs a present \`CHANGES_REQUESTED\`, and \`gh api PUT .../merge\` is refused for agents. If the reviewer never posted, stop here and follow \`/implement-task\` §9's zero-review branch: confirm via a direct \`get_reviews\`, retrigger once (plus the bot's own \`/review\` retry if its status comment names one), diagnose the service, record on mt#1697, and leave the PR unmerged. That is the terminal state, not a failure to find the right flag.

**Before any override** (see mem#287, mem#288): R ≥ 1 substantive review rounds have completed, and **the fired condition is verified against its precise definition** in the numbered step above — a name-level match to "self-reversal" or "CoT-leakage" is not sufficient; the mt#2477 originating incident (PR #1688 add-then-revert churn) was reviewing genuinely different commit states across rounds, which fails the same-artifact-state check and is NOT self-reversal.

**Audit trail requirement:** The commit message must document the bypass:

> "Bot self-approval bypass per feedback_self_authored_pr_merge_constraints — Chinese-wall review cleared, CI green."

This is not optional. Without an audit trail, the bypass is indistinguishable from a merge that skipped review.

References: mem#287, mem#288.

## Parallel wait

Waiting for the reviewer and CI in parallel (§3) is the standard procedure: on 2026-04-28 it halved the wall-clock time of 9 merges.

## Worked example: bot review + agent watches + merge

The \`minsky-reviewer[bot]\` fires automatically on every push to a PR branch. The main agent's role is to watch for the review, assess the outcome, and drive to merge.

**Typical flow:**

1. **PR created** by \`minsky-ai[bot]\` via \`session_pr_create\`.
2. **Agent calls §3** (parallel watch): \`session_pr_wait-for-review\` + \`session_pr_checks\` in the same message. Both block until the bot posts its review and CI completes.
3. **Bot posts APPROVE** with a well-formed review body (spec verification, documentation impact).
4. **Merge gate passes**: it checks spec verification, documentation impact and the \`Smoke:\` line (§6.3).
5. **Agent calls \`session_pr_merge\`**. The at-merge handler sets DONE atomically.

**Variation: CHANGES_REQUESTED flow:**

3. **Bot posts CHANGES_REQUESTED** with BLOCKING findings.
4. **Agent fixes findings**, commits, pushes.
5. **Agent calls §3 again** with \`since: "<previous review.submittedAt>"\` to wait for the new review.
6. **Bot posts APPROVE** on the updated commit.
7. **Agent calls \`session_pr_merge\`**. DONE.

**Variation: webhook miss:**

3. **Bot doesn't post** within 5 minutes after push.
4. **Agent runs §7a diagnosis**: confirms push reached GitHub, checks CI fired, reads the status comment and the delivery record, waits 5 min, tries empty commit to wake webhook.
5. **If still silent**: leave the PR open and report it in the chat; nobody waives it.

## Key principles

- **The bot reviews; the agent coordinates.** \`minsky-reviewer[bot]\` is the canonical reviewer — do not attempt to perform your own code review. This skill covers orchestration around the bot's review, not content production.
- **Parallel watch saves wall time.** Always dispatch \`session_pr_wait-for-review\` and \`session_pr_checks\` in the same tool-call message.
- **Smoke is the agent's local gate.** Run the smoke test yourself per §6.3; it is a local-agent action the bot cannot perform.
- **Diagnose before bypassing.** The webhook-miss diagnosis in §7a is a structured ladder — run it before concluding the reviewer is silent.
- **Read before retriggering.** §7b: \`session_pr_get(reviews: true)\` is the mandatory diagnostic step before \`reviewer_retrigger\` — a defective-looking verdict usually still has real diagnostic prose in the body; retriggering blind discards it.
- **Bot-authored PRs merge the normal way.** Never attempt to APPROVE a PR from the same App identity that opened it.
- **The docs/gate gap is structurally prevented.** The merge gate checks spec verification and documentation impact via tool-call provenance inspection; the agent's role is to drive the cycle, not to re-implement the checks.
- \`.minsky/rules/task-lifecycle-verification.mdc\`: the verification surfaces (reviewer bot, \`/verify-task\`) and the three layers that protect \`main\`.
`,
});
