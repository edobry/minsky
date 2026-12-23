# build-claim-injection-detector

**Event:** `UserPromptSubmit` (guard-dispatcher, `GUARD_REGISTRY`)
**Scope:** the build/deploy-claim seam described in the usability-claim RFC (Part 2 + Threats)
**Mode:** calibration-first (ADR-024 ladder) — log-only, `INJECTION_ENABLED = false`
**Log:** `.minsky/build-claim-injection-calibration.jsonl` (registered in `CALIBRATION_LOG_REGISTRY`,
`reviewByDays: 30`)
**Override:** `MINSKY_ACK_BUILD_CLAIM_INJECTION=1` (plus the shared `MINSKY_HOOK_OVERRIDE` channel)
**Fail posture:** open — transcript/read/detection errors return null (silent allow)

## What it detects

A chat-only usability/delivery claim ("you can use it now," "ready to use," "it's live") has no
tool call to gate on — the claim is prose, not a tool result — so no REACTIVE detector reaches it.
This guard fires only at that seam, and only under the canonical "merged != usable" scenario: a
build/deploy-surface merge happened in-session, but no rebuild, reinstall, or deploy step has run
yet.

All three conditions must hold:

| Condition               | Signal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) build-surface merge | an in-session `*session_pr_merge` tool_use call, AND that merge's deploy-surface verdict is positive. The verdict is READ from the record written at merge time from the PR's real changed-file list — by the `require-deploy-verification-before-merge` hook and by the domain merge path as well, so non-MCP merge paths are covered; only when no record exists for the merge does it fall back to a proxy — a file-edit tool call (Edit/Write/`session_edit_file`/etc.) anywhere in the session touching a path matching `isDeploySurfaceFile` or `isLocalAppDeploySurfaceFile` (`packages/domain/src/deployment/deploy-surface.ts` — the SAME surface detection the PR-body usability-claim gate uses) |
| (b) usability claim     | the prior assistant turn's text matches one of `USABILITY_CLAIM_PATTERNS` ("you can use it now", "ready to use", "it's live", "go ahead and test", ...)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| (c) no rebuild evidence | NO `deployment_wait-for-latest`/`status`/`logs` tool call, and no Bash/`session_exec` command matching `install-local.sh`, `tauri build`/`dev`, `cargo build`, `(npm\|pnpm\|yarn\|bun) [run] build` (incl. a `build:web`-style scoped script name), `bun run dev`, or `railway up`, anywhere in the session                                                                                                                                                                                                                                                                                                                                                                                                 |

On fire it injects the claim-confidence format reminder (`claim-confidence.mdc` — "[delivery
state] — [evidential warrant + basis]"), not a block.

## Measured disposition: alive, dormant, kept

The detector is kept even though its live calibration log has never been written. The first
measurement below located the cause at condition (a); that blockage has since been cleared (see
"Re-measured" below), so the funnel figures in this section describe the pre-fix state. Three
explanations were possible — broken wiring, deterrence (the guard changed behavior), or dormancy
(the condition is rare) — and the measurements settle it:

- **Not broken.** `bun scripts/run-guard-canaries.ts --json` reports this detector PASS, so the
  full path (dispatcher → registry → `run()` → detection → calibration write) is alive.
- **Not deterrence.** `bun scripts/replay-build-claim-injection.ts --json` replays the real
  detector over recorded transcripts and reports a per-condition funnel; the funnel died at
  condition (a) in that first measurement, long before any behavioral question about claim language could arise.
- **Dormancy, with a locatable cause.** At the first measurement, condition (a)'s proxy was the
  binding constraint, for two independent reasons: `DEPLOY_SURFACE_PATTERNS` matched only deploy-CONFIG files (`infra/`,
  Dockerfiles, `railway.json`, deploy workflows), and Minsky merges in a main-agent conversation
  whose implementation edits live in a dispatched subagent's transcript, so the main transcript
  could show a merge with zero file-edit tool calls.

**Disposition: keep, with the contract anchored to `liveSinceDate: "2026-08-08"`** — the date the
canary last PROVED the invocation path alive, which is what that field dates (the 30-day window
runs to 2026-09-07). Retiring the detector would re-open the chat seam, which no other mechanism
covers at the CHAT surface — the sibling PR-body usability-claim gate covers the PR-BODY surface
only, and it reads the PR's real changed-file list from the forge, which is the signal the in-transcript proxy lacked (the detector now reads the recorded verdict
derived from it; see "Re-measured"). Keeping costs ~nothing: `INJECTION_ENABLED` is `false`, so it injects no
context and writes no records.

Per ADR-024's coverage-receipt done-gate — _"zero live fires in 7 days retroactively fails the
gate and is surfaced for review"_ — this section IS that surfacing. A condition-(a) fix is a
**Rung-1 correctness fix to a structural precondition**, not a rung escalation: ADR-024's Rung
2/3 gates concern phrase-matching recall, which is not what limited the funnel.

## Re-measured: the condition-(a) blockage is cleared

Both causes of the dormancy are addressed:

- The in-transcript proxy was replaced. The deploy-surface verdict is RECORDED from
  the PR's real changed-file list at merge time
  (`packages/domain/src/deployment/merge-deploy-surface-record.ts`), and the detector reads that
  record, falling back to the old proxy only when none exists
  (`build-claim-injection-detector.ts`). The producer is live: the store at
  `~/.local/state/minsky/merge-deploy-surface.json` accumulates merge records, and records with
  `hadDeploySurface: true` carry real application-source paths.
- `/^src\//` → `["minsky-mcp"]` is in `DEPLOY_SURFACE_SERVICE_MAP`, which addresses the
  "`DEPLOY_SURFACE_PATTERNS` matches only deploy-CONFIG files" half. Because the fallback proxy
  calls the same `isDeploySurfaceFile`, this widening applies to sessions the record store never
  saw.

**Which merge paths write the record.** There are **two writers** — the
`require-deploy-verification-before-merge` **PreToolUse hook**, and the domain merge path
(`mergeSessionPr`) — both calling the same `classifyAndRecordMergeDeploySurface` helper
(`packages/domain/src/deployment/merge-deploy-surface-record.ts`), so they cannot compute
different verdicts for the same merge. A hook-only writer would leave no record for a CLI merge, a
`gh` merge, a web-UI merge, or an agent on a harness without Claude Code hooks, and that gap
would be invisible from the read side, because a missing record is UNKNOWN and degrades to the
proxy: it looks identical to a merge that predates the producer. The store is a key→verdict map,
so the second write is an idempotent overwrite rather than a duplicate entry. The hook's write is
retained deliberately: the thin-hooks RFC moves this logic hook→daemon, but that removal belongs
to the phase that stands up the daemon path. **The consumer** reads a missing record as UNKNOWN
and falls back to the proxy, which is what keeps a write failure from ever asserting a wrong
verdict.

Replay funnel with the recorded-verdict reader and the `src/` mapping in place (all transcripts
since 2026-07-23; 996 sessions, 3,664 evaluation points):

| Blocked at                                                                  | Sessions |
| --------------------------------------------------------------------------- | -------- |
| (a) no in-session `*session_pr_merge` tool_use                              | 735      |
| (a) merged, but no deploy surface                                           | 101      |
| (b) merge + surface, but no usability claim                                 | 143      |
| (c) all three met → suppressed by real rebuild evidence (**true negative**) | 9        |
| **would fire**                                                              | **8**    |

143 sessions now reach the phrase test, so condition (b) has a real denominator. The split
between the recorded-verdict reader's and the `src/` mapping's contributions is **unmeasured**:
separating them would need a control run against the pre-widening patterns.

**The live log is still empty, and that is not evidence about the live path.**
`.minsky/build-claim-injection-calibration.jsonl` does not exist, so the detector has never matched
in production. `appendCalibrationRecord` has exactly one call site
(`build-claim-injection-detector.ts`), below the `if (!result.matched) process.exit(0)` guard —
so an absent file means "never matched," not "matched and failed to write." The 8 would-fire
sessions all ended before both fixes were in place, so no session that fires under current code
has actually RUN under current code. Read the empty log as exposure-limited, not as a dead
detector.

**What this means for the review window.** The funnel no longer dies at a structural
precondition upstream of any phrase test. A further zero-fire window therefore becomes a question
about `USABILITY_CLAIM_PATTERNS` recall — an ADR-024 **Rung-2** question, which that ADR
evidence-gates on "a measured recall-miss rate." The replay funnel supplies the denominator such a
measurement would need; it does not nominate the escalation.

Reproduce with:

```
find ~/.claude/projects -name '*.jsonl' -newermt '2026-07-23' -print0 \
  | xargs -0 bun scripts/replay-build-claim-injection.ts --json
```

## Known v1 limitation

"Merge succeeded" is approximated as "a `*session_pr_merge` tool_use call is present in the
session" — the transcript does not reliably expose a structured, tool_use_id-correlated
merge-result payload this detector can confirm success from. Since this is a non-blocking,
calibration-first injection, a false fire on a FAILED merge attempt is an acceptable v1 cost,
reviewed via the calibration log — the same posture code-mechanism-assertion-detector's own
"Known v1 limitation" note documents for its own approximation.

## Record shape

```json
{
  "timestamp": "…",
  "session_id": "…",
  "matchedPhrases": ["you can use it now"],
  "deploySurfaceFiles": ["cockpit-tray/src-tauri/src/main.rs"]
}
```

Diversity axis for the calibration-review cadence machinery: distinct matched phrases (same
shape family as `causal-premise`).

## Graduation

Injection (the reminder text in `buildInjectionReminder`) activates only after a
`/calibration-review` pass on the accumulated log shows an acceptable false-positive rate — per
the ADR-024 detector ladder. The registry entry declares `reviewByDays: 30`, so the
never-reviewed-aging leg of the calibration-review machinery forces a disposition ask within 30
days even if fire volume stays low.

## Coordination with the PR-body usability-claim gate

This detector owns ONLY the `UserPromptSubmit` chat-seam injection. The sibling PR-body gate owns
the pre-merge PR-body usability-claim block and the cockpit-tray-dev env-mutation skill step.
All three reuse the same `deploy-surface.ts` surface detection — one detection source of truth,
three distinct enforcement surfaces (chat / pre-merge PR body / verification skill).

## Origin

The usability-claim RFC (Part 2 + Threats) is the design record naming this seam as uncovered by
every reactive detector in the corpus (pre-narration, causal-premise, tool-boundary evidence gate,
prod-state).
