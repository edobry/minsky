# Playbook: a required CI check never ran

This covers the **"check absent" class**: a required GitHub Actions check (e.g. `build`,
`bundle-boot-smoke`) shows **zero** `check_runs` for the PR's current HEAD commit — as opposed to
a check that ran and failed, or a check that's still queued/in-progress. It is a distinct failure
signal from **"review didn't post"** (the reviewer-bot webhook-miss class — see
`.minsky/skills/merge-coordination/skill.ts` §7a) even though both are event-delivery misses and
both can co-occur. Treat them independently; the recovery for one does not necessarily fix the
other.

Typical presentation: two consecutive pushes to a branch produce zero Actions runs, after an
earlier push to the same branch got full CI. See `## Root cause` below for how to diagnose it.

## 1. Discriminate before you recover

**Zero `check_runs` is ambiguous.** Before assuming "GitHub missed the webhook," rule out the
cheaper, more common causes first — each needs a _different_ fix, and the wrong fix wastes cycles
or actively harms the PR (an empty-commit nudge or a rebase both invalidate a standing reviewer
APPROVE, so don't fire one speculatively).

1. **Read the PR's actual HEAD SHA and query check-runs for exactly that SHA** —
   `mcp__minsky__forge_check_runs_list` or `mcp__minsky__forge_ci_run_list branch:<branch>`.
   Confirm the SHA you're investigating is truly the current HEAD (a stale mental model of "the
   latest push" is a common self-inflicted error mid-iteration).
   `forge_check_runs_list` also lists a workflow run that is waiting but has no job yet, as
   `<workflow> (workflow run)` and in `pendingWorkflowRuns`. Such a run was dispatched, so it is
   not this class.
2. **Check `mergeable_state` before concluding "webhook miss."** `dirty` (real conflict) or
   `behind`/`unknown` means GitHub cannot form the PR's merge ref and therefore never dispatches
   `pull_request`-triggered workflows at all — this looks identical to a webhook miss (zero
   `check_runs`) but the fix is completely different (`session_update` to bring the branch current,
   not any of the nudges below). Empty-commit nudges do **nothing** for this case and each one
   burns a reviewer-approval cycle for no benefit. The merge-gate hook itself makes
   this distinction.
3. **Only once `mergeable_state` is `clean` (or `blocked` solely on the missing check) AND
   check-runs for the current HEAD are genuinely empty** do you have the "check never ran" class
   this playbook covers.

## 2. Root-cause hypotheses to weigh (config vs. transient vs. push-mechanics)

Before or alongside re-triggering, it's worth knowing _why_ — both to pick the right recovery and
because a structural cause (vs. a one-off transient) should be filed as a bug, not just worked
around.

- **Workflow-file trigger misconfiguration** (`paths`/`paths-ignore` filter excluding the changed
  files, wrong `branches:` filter, a `concurrency` group silently absorbing the run). Check the
  workflow file's `on:` block directly. This repo's `ci.yml` and `bundle-boot-smoke.yml` have no
  `paths:` filter. Both have a `concurrency:` group, which explains two cases that are not this
  class. On a PR, a newer push cancels the running workflow. That run stays in the run list as
  `cancelled`, and the new HEAD gets its own. On `main`, a run that still waits is replaced by the
  next push before any of its jobs start, so that commit has **zero** `check_runs` although nothing
  went wrong (see [ci-workflows.md](./ci-workflows.md) §Runs on `main`). For both, look for the
  `cancelled` run with `mcp__minsky__forge_ci_run_list`: a missed event leaves no run at all.
- **A genuine GitHub-side incident.** Check https://www.githubstatus.com/ — but query the actual
  incident **history/API**, not just the current homepage banner (the banner only reflects status
  _now_, not status at the time you're investigating). Compare the incident's start and end times with the affected commit's push time, and check which
  GitHub service the incident covered: an incident scoped to a different service (for example a
  Codespaces-only degradation) or hours away from the push does not explain missing Actions runs.
  A REST API degradation is a _different_ mechanism than this playbook's zero-workflow-run class: it
  produces HTTP 503 "Unicorn" pages on `gh`-CLI check-run/PR reads rather than a missing dispatch
  (see `## Related-but-distinct family` below).
- **Push-authentication path (a hypothesis to test, not a confirmed cause).** See
  `## Root cause` below — `session_commit`'s push conditionally uses a GitHub App installation
  token, silently falling back to system-keychain credentials on any token-resolution failure, and
  keychain-credential pushes are documented (in this repo's own `push-operations.ts`) to not
  reliably trigger `pull_request` workflows.
- **Rapid-force-push ref races.** Two force-pushes to the same ref in quick succession can cause
  GitHub to process only the later one, silently dropping the dispatch for the discarded ref
  update. Rule it out by checking push shape: normal fast-forward pushes (no `--force`), with an
  empty-commit wake that was a deliberate, manually-triggered follow-up after noticing a first miss
  rather than a rapid double-push, cannot be a ref race.

## 3. Legitimate re-trigger options, in preference order

Only proceed here once §1's discriminator confirms a genuine "check never ran" (not
dirty/behind, not still-queued, not a real failure).

1. **Re-run failed jobs (`forge_ci_run_rerun`, failed-jobs mode) — NOT applicable to this class.**
   `forge_ci_run_rerun` re-runs failed jobs of a run that **exists**. If check-runs are genuinely
   zero, there is no run to re-run — skip straight to the options below. (Use `forge_ci_run_rerun`
   instead when the discriminator in §1 finds a run that _completed with a failure conclusion_ —
   that's the "check failed" class, not "check never ran.")
2. **Rebase-on-main repush** (`mcp__minsky__session_update`, even when it's a no-op merge because
   the branch is already current, followed by a fresh push). Lowest blast radius of the
   push-based options: it also resolves the `mergeable_state: behind`/`dirty` case from §1 if that
   was actually in play. Cost: a fresh push invalidates any standing reviewer APPROVE, requiring a
   fresh review round.
3. **Empty-commit wake** (`session_commit` with `noFiles: true, noStage: true`) — for the genuine
   webhook-miss sub-case only (mergeable state was already clean; this isn't fixing staleness,
   it's just nudging GitHub to re-deliver). Empirically effective roughly half the time — if it doesn't fire CI on the first try, don't loop it repeatedly; move to the next
   option. Same cost as above: invalidates a standing reviewer APPROVE.
4. **`workflow_dispatch`, where the workflow defines it — diagnostic value only, verify before
   relying on it for merge-gate purposes.** Both `ci.yml` and `bundle-boot-smoke.yml` in this repo
   declare a `workflow_dispatch:` trigger. `ci.yml`'s own inline comment is
   explicit: a manually-dispatched run **does not satisfy GitHub branch protection's required
   status check**, because manual runs aren't `pull_request`-triggered events — branch protection
   matches on triggering context, not just check name + SHA. Confirm the workflow itself isn't
   broken (i.e., rule out a workflow-file bug as the cause) with:

   ```bash
   gh workflow run <file> --ref <branch>
   ```

   Do not expect this alone to unblock a PR-merge gate that requires the `pull_request`
   event class. Note: a **SHA-scoped** custom gate that reads check-runs by commit SHA regardless
   of triggering event (e.g. this repo's `bundle-boot-smoke` PreToolUse evaluator, which queries
   `commits/<sha>/check-runs` with no event-type filter) may accept a `workflow_dispatch`-produced
   `check_run` even though native branch protection would not — this is plausible from the gate's
   own read-path but has not been empirically verified; treat it as worth trying, not as guaranteed.

5. **Close and reopen the PR.** The heaviest-weight option: forces a fresh `opened` event and
   reliably re-dispatches every `pull_request`-triggered workflow cleanly. Reserve for cases where
   options 2–4 have been tried and failed, since it disrupts review-thread continuity and forces a
   full fresh reviewer pass (not just a re-review — a genuinely new review sequence).

## 4. When to wait instead of acting

If §2's incident check finds an active, confirmed GitHub incident overlapping the affected commit's
push time — query `https://www.githubstatus.com/api/v2/incidents.json` (or the summary endpoint)
for the actual time window, not just the current banner — the correct response is to **wait** for
the incident to resolve and then re-verify, not to cycle through the re-trigger options above (they
won't fix a GitHub-side outage, and repeated empty-commit nudges during an active incident just
burn reviewer-approval cycles for nothing). Re-check check-runs for the SHA once the incident's
status moves to `resolved`.

## 5. Last resort: bypass overrides

`MINSKY_SKIP_BUNDLE_SMOKE=1` and `MINSKY_SKIP_REQUIRED_CHECKS=1` exist for exactly the case where
none of the above converges and a human operator has independently verified the underlying
property the check would have verified (e.g., manually confirmed the bundle boots locally). They
are **not** a first resort:

- Verify CI's actual state on the current HEAD
  (using §1's discriminator) before invoking either override — the override should follow from a
  _confirmed_ "genuinely never ran / genuinely can't be verified" state, not from impatience.
- **Never bypass a check whose true state is unverifiable** (e.g. `gh` transport itself is
  returning errors and you cannot determine whether the check would have passed or failed — this
  is a distinct, not-yet-handled gap: when `gh`'s transport is degraded, there is currently
  no reachable mid-session override path that confirms "verified green out-of-band" rather than
  just blindly skipping the check). If you cannot determine the true state, escalate/wait rather
  than bypass blind.
- Both env vars are launch-time-only (not settable mid-session) by design — see
  `docs/architecture/hooks/bundle-boot-smoke-gate.md` and `CLAUDE.md §Hook Files`. The ADR-028 D8
  grant-file channel is the pattern for a mid-session-reachable, audited override; extending that
  channel to this specific transport-failure gap is not done yet.

## Related-but-distinct family

This playbook covers **GitHub Actions never dispatching a workflow run** (zero `check_runs`
created). It does NOT cover:

- **Reviewer-bot webhook misses** (the review never posts) — see
  `.minsky/skills/merge-coordination/skill.ts` §7a; same event-delivery-miss shape, different
  system (the `minsky-reviewer[bot]` webhook receiver, not GitHub Actions), different failure history.
- **`gh`-CLI transport failures reading _existing_ check-run/PR state** (HTTP 503s, rate limits,
  mislabeled errors) during merge-gate evaluation — a GitHub REST degradation produced
  exactly this. That family is about
  **reading** already-created state unreliably; this playbook is about the workflow run **never
  being created** in the first place.

## Root cause

**Checks that separate the explanations:**

- `forge_ci_run_list branch:<branch>` returning zero runs across every workflow in the repo (not
  just one) is consistent with a genuine dispatch miss, not a single misconfigured workflow.
- Neither `ci.yml` nor `bundle-boot-smoke.yml` has a `paths:` filter, so no commit — including an
  empty commit or one touching only `src/cockpit/web/pages/` files — can be excluded by path.
- No `concurrency:` group exists on `ci.yml` or `bundle-boot-smoke.yml`, so a cancellation-based
  explanation is ruled out (and would in any case leave a `cancelled` run record, not zero
  records).
- GitHub's incident history for the push window: no overlapping incident covering Actions rules
  out a GitHub-side outage.
- Push shape: normal fast-forward pushes (not force-pushed), with any empty-commit wake being a
  deliberate follow-up after the first miss rather than a rapid back-to-back push, rule out a
  ref race.

**Hypothesis to test (grounded in code, not confirmed by a runtime log):** `session_commit`'s push path (`packages/domain/src/session/session-commands.ts`,
~lines 383–401) conditionally resolves a GitHub App installation token via
`tokenProvider.getToken("implementer")`, gated on `tokenProvider?.isServiceAccountConfigured()`. On
any failure to obtain the token, it logs a `log.warn` and **silently falls back to system-keychain
credentials** for the push. Per this repo's own `push-operations.ts` (lines
105–108): pushing with the App token "triggers `pull_request` workflows (unlike `GITHUB_TOKEN` or
system-keychain credentials)" — i.e., the keychain-credential fallback path is documented in this
codebase as unreliable for triggering downstream workflow dispatch. If earlier pushes
on the same branch got full CI while later ones did not, the failure is intermittent per-push rather
than a standing misconfiguration — consistent with this class of trigger drop being intermittent,
not 100% systematic.

Confirming it for a specific push needs that push's runtime log (the
token-fallback warning is a `log.warn` on the MCP server process, and a persisted server log may not
exist). The warning is also a structured,
queryable signal: the fallback emits a structured warning event
(`session.commit.push_credential_fallback`) and the `session_commit` result carries a
`credentialPath` field (`app-token` / `keychain-unconfigured` / `keychain-fallback`), so a recurrence
can be confirmed directly from the tool result rather than inferred from code-reading.

The fallback is deliberately narrow — it fires only
on a permission-denial phrase co-occurring with a 403, so that a deliberate server-side block is
never converted into a successful push under a different identity — and an App-token push that
fails outside that signature is not retried under another identity; it emits
`session.commit.push_fallback_declined` carrying git's reason. Without that event a declined push
would look in the logs like a fallback that never ran. So when diagnosing this class, the
absence of `session.commit.push_credential_fallback` does not mean "the fallback logic did not
run": check for the declined event too, and read its `reason`.

## Cross-references

- The root-cause instrumentation: a loud structured fallback warning plus `credentialPath` in the
  `session_commit` result.
- The merge-gate hook carries the `mergeable_state` discriminator.
- The reviewer-webhook-miss / redeploy-drain sibling family (distinct system, same
  event-delivery-miss shape).
- The `gh`-CLI transport-degradation family (distinct mechanism: reading existing state unreliably,
  not failing to create it).
- `.claude/hooks/require-review-before-merge.ts` — the merge-gate hook; its
  `evaluateBundleBootSmokePresence` function already implements the "check absent" vs "check
  failed" vs "still running" vs "API/parse failure" distinction this playbook assumes (see
  `docs/architecture/hooks/bundle-boot-smoke-gate.md`'s "Four denial classes").
- `.minsky/skills/merge-coordination/skill.ts` §7a — the reviewer-webhook-miss sibling ladder;
  cross-linked from there back to this file.
