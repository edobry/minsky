# Implement Task: after the pull request is open (main agent only)

The second part of `/implement-task`: §9 and §10. §0 to §8, the constraints and
the key principles are in `SKILL.md`. A subagent does not run these steps
(`SKILL.md` §8, Subagent carve-out).

- IN-REVIEW → DONE: this skill owns convergence-driving (§9) and the merge call (`session_pr_merge`, with the operator-approved override where §9 allows it); the at-merge handler sets DONE atomically.

### 9. Drive PR to convergence (IN-REVIEW → merge)

**After PR creation, the main agent owns the PR until convergence — do NOT stop, do NOT idle, do NOT end the turn with deferral language.** The user has delegated review to `minsky-reviewer[bot]`; the agent drives the PR to APPROVE (or to a documented bypass condition) and then merges. This step exists because the agent's default is to treat PR-creation as a hand-off; the corpus rules (mem#320, `decision-defaults.mdc §User does not review PRs`) and the runtime hook `.claude/hooks/drive-pr-to-convergence.ts` all agree: convergence is the agent's job.

**Forbidden turn-closers** (each one re-creates the failure pattern mt#2056 fixed):

- "PR created. Ready for your review/merge."
- "Standing by for the reviewer bot."
- "Ping me when the review lands."
- "I'll wait for you to merge."
- Ending the turn at `session_pr_create` return without invoking the next mechanism.

These are forbidden as turn-CLOSERS, not as report content — a turn that legitimately reports
progress mid-convergence (e.g., after a fix-and-push round) should still follow the Tier-1
turn-report contract in `communication-contract.mdc` (what happened / what you need to know /
what's next), just without stopping there.

**Default mechanism: `session_pr_wait-for-review` with `reviewer: "minsky-reviewer[bot]"`.**

**Arming a watch instead, because you will do other work meanwhile? Pass `session` (mt#1593).** The default above BLOCKS, which is right when you intend to act on the review immediately. For the do-other-work case the mechanism is `pr_watch_create` — and it is deliverable ONLY if the create call carries `session:` (or `sessionId:`). `extractSessionId` (`src/adapters/shared/commands/pr-watch.ts`) reads exactly those two parameter names off the call itself; with neither present the watch stores a null `parentSessionId` and can never wake you. The miss IS recorded server-side — registration logs `pr_watch.no_session_id`, and an allowlisted drain that fails session resolution logs `wake.enrichment.no_session_id` — but neither reaches your tool results, so nothing tells YOU at the time. (The case that emits no telemetry at all is a next call OUTSIDE the allowlist, where `shouldEnrichWake`'s early return precedes the log.) (`watcherId` is a DIFFERENT field with its own `operator:local:default` fallback — a default `watcherId` is not what makes a wake undeliverable.) You are session-bound here, so unlike `/plan-task` the delivery conjunction IS satisfiable: `session.pr.get` and `session.pr.list` both sit on `WAKE_ENRICHMENT_ALLOWLIST` and both take a session argument. mt#1594 will return deliverability as a create-time fact, retiring this paragraph.

**One rule for `expectedHeadSha` (mt#4046): it is the head of whichever call LAST PUSHED.** Not "the sha `session_commit` returned" — that is the same thing only when `session_commit` was the last thing to push. TWO calls push, and each returns its own head:

| Wait | `expectedHeadSha` comes from |
| --- | --- |
| The FIRST, right after `session_pr_create` | that call's returned `headSha` |
| Every wait after a fix-and-push | that `session_commit`'s returned `commitHash` |

First wait (no `since` — picks up the first review on the PR):

```
mcp__minsky__session_pr_wait-for-review(
  task: "mt#<id>",
  reviewer: "minsky-reviewer[bot]",
  expectedHeadSha: "<session_pr_create's headSha>"
)
```

Subsequent waits (after pushing a fix) add `since`, so the call returns the NEW review rather than the stale CHANGES_REQUESTED one:

```
mcp__minsky__session_pr_wait-for-review(
  task: "mt#<id>",
  reviewer: "minsky-reviewer[bot]",
  since: "<previous review.submittedAt>",      // e.g. "2026-05-23T16:59:27Z"
  expectedHeadSha: "<session_commit's commitHash>"
)
```

**Why `expectedHeadSha` (mt#3877).** `session_commit` runs the pre-commit checks (with the tests related to the staged files, not the full suite) and can exceed the 120s MCP tool timeout, at which point the harness BACKGROUNDS it — the call returns, and the push completes up to a minute later. Arming the watcher in that window gets you a review of the PREVIOUS head, re-reporting the findings your unpushed commit already fixed: one wasted round of reviewer tokens, ~9 minutes, and an agent turn spent deciding whether the bot self-reversed (observed on PR #2730, 2026-08-09, with 44 seconds between the review and the push).

`requireCurrentHead: true` does NOT protect you here, and the reason is worth internalizing rather than memorizing: at the moment you arm the watcher, the stale commit genuinely IS the remote's current head. The flag compares a review against the remote, never against your local intent, so it is satisfied by exactly the wrong thing. `expectedHeadSha` supplies the missing half — the commit you MEANT to be reviewed — and the wait polls on until the remote reaches it. Read the sha off the call that pushed it, per the table above; never construct or recall it.

**Why the table, and not just "`session_commit`'s `commitHash`" (mt#4046).** That was this section's wording for months, and it is correct for the round it describes and WRONG for the first wait, because `session_pr_create` runs a pre-PR session update and pushes a head of its own. Five sessions in five days armed the first watcher with the pre-creation sha, and each waited out its FULL timeout — 10 to 15 minutes — while a real review sat suppressed as `push-not-landed` (PR #2920, #2966, #2980, #3000, #3013). The failure is silent and reads exactly like reviewer silence, which is the documented lead-in to the bypass ladder, so the natural next move is bypassing an already-reviewed PR. Note the shape: those agents were following this text, not ignoring it — an instruction that is right in one case and wrong in another does not fail loudly, it fails as time. `session_pr_create` now returns `headSha` so the rule can be one sentence instead of a carve-out.

**When CI or the reviewer appears absent, read the PR's `mergeable` FIRST — ahead of any delivery-side probe (mt#4182).** Zero check-runs has two causes with OPPOSITE recoveries, and the PR object names which in one field: `mergeable === false` means conflicts, so GitHub never built `refs/pull/N/merge` and dispatched no `pull_request` workflow. The fix there is `session_update` + resolve; an empty-commit nudge does nothing except change HEAD and invalidate an existing approval. Only when merge state is clean is it a webhook miss. Probing the Actions API, GitHub's status page, or a comparison PR first narrows the DELIVERY side while the answer sits in the PR — see mem#537, whose R2 is exactly that mistake on PR #3031.

**Diagnosing it if you hit it anyway.** `matched: false` with a populated `lastSeenReviews` is this, not silence — read `expectedHeadShaUnreached.lastObservedHeadSha` and re-wait against THAT sha rather than waiting longer. When the wait outran the 120s tool cap and was backgrounded, its payload may never have been read; then the tell is `forge_check_runs_list` with the FULL sha — zero check runs on your sha and a normal count on the observed head means the remote never received yours.

**Do NOT block on `pushed: true` before arming the watcher — that is what `expectedHeadSha` is for.** Arm it immediately after `session_commit` returns, passing the sha; the wait absorbs the push lag by polling. `pushed: true` (or `pushConfirmedVia`) in the backgrounded commit's eventual notification is a DIAGNOSTIC you consult when something goes wrong, not a precondition you wait on first. Precedence, in one line: pass `expectedHeadSha` always; read `pushed` only if the wait times out with `expectedHeadShaUnreached`, which says the remote never served the sha you named rather than the reviewer being silent — and that has two causes with opposite remedies (a stuck push, which waiting fixes; a stale sha, which waiting never fixes). Check the commit and the observed head rather than waiting longer or bypassing.

**Diagnostic (mt#3877).** When a review re-reports findings you believe you just fixed, compare its `commitId` against your local HEAD BEFORE concluding the reviewer self-reversed. A stale-head review and a genuine self-reversal are indistinguishable from the findings alone, and only one of them is a bypass condition — mistaking the first for the second is how a wasted round turns into an unjustified bypass.

Block-and-return on the first review by the reviewer-bot. Then branch on the review state:

- **APPROVE** → Confirm the approval and green checks are for the current PR head. Verify that each suite left to CI ran and passed on that commit. For missing, skipped or stale results, follow `/testing-guide` §5 and verify the uncovered tests before merging. Check that the PR includes the "Execution evidence" and "Deploy verification" sections it owes (`SKILL.md` §8). Then call `mcp__minsky__session_pr_merge`. On success, the at-merge handler sets DONE atomically.
- **CHANGES_REQUESTED** → fix per the §7 Convergence Checklist (anti-rationalization: did you change behavior or just add a doc comment?; class-not-instance: scan for sibling sites of the same class and patch them all in one round). Apply §7's local and CI checks again. Release any unnecessary local reservation. Commit, push, then re-invoke `session_pr_wait-for-review` with `since` set to the previous review's timestamp AND `expectedHeadSha` set to the commit you just pushed (see above — without it a backgrounded push costs you a guaranteed-stale round). Iterate until APPROVE.
- **COMMENT** → not an approval. Settle its points (as for CHANGES_REQUESTED), then `reviewer_retrigger` once. If it is a COMMENT again, leave the PR unmerged and report it.

**When the reviewer does not converge.** The reviewer is a separate App and approves bot-authored PRs normally.

**Mandatory precondition: direct reviews-list read before citing silence (mt#2777 SC#2).** Before citing reviewer-silence — even when a `session_pr_wait-for-review` call already timed out — perform a DIRECT reviews-list read on the PR's current HEAD (`mcp__github__pull_request_read` method `get_reviews`, or a fresh short-`timeoutSeconds` `session_pr_wait-for-review` call) immediately before acting on it. A wait-for-review timeout alone is NOT sufficient evidence of silence — mt#2751's near-bypass timed out twice while a real review had landed mid-churn. (mt#2777 SC#1 now folds a fresh re-read into the timeout payload itself — `finalCheckPerformed` / `reviewerCheckRunState` — but the decision moment is a SEPARATE point in time from when the wait returned, so this direct read is required again, not inferred from an earlier timeout.) If the direct read finds a review on the current HEAD, the silence premise is false — process the found review instead.

**Numbered step: verify the condition against its definition (mt#2777 SC#2).** Name which ONE of the documented conditions (1, 2 or 4) is firing and verify it against its precise definition — do not act on a name-level match alone:

1. **Self-reversal** — round N's BLOCKING finding contradicts an earlier round's ACCEPTED fix ON THE SAME ARTIFACT STATE. The reviewer re-reviewing DIFFERENT commit states the agent itself created (e.g. an add-then-revert churn across rounds) is NOT self-reversal — each round reviewed genuinely different code, so there is no contradiction to resolve by bypassing.
2. **CoT-leakage** — the reviewer emitted raw reasoning / chain-of-thought prose instead of structured findings, on the SAME HEAD, at least twice consecutively.
3. **Silence is not a condition.** A reviewer that does not answer is not waived: leave the PR open and report it in the chat.
4. **Verified-false-positive** — the cited code, when actually re-read, does NOT contain the claimed defect. An out-of-diff, pre-existing, but FACTUALLY TRUE finding is NOT a false positive — surface and file it (per mt#1882) rather than bypassing.

If the named condition, once checked against its definition, does not actually hold, do not bypass — continue waiting, fix the finding, or escalate instead.

**Retrigger ONCE before escalating a verified false positive (mt#3729).** Reviewer verdicts are non-deterministic: a finding you have correctly verified as false may simply not reappear on a re-review of the SAME commit — and when it doesn't, the bypass, the `authorization.approve` Ask, and the operator-approved D8 grant were all avoidable. So once condition 4 holds, and before invoking ANY override path, call `mcp__minsky__reviewer_retrigger` and re-wait with `since` set to the prior review's timestamp.

- **Cleared on re-review** → merge normally; no operator attention spent.
- **Same finding re-fires** → the disagreement is durable, not a flake. Escalate NOW, citing both review ids as evidence.

**Exactly once** — a second identical finding is the signal to escalate, not to retrigger again. This does NOT weaken `merge-coordination` §7b (which forbids a *blind* retrigger that discards an unread verdict's prose): this rung fires strictly after the review has been read and the finding verified false, so nothing diagnostic is thrown away. Full rationale, worked counter-example (mt#2921, where the re-fire made escalation correct), and the originating incident (PR #2640 — a false "generated file edited directly" finding paged the principal at 21:50; a retrigger returned APPROVED ~2 minutes later): `merge-coordination` §8a and mem#648 CORRECTION 3.

- **What can be overridden (mt#2989):** only a REQUEST_CHANGES on the current HEAD that is shown wrong (condition 1 or 4). Condition 2 leaves no verdict to override: leave the PR unmerged and report it. `gh api PUT .../merge` is refused for agents.
- **The override needs the operator's approval.** File an `authorization.approve` Ask with the PR, the finding and the disproof, an `options` list whose approving value is `approve`, and `downsideIfWrong` saying what reaches main if the finding is real after all. Go on only if `response.responder` is `operator`; if it is `policy`, nobody approved: file it again with `options`, issue no grant, and leave the PR unmerged. `--ask` takes the full UUID. After approval: `bun scripts/grant-guard-override.ts --guard require-review-before-merge --scope <owner/repo>#<pr>@<sha> --ask <askId> --reason "<disproof>"`, then `session_pr_merge(task: "mt#<id>", forceBypass: true, bypassReason: "<evidence>")`. The grant works once, for that commit.
- `forceBypass` requires a non-empty `bypassReason` and a present `CHANGES_REQUESTED` review, refuses on failing status checks or other merge blockers, dismisses the blocking review, always uses `merge_method=merge`, triggers session cleanup, and writes the audit signature `"Bot self-approval bypass per feedback_self_authored_pr_merge_constraints"` with your reason into the merge-commit body. The `/verify-task` closeout depends on that signature.
- **R ≥ 1 substantive review rounds** (the bot saw the code at least once) is a hard floor: at R = 0 there is no bypass at all — see the zero-review case below. It is not an oversight to widen.
- **Before merging,** verify CI fired and passed on the current HEAD. Apply the same suite checks as for APPROVE even when the review override was granted.
- **A red test your change did not touch**, in Minsky's own repository: see `docs/testing-patterns.md`, "Test order is randomized".

**On a granted override, surface the merge to the user with a one-line note naming the condition that fired.** The approved Ask is the authorization; do not ask again after it.

**ZERO reviews is not a bypass case — it is where the ladder ENDS (mt#4266).** If the reviewer never posted anything, every bypass above is unavailable, and that is by design rather than by omission:

- Nobody waives a silent reviewer. Leave the pull request open and report it in the chat. (For an outdated review: a new commit or `reviewer_retrigger`.)
- There is no REQUEST_CHANGES to override, and `gh api PUT .../merge` is refused for agents.

**Do not read this as a gap to route around.** Per the position paper *"The reviewer is a control loop, not an approver"*: the bypass closes a **deadlock** — the loop ran, produced findings, and cannot reach APPROVE. It is explicitly *"a mistake to read the bypass as a workaround for the bot's flakiness"*, and a reviewer that errored before posting is exactly that flakiness. At R = 0 there is no Chinese-wall check at all, and you authored the PR.

**So when you reach here with zero reviews, the ladder is finished. Do this, in order, and then STOP:**

1. **Confirm it is genuinely zero** — a direct `get_reviews` read on the current HEAD, not an inference from a wait timing out.
2. **Read the check-run conclusion BEFORE retriggering (mt#4271).** Zero reviews is not one state, and `reviewerCheckRunState` — already in every `session_pr_wait-for-review` payload — tells you which:
   - **`skipped`** — the reviewer DECLINED to run. The output names the reason; today the only one is `concurrent_inflight`, another caller holding the in-flight marker. **This is not silence, and step 3 is a waste of a round: a retrigger is REFUSED while the marker is held.** The remedy is a NEW HEAD — `session_update` pushes one, and the lock keys on the review target (mem#1093). Skip to step 5 if a new head is not appropriate.
   - **`failure`** — the reviewer RAN and did not complete (mt#4881 publishes this for a thrown review). Also not silence; the summary names the cause.
   - **`absent`** — check `mcp__minsky__observability_reviewer-events` with `owner`, `repo` and `pr` (mt#4118). Read the rows for the current head and the report’s `bounds`. If `verdict.isSilence` is false or unknown, skip step 3. A dispatched review without a result (`awaiting-result`, formerly `dispatched-never-finished`) may still be running. Wait for the current head’s review, then read the review if it arrived or check the delivery again. If it stays unresolved, diagnose it in step 4. A pending dispatch alone never warrants a retry.
3. **Retrigger once** (`reviewer_retrigger`) only for an absent check with `verdict.isSilence` true, no pending delivery for the current head and no review on a fresh read. Use the bot's suggested retry path only if the same conditions still hold and no request is in flight. Recheck the head first. If it changed, restart at step 1.
4. **Diagnose the reviewer, not the merge.** Read its `/health` body and `inflightCount`; a saturated service is queue-shaped and needs waiting, a failed one is not. Record the occurrence on **mt#1697**. Read the failed check-run first; if every plan is out of usage, wait: a retrigger fails too.
5. **Leave the PR unmerged and say so.** This is the correct terminal state, and it is precedent, not improvisation: on 2026-08-18 five PRs hit this in one day (#3095, #3098, #3100, #3103, #3108) and every one was left unmerged. Report the PR, the diagnosis, and that it is waiting on the reviewer — do not spend further turns re-waiting.

**Post-merge:** §10 (Post-merge deploy verification) takes over when the merged PR touches a deployed service. Otherwise the at-merge handler sets DONE and the lifecycle is complete.

**Completion-claim format (mt#2924).** For build/install deliverables (a CLI or the cockpit-tray app the principal must rebuild/reinstall) and deploy-surface deliverables (§10's deploy surface), report the completion claim in the claim-confidence format — `[delivery state] — [evidential warrant + basis]` — per `.minsky/rules/claim-confidence.mdc`. Bind that rule's Axis A class-conditional lattice: **auto-usable** deliverables (a running service that picks up the merge; config takes effect on deploy) may claim `usable` once `deployed`. **Build/install** deliverables (cockpit-tray, CLI) must name the remaining principal-side step and must NOT claim `usable` without a **verified-1b** (live-probe) basis — a merge or a healthy deploy alone is not evidence of `usable` for this class.

Worked example (the mt#2528 class — merged but not yet usable):

> Merged (verified-1a: PR merged this turn) — to reach usable: rebuild + tray reinstall.

When §9/§10 touches shared/prod state, the claim-confidence rule's risk-and-evidence ledger may also apply — see `docs/rules-rationale/claim-confidence.md §The risk-and-evidence ledger` for the trigger and mechanics (not restated here).

**Cross-references:**

- `docs/architecture/hooks/drive-pr-to-convergence-reminder.md` — the runtime hook this step's discipline aligns with.
- mem#320 — the parent rule.
- mem#287 — CoT leakage.
- mem#288 — self-reversal.
- `decision-defaults.mdc §User does not review PRs` — corpus rule.
- `.minsky/rules/task-lifecycle-verification.mdc`: the verification surfaces (reviewer bot, `/verify-task`) and the three layers that protect `main`.

### 10. Post-merge deploy verification (when the task touches a deployed service)

When the merged PR changes anything that affects WHAT gets deployed or HOW, do
NOT stop at merge. All services run on Eugene's machine, and nothing deploys on
merge: check that the main checkout holds it. minsky-mcp and the Mac's
minsky-ops then restart themselves, usually within about 2 minutes; the tray
restarts the cockpit daemon when backend source changes. Do not ask for a restart
unless the check still fails long after that. The reviewer, and the Ops in the
local cluster, do not restart themselves: a new version comes in only through
`deploy/minikube/deploy.ts --service reviewer` (or `ops`), so tell the Local
production chat, which runs it (until mt#6013). A restart or a new version can
fail in ways no pre-merge check catches — missing env var, config resolution
error, unapplied migration, crash on start.

**Which changes those are** is decided by a predicate, not by memory: `SKILL.md`
§8 has the command.

**Verifying the post-merge deploy is MANDATORY before you report the task done**
— not a discretionary follow-up. Two hooks enforce it (mt#2353): the PreToolUse
gate `require-deploy-verification-before-merge.ts` blocks the merge of a
deploy-surface PR unless its body carries a `Deploy verification:` commitment, and
the PostToolUse `deploy-verification-after-merge.ts` injects a reminder on the
merge turn. A `Deploy verification:` section that merely DEFERS ("will verify
later" / "deferred to §10 because not-yet-deployed") is NOT evidence — the
verification must actually run, here, after the deploy completes.

**Primary mechanism: `mcp__minsky__deployment_wait-for-latest`.**

```
deployment_wait-for-latest(service?: string, timeoutSeconds?: number, notBefore?: string)
```

The tool routes to the platform declared in `services/<svc>/deploy.config.ts`
(today `local`). Over MCP it answers at once, and an error right after the merge
is normal. For a service that restarts itself, wait with `minsky deployment
wait-for-latest --service <svc> --not-before <iso> --expect-commit-sha <sha>`, or
ask again after 2 minutes. For the reviewer, asking again changes nothing until
Local production has deployed: the answer says the deploy is pending. See
`docs/deployment-platforms.md`.

**These commands are on the CLI, so this capability does NOT vanish
when MCP is down (mt#4425)** — which is exactly when you need it, since the CLI
is the fallback:

```
minsky deployment wait-for-latest --service <svc> --not-before <merge-iso>
minsky deployment status --service <svc>
```

They were reachable all along as `minsky tools deployment ...` and documented
nowhere in that form, so `minsky deployment ...` returning `unknown command`
read as "no CLI path exists". It now resolves at the top level. For the whole
chain in one command — a deployment postdating the merge, the build-identity
verdict, and a health probe asserting the body's `service` identity rather
than the status code:

```
bun scripts/verify-deploy.ts <svc> --merged-at <merge-iso> --commit <merge-sha>
```

It exits non-zero on any failure, reads
`services/<svc>/deploy.config.ts`, and takes `--require-identity` to fail
closed when WHICH change deployed could not be established.

**ALWAYS pass `notBefore` — the merge's timestamp (mt#3890).** Without it,
this call returns whatever deployment is newest, with no relationship to the
merge you are verifying. That is not a theoretical weakness: from 2026-08-05
to 2026-08-10 the `minsky-mcp` redeploy step was silently unauthorized, no
deployment was ever created, and this call dutifully returned the four-day-old
SUCCESS record to every post-merge gate that asked. Every one of them passed.
A probe that returns the same answer whether or not the deploy happened is not
verification (mem#704).

The timestamp is `mergeInfo.mergeDate` from the `session_pr_merge` you just
ran. With it, an instance started before the merge no longer satisfies the wait.
For a local service the call then raises an error that names the next step: update
the checkout, run again after the delay, or apply the named migrations. Follow it.

`session.pr.drive --postMerge` takes the same value as `mergedAt` and threads
it to every watched service. If you omit it there, the result carries
`deployBoundApplied: false` and the text output says so — treat that as an
unverified deploy, not a passing one.

**`notBefore` is necessary and NOT sufficient — pass `expectCommitSha` too, and
READ the verdict (mt#4583).** The bound above filters on the deployment's
creation TIME, and time does not identify WHICH change deployed. On a busy main
branch a NEIGHBOURING merge's deployment lands inside your window and satisfies
the bound: observed 2026-08-25, when a deployment created **ten seconds** after
a merge returned SUCCESS and belonged to the PREVIOUS merge's workflow run. The
tell was arithmetic — ten seconds cannot build a Docker image — and the falsifier
was a schema query showing the migration had not run. Passing `notBefore` did
not prevent any of it.

So pass BOTH, and read `buildIdentity` on the result:

- **`confirmed`** — the deployment names your commit. This is the only value
  that licenses "my change is deployed."
- **`mismatch`** — it names a DIFFERENT commit. A deploy happened; it was not
  yours. Do not wait for this one to change: go find your own.
- **`indeterminate`** — the record cannot answer. For a local service that is a
  fault: expect `confirmed`. **This is not a pass.** Fall through to the two
  checks below.

`session.pr.drive --postMerge` takes `mergedCommitSha` alongside `mergedAt` and
reports `buildIdentity` per service — services deploy independently, so one can
carry your merge while another still serves a neighbour's build.

**When identity is `indeterminate`, escalate to a channel that CAN answer:**

1. **Read `commit` in the service's `/health`** and check that it contains the
   merge.
2. **Assert something the CHANGE produces, not something the DEPLOY produces** —
   the migrated column present in `information_schema`, the new route
   responding, the new field in a payload. This is the strongest check available
   and the one that actually settled the incident: it is immune to which
   deployment record the wait happened to return.

**Follow-ups for inspection (not for waiting):**

- `mcp__minsky__deployment_status(service?)` — snapshot of the latest
  deployment without blocking. Useful for "is something already running?"
  checks.
- Logs are files in `~/.local/state/minsky/logs/`: `mcp-daemon-stderr.log`,
  `ops-daemon-stderr.log`, `cockpit-stderr.log`. The reviewer's log is in the
  local cluster: ask the Local production chat for it.
  (`deployment_logs` is not supported for a local service.)

**Anti-patterns to avoid:**

- Polling the application's HTTP endpoint in a Bash loop. Correctness-by-
  eventual-consistency; no failure signal until timeout.
- `ScheduleWakeup` with a guessed interval. Latency model is wrong by
  default.

**When the deploy fails:** read the service's log file, and either fix-forward
in a new PR or surface to the user with the log lines attached.

#### External-system integration live-exercise (mandatory, distinct from deploy-health)

The mechanism above (`deployment_wait-for-latest` → SUCCESS, `/health` 200) verifies the
**deploy-CRASH** class: did the container start? For a task that added or altered an
**external-system integration** — a new GitHub App permission/API scope, a new outbound
credentialed endpoint, or a new webhook subscription (per `/plan-task` gate (n) and §7a's
matching subsection) — deploy-SUCCESS is a DIFFERENT, WEAKER signal than "the feature works."
Per mem#549: `deployment_wait-for-latest` returning SUCCESS is **necessary but NOT
sufficient** — it proves the container booted, not that the external precondition is actually
provisioned and the integration call actually succeeds. The live exercise below, not `deployment_wait-for-latest` alone, is the completion signal.

**Required action for this change class:** after `deployment_wait-for-latest` returns SUCCESS,
additionally EXERCISE the named integration surface LIVE — make the actual API call, trigger the
actual webhook, exchange the actual credential — and observe the real result (success payload,
or an error like a 403 that reveals a missing precondition). This is not optional and is not
satisfied by re-reading the code or re-confirming the deploy is healthy. If §7a's PR body
recorded the change as "UNVERIFIED — live exercise deferred to §10," THIS is the point where
that deferral is discharged: run it now, before reporting the task functionally complete.

**When the live exercise fails** (e.g., a 403 revealing a missing App permission): this is the
exact signal gate (n) plan-time enumeration exists to prevent surfacing this late. Do not report
the task done. Surface the failure with the specific error, identify the missing precondition,
and either provision it now (if in scope and accessible) or escalate per `decision-defaults.mdc
§Missing MCP tool` / `User Preferences §Probe before
deferring` — do not silently downgrade to "the deploy succeeded" as the completion claim.

**Three rules this step enforces (the mt#2345 incident violated a subset):**

1. **"Applied" is the ACTION, not the OUTCOME.** `pulumi up` exit-0, a 200 from a
   config API, or an apply call returning success means the change was
   _submitted_ — NOT that the service is healthy. A deploy-touching task is not
   done until `deployment_wait-for-latest` returns SUCCESS AND the runtime shows
   the service started (a `/health` 200 or its log file showing the boot). Verify outcomes, not actions.

   **A 200 from /health is not by itself proof the RIGHT service started
   (mt#3148).** Every Minsky service is built from the same monorepo, so a
   misconfigured build can put a DIFFERENT application on the host — and it
   answers 200 exactly like the right one. mt#3142: the MCP server served the
   reviewer's host for ~1h while every reviewer route 404'd, and the status-code
   check stayed green throughout. Assert the health body's "service" field
   (minsky-cockpit / minsky-mcp / minsky-reviewer / minsky-site) via
   assertServiceIdentity() in
   packages/domain/src/deployment/health-identity.ts — not merely the status
   code. The general form: **a verification probe must be able to fail**; if the
   broken state produces the same output as the healthy one, the probe carries
   no information.
2. **A deploy-verification-tool flake is a BLOCKER, not a license to defer.** If
   `deployment_wait-for-latest` errors on an MCP transport flake, reconnect (`/mcp`) and retry — do NOT downgrade to an
   "observational" / "will-watch-future-merges" completion claim. That exact
   downgrade left mt#2345's reviewer service crash-looping for ~30 min while the
   task was reported DONE.
3. **DONE being set ≠ deploy healthy.** The at-merge handler sets DONE atomically
   at merge, BEFORE the deploy completes, so this step does NOT change DONE status.
   DONE is necessary-but-not-sufficient; the deploy-health check above is the real
   completion signal for a deploy-touching task (for an external-system
   integration: the live exercise above).
