/**
 * Canary declarations for STANDALONE (non-GUARD_REGISTRY) guards — mt#2889
 * (evaluation-loop Phase 1 completion).
 *
 * Every standalone guard's `if (import.meta.main) { ... }` entrypoint is
 * plumbing: read stdin -> call the guard's own exported PURE decision
 * function -> write output. That exported pure function IS the guard's real
 * decision logic, so calling it directly (no subprocess spawn) exercises
 * the exact production code path — mirroring the precedent every
 * standalone guard's own `.test.ts` file already establishes (e.g.
 * `block-git-gh-cli.test.ts` imports `checkDenial` directly).
 *
 * `scripts/` already has precedent for importing directly from
 * `.minsky/hooks/` (see `scripts/grant-guard-override.ts`,
 * `scripts/grant-subagent-merge.ts`).
 *
 * @see mt#2889 — this task
 * @see .minsky/hooks/canary-runner.ts — StandaloneGuardCanary, runAllStandaloneCanaries
 * @see scripts/run-guard-canaries.ts — the CLI entrypoint consuming this array
 */

import type { StandaloneGuardCanary } from "../../.minsky/hooks/canary-runner";
import { enforcementEffect, advisoryEffect, recorderEffect } from "../../.minsky/hooks/registry";

export const STANDALONE_GUARD_CANARIES: StandaloneGuardCanary[] = [
  {
    guardName: "handoff-at-work-boundary",
    // Record-only by design: it never denies and never injects, so `calibration`
    // is the outcome-shaped expectation — the record IS the effect.
    effects: [recorderEffect()],
    expects: "calibration",
    calibrationLog: "handoff-at-work-boundary",
    // The canary is what makes a LOG-ONLY guard's shipping state checkable at
    // all. It records and does nothing else, so there is no denial and no
    // injection to observe from outside; without a canary the only evidence it
    // still works would be fires appearing in a log nobody is watching, which
    // is the dormant-vs-dead ambiguity mt#3502's three-state model exists to
    // remove. Declaring the log here is ALSO what puts it on the calibration
    // sweep (`deriveCalibrationLogEntries`) — an undeclared log is written and
    // never reviewed, which for a guard whose whole v1 purpose is to be
    // reviewed would make it inert on arrival.
    check: async () => {
      const { decideBoundaryReading, DEFAULT_BOUNDARY_FILL_TOKENS } = await import(
        "../../.minsky/hooks/handoff-at-work-boundary"
      );
      // A merge at a fill above the threshold, on a MEASURED window: the exact
      // shape that would fire. No fs, no network — the decision core is pure.
      const reading = decideBoundaryReading(
        {
          tool_name: "mcp__minsky__session_pr_merge",
          tool_input: {},
          tool_result: { success: true },
        } as never,
        [
          {
            type: "assistant",
            message: {
              model: "claude-opus-5",
              usage: {
                input_tokens: 700_000,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            },
          } as never,
        ],
        DEFAULT_BOUNDARY_FILL_TOKENS
      );
      return reading?.wouldTrigger === true;
    },
  },
  {
    guardName: "pr-wait-by-timer",
    effects: [advisoryEffect(), recorderEffect()],
    expects: "calibration",
    calibrationLog: "pr-wait-by-timer",
    check: async () => {
      const { run } = await import("../../.minsky/hooks/pr-wait-by-timer");
      // A drive with a 5 second review timeout that ran out. No fs: every reader is injected.
      const rows: unknown[] = [];
      const told = run(
        {
          tool_name: "mcp__minsky__session_pr_drive",
          tool_input: { reviewTimeoutSeconds: 5 },
          tool_result: { success: true, state: "REVIEW_TIMEOUT" },
          transcript_path: "/canary.jsonl",
          session_id: "canary",
        } as never,
        {
          env: {},
          parseTranscriptFn: () => [],
          candidatesFn: () => ["/canary.jsonl"],
          readLogFn: () => undefined,
          writeRecordFn: (row) => rows.push(row),
        }
      );
      return told !== null && rows.length === 1;
    },
  },
  {
    // Injection observer: `warn` is the additionalContext-shaped expectation.
    guardName: "new-repository-branch-protection",
    effects: [advisoryEffect()],
    expects: "warn",
    check: async () => {
      const { run, PROTECT_COMMAND } = await import(
        "../../.minsky/hooks/new-repository-branch-protection"
      );
      // A GitHub MCP create call whose result names the new repository. Empty env so an
      // override in the ambient environment cannot silence the canary. No fs, no network.
      const told = run(
        {
          tool_name: "mcp__github__create_repository",
          tool_input: { name: "canary" },
          tool_response: { html_url: "https://github.com/canary-owner/canary" },
          session_id: "canary",
        } as never,
        { env: {} }
      );
      return told !== null && told.includes(`${PROTECT_COMMAND} canary-owner/canary`);
    },
  },
  {
    guardName: "block-git-gh-cli",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { checkDenial, parseCommands } = await import("../../.minsky/hooks/block-git-gh-cli");
      const parsed = parseCommands("git push origin main")[0];
      if (!parsed) return false;
      const reason = checkDenial(parsed, "bash");
      return reason !== null;
    },
  },
  {
    guardName: "require-session-for-main-workspace-edits",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { checkFilePathDenial, MAIN_WORKSPACE } = await import(
        "../../.minsky/hooks/require-session-for-main-workspace-edits"
      );
      // A file under MAIN_WORKSPACE that does not exist on disk -> the
      // conflict-marker carve-out's readFile throws -> hasMarkers=false ->
      // denied. No real file access needed (readFileSync throws ENOENT for a
      // nonexistent path), so this is safe against the real repo checkout.
      const decision = checkFilePathDenial(
        "Edit",
        `${MAIN_WORKSPACE}/mt2889-canary-nonexistent-file.ts`
      );
      return decision.denied;
    },
  },
  {
    guardName: "tasks-status-set-guard",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { checkTransition } = await import("../../.minsky/hooks/tasks-status-set-guard");
      // TODO -> DONE is not a valid transition in the canonical state machine.
      const result = checkTransition(
        "mcp__minsky__tasks_status_set",
        { taskId: "mt#0000", status: "DONE" },
        { readCurrentTask: () => ({ status: "TODO", kind: null }) }
      );
      return result.decision === "deny";
    },
  },
  {
    guardName: "validate-task-spec",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { validateSpecContent } = await import("../../.minsky/hooks/validate-task-spec");
      // Over MIN_SPEC_LENGTH_FOR_VALIDATION (100 chars), missing both
      // required headings.
      const specContent = `A canary task spec body long enough to cross the validation length threshold. ${"padding ".repeat(5)}`;
      const result = validateSpecContent(specContent);
      return !result.valid;
    },
  },
  {
    guardName: "check-generated-file-edit",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { scanFileForBanner } = await import("../../.minsky/hooks/check-generated-file-edit");
      const { GENERATED_BANNER } = await import(
        "../../packages/domain/src/rules/compile/banner-constants"
      );
      const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = mkdtempSync(join(tmpdir(), "mt2889-generated-file-canary-"));
      const filePath = join(dir, "canary-generated-output.md");
      writeFileSync(filePath, `${GENERATED_BANNER}\n\nsome generated content\n`);
      try {
        const result = await scanFileForBanner(filePath, 5);
        return result.found;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    guardName: "check-task-spec-read",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { resolveTargetTaskId, specWasSurfacedInAnyTranscript } = await import(
        "../../.minsky/hooks/check-task-spec-read"
      );
      const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = mkdtempSync(join(tmpdir(), "mt2889-spec-read-canary-"));
      const transcriptPath = join(dir, "transcript.jsonl");
      // A transcript with real activity but NO tasks_spec_get / tasks_get
      // includeSpec / spec-authoring call for the target task.
      const lines = [
        { type: "user", message: { role: "user", content: "let's start on something" } },
        {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Sure, one moment." }] },
        },
      ];
      writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join("\n"));
      // mt#4380: the same transcript PLUS a CLI spec read, as the control. Without it this canary
      // is satisfied by a guard that denies unconditionally — including one whose CLI channel has
      // silently stopped crediting anything (mem#1237: a check that cannot distinguish the broken
      // state from the healthy one is not evidence of coverage).
      const cliTranscriptPath = join(dir, "transcript-cli.jsonl");
      writeFileSync(
        cliTranscriptPath,
        [
          ...lines,
          {
            type: "assistant",
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  name: "Bash",
                  input: { command: "minsky tasks spec get mt#9999" },
                },
              ],
            },
          },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n")
      );
      try {
        const targetId = resolveTargetTaskId("mcp__minsky__session_start", {
          task: "mt#9999",
        });
        if (!targetId) return false;
        const surfaced = specWasSurfacedInAnyTranscript(transcriptPath, undefined, targetId);
        const surfacedViaCli = specWasSurfacedInAnyTranscript(
          cliTranscriptPath,
          undefined,
          targetId
        );
        // NOT surfaced -> the real guard would deny; surfaced via the CLI channel -> it would not.
        return !surfaced && surfacedViaCli;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    // Injection observer, not a blocking guard: `expects: "warn"` is the
    // additionalContext-shaped expectation (canary-runner's
    // evaluateCanaryOutcome maps "warn" to a non-empty additionalContext).
    guardName: "drive-ready-to-implementation",
    effects: [advisoryEffect()],
    expects: "warn",
    check: async () => {
      const { decideReminder } = await import("../../.minsky/hooks/drive-ready-to-implementation");
      const reminder = decideReminder(
        {
          session_id: "canary",
          cwd: "/",
          hook_event_name: "PostToolUse",
          tool_name: "mcp__minsky__tasks_status_set",
          tool_input: { taskId: "mt#0000", status: "READY" },
          tool_result: {
            success: true,
            taskId: "mt#0000",
            previousStatus: "PLANNING",
            newStatus: "READY",
            changed: true,
          },
        },
        // Injected so the canary never shells out to the CLI (mt#0000 does not exist).
        { readTaskKind: () => "implementation" }
      );
      return typeof reminder === "string" && reminder.length > 0;
    },
  },
  {
    // mt#3519. This gate had fire-log invocations (488 of them) but no canary,
    // and the canary declaration is the ONLY place a standalone guard can
    // declare its calibration log — so its two logs read as `Unmapped` while
    // the evidence they needed was already in the fire log.
    guardName: "require-execution-evidence-before-merge",
    effects: [
      enforcementEffect(),
      recorderEffect("execution-evidence-at-coverage"),
      recorderEffect("execution-evidence-test-first"),
      recorderEffect("execution-evidence-render-path"),
      recorderEffect("execution-evidence-sc-coverage"),
      recorderEffect("execution-evidence-consumer-account"),
    ],
    expects: "deny",
    // FIVE logs from one guard, every one written in-process off this same merge-gate
    // entry point: `execution-evidence-at-coverage` by the gate itself, and the other
    // four through modules it calls — `test-first-evidence.ts`,
    // `render-path-evidence.ts`, `success-criteria-coverage.ts`, and
    // `consumer-account-evidence.ts` (mt#4493). The list form exists for this (mt#3519).
    //
    // mt#4064: this declared two of the four, and the two shapes the omission takes are
    // different. `-render-path` was ON DISK, so it read as `Unmapped` — with no
    // declaration there is no invocation evidence to join, which is exactly the
    // dormant-vs-dead distinction mt#3502 built the three-state model for, and
    // `check-calibration-sweep-coverage.ts` FAILED outright because no sweep visited it.
    // `-sc-coverage` has never been written, so it was invisible to both checks and
    // would have surfaced the same way on its first fire.
    //
    // mt#4688: THIRD instance — this declared four of the five, omitting
    // `-consumer-account` when mt#4493 added that surface. The line that used to sit here
    // ("Adding a calibration surface to this guard means adding it here in the same
    // change") was correct and failed on the very next addition, which is what a
    // prose-tier fix failing looks like. It is deliberately NOT restored: the obligation
    // is now checked, by the `effects`-vs-`calibrationLog` invariant in
    // `calibration-log-declarations.test.ts`. `effects` above already names all five —
    // the two lists are the same fact written twice, so the test compares them instead of
    // asking the next author to remember.
    //
    // Note the backstop mt#4064 leaned on is currently dark: `check-calibration-sweep-
    // coverage.ts` still globs the repo `.minsky/` that mt#4748 emptied, so it reports
    // "nothing to check" and exits 0 (mt#4914). That is why this instance reached a
    // planning pass rather than a failing check.
    calibrationLog: [
      "execution-evidence-at-coverage",
      "execution-evidence-test-first",
      "execution-evidence-render-path",
      "execution-evidence-sc-coverage",
      "execution-evidence-consumer-account",
    ],
    check: async () => {
      const { checkExecutionEvidence } = await import(
        "../../.minsky/hooks/require-execution-evidence-before-merge"
      );
      const newTestFile = [{ filename: "src/canary-sample.test.ts", status: "added" as const }];

      // A PR adding a test file with NO execution evidence in the body blocks...
      const blocked = checkExecutionEvidence(newTestFile, "feat: canary sample", "## Summary\nno.");
      // ...and the same PR WITH the evidence heading does not. Both directions
      // are asserted: a check stuck at one answer passes a one-sided probe.
      const allowed = checkExecutionEvidence(
        newTestFile,
        "feat: canary sample",
        "## Testing\n\nExecution evidence:\n\n```\n5 pass 0 fail\n```"
      );
      return blocked.blocked && !allowed.blocked;
    },
  },
  {
    // mt#3519: paired with the `recordFireLogEntry` wiring added to this guard
    // in the same task — the declaration is useless without invocation
    // evidence to join to, and the evidence is unreachable without the
    // declaration. It had neither.
    guardName: "bare-prohibition",
    effects: [advisoryEffect(), recorderEffect()],
    // Calibration-mode detector (mt#3167 tracks graduation): a detected bare
    // prohibition records and warns rather than denying, so `warn` is the
    // outcome-shaped expectation.
    expects: "warn",
    calibrationLog: "bare-prohibition",
    check: async () => {
      const { decideBareProhibitionGate } = await import(
        "../../.minsky/hooks/warn-bare-prohibition-dispatch"
      );
      const dispatchWith = (prompt: string) =>
        decideBareProhibitionGate(
          { tool_name: "Agent", tool_input: { prompt } } as never,
          // Empty env so a real override in the ambient environment cannot make
          // this canary pass by suppressing the detector.
          {},
          false
        );

      // A prohibition with no basis is the class this guard exists for — since
      // mt#3167 that is the ONLY firing category, the licence-to-falsify one
      // having been retired at 8/8 measured false positives...
      const bare = dispatchWith(
        "Do not attempt to use the Railway CLI — it is blocked in this environment."
      );
      // ...and the same instruction WITH its basis is not.
      const grounded = dispatchWith(
        "Do not attempt to use the Railway CLI: `which railway` returns nothing on this host. " +
          "If that basis does not hold, say so and proceed."
      );
      return (bare.report?.bare.length ?? 0) > 0 && (grounded.report?.bare.length ?? 0) === 0;
    },
  },
  {
    // mt#4390. This guard is wired STRAIGHT from `.claude/settings.json` (two
    // entries, on `session.pr.merge` and on the gh-api bypass surface) rather
    // than through the dispatcher, so it is absent from `GUARD_REGISTRY` — and
    // it had no canary either. That left it declared on NEITHER of the two
    // surfaces `buildCalibrationLogToGuards` reads, which is the only reason
    // its log was invisible: it writes 2,666 fire-log rows under this exact
    // name, so the invocation evidence was there the whole time with no join
    // key to reach it. The coverage receipt reported `[FLAGGED] … no live fires
    // and no invocation evidence` while the log was being appended to in real
    // time, and named it on the `Unmapped` line in the same run.
    guardName: "gate-walk-provenance",
    // Record-only by design: it never denies and never warns. `fireLogDecisionFor`
    // returns "allow" unconditionally, so `calibration` is the outcome-shaped
    // expectation — the record IS the effect.
    effects: [recorderEffect()],
    expects: "calibration",
    calibrationLog: "gate-walk-provenance",
    check: async () => {
      const { classifyGateWalk } = await import("../../.minsky/hooks/gate-walk-provenance");

      // A DISCRIMINATING pair, not a single sample: the guard's whole job is to
      // tell "was this task ever gated?" apart from "we cannot tell", so a
      // canary that only exercised one branch would pass against a classifier
      // stuck on that answer.
      const gated = classifyGateWalk({
        readyEventAt: "2026-08-01T00:00:00.000Z",
        horizonAt: "2026-07-01T00:00:00.000Z",
        taskCreatedAt: "2026-07-15T00:00:00.000Z",
      });
      const ungated = classifyGateWalk({
        readyEventAt: null,
        horizonAt: "2026-07-01T00:00:00.000Z",
        taskCreatedAt: "2026-07-15T00:00:00.000Z",
      });
      // The third outcome, kept in the canary because conflating it with
      // `ungated` is the specific error this guard's own docblock warns about:
      // a task predating the horizon is unanswerable, not un-gated.
      const skipped = classifyGateWalk({
        readyEventAt: null,
        horizonAt: "2026-07-01T00:00:00.000Z",
        taskCreatedAt: "2026-06-01T00:00:00.000Z",
      });

      return (
        gated.outcome === "gated" && ungated.outcome === "ungated" && skipped.outcome === "skipped"
      );
    },
  },
  {
    guardName: "coverage-claim-path-detector",
    // Log-only (mt#4426): it writes a calibration record and returns null on
    // every path, so the record IS the effect — same shape as
    // `gate-walk-provenance` above.
    effects: [recorderEffect()],
    expects: "calibration",
    // Declared HERE and not only in `.claude/settings.json`, which is mt#4390's
    // whole lesson: a standalone guard wired only in settings.json declares no
    // log, so its records are unsweepable and `check-coverage-receipts.ts` can
    // only ever report it FLAGGED.
    calibrationLog: "coverage-claim-path",
    check: async () => {
      const { findUnresolvedCoverageClaims } = await import(
        "../../.minsky/hooks/coverage-claim-path"
      );

      // A DISCRIMINATING pair. A canary that only exercised the firing branch
      // would pass against a matcher that fires on every cited path — which is
      // precisely the naive form this detector exists to NOT be (measured 1.8%
      // precision). So the negative half is the load-bearing half here.
      const fires = findUnresolvedCoverageClaims(
        "// Coverage is exercised in scripts/verify-nonexistent.ts.",
        "src/thing.test.ts",
        () => false
      );
      // The substring trap: `transcripts/` contains `scripts/`. Largest measured
      // false-positive class, and invisible on inspection.
      const substringTrap = findUnresolvedCoverageClaims(
        "// Coverage is exercised in packages/domain/src/transcripts/turns.ts.",
        "src/other.ts",
        (p) => p === "packages/domain/src/transcripts/turns.ts"
      );

      return fires.length === 1 && substringTrap.length === 0;
    },
  },

  // -------------------------------------------------------------------------
  // mt#5080 — the deny-capable standalone guards that export an injectable
  // decision function (mt#4606 SC3). Every `check` below hands the guard's OWN
  // exported decision the input that must deny, and returns whether it did.
  // Each input mirrors a deny case the guard's own `.test.ts` already pins,
  // so a canary that starts failing names a regression that test would also
  // catch — the canary's job is to be RUN on a schedule against the shipped
  // tree (mt#4648), where the test suite is not.
  // -------------------------------------------------------------------------
  {
    guardName: "standing-goal",
    effects: [
      {
        ...enforcementEffect(),
        failurePolicy: { failurePolicy: "open", degradedPolicy: "open" },
        rationale: "Uncertain delivery or an unreadable goal must always allow the start.",
      },
      advisoryEffect(),
    ],
    expects: "deny",
    check: async () => {
      // Use the native start, real adapter and decision, but no real conversation or database.
      const { runStandingGoal } = await import("../../.minsky/hooks/standing-goal");
      const { handleGoalCall } = await import(
        "../../packages/domain/src/watch/standing-goals-call"
      );
      const { standstillKey } = await import(
        "../../packages/domain/src/watch/standing-goals-notice"
      );
      const id = "mt#100";
      const chat = "canary";
      const conversationId = "11111111-1111-4111-8111-111111111111";
      const since = Date.parse("2026-12-23T21:18:00Z");
      const toldMs = Date.parse("2026-12-24T05:19:00Z");
      const nowMs = toldMs + 1;
      const key = standstillKey(id, since, conversationId);
      const result = await runStandingGoal(
        {
          session_id: conversationId,
          tool_name: "mcp__minsky__session_start",
          hook_event_name: "PreToolUse",
          tool_input: { task: "mt#101" },
        },
        {
          index: async () =>
            JSON.stringify({
              lastLookMs: toldMs,
              validUntilMs: nowMs,
              marks: { [chat]: id },
              signals: [{ app: "claude", conversationId, chat, goalId: id, key }],
            }),
          seen: async () => null,
          remember: async () => {},
          record: () => {},
          problem: (reason) => {
            throw new Error(reason);
          },
          check: (signal, call, at) =>
            handleGoalCall(
              signal,
              call,
              {
                read: async () => ({
                  goal: {
                    id,
                    title: chat,
                    status: "TODO",
                    chat,
                    conversationId,
                    chatRunning: true,
                    createdMs: since,
                    lastWorkMs: null,
                    lastStepClosedMs: since,
                    workerRunning: false,
                    busyStretches: 3,
                    steps: [],
                    explained: new Map(),
                  },
                  record: {
                    key,
                    notice: { chat, stepIds: [] },
                    toldMs,
                    pickedUpMs: toldMs,
                    receivedMs: toldMs,
                    agent: `com.anthropic.claude-code:conv:${conversationId}`,
                    rowId: "canary",
                    body: "Standing still",
                  },
                }),
                current: async () => true,
                receipt: async () => false,
                advance: async (_row, action) => action === "pause",
              },
              at
            ),
        },
        nowMs
      );
      return result?.hookSpecificOutput?.permissionDecision === "deny";
    },
  },
  {
    guardName: "check-prompt-watermark",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { shouldDeny } = await import("../../.minsky/hooks/check-prompt-watermark");
      // Session work (a session-directory path) with no watermark, dispatched
      // to a write-capable subagent type.
      return shouldDeny(
        "Implement the fix in /Users/x/.local/state/minsky/sessions/abc/ and commit.",
        "implementer"
      );
    },
  },
  {
    guardName: "block-subagent-merge-without-grant",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { decideMergeGrant } = await import(
        "../../.minsky/hooks/block-subagent-merge-without-grant"
      );
      // A subagent (agent_id set) merging with an EMPTY grant store — the
      // default-deny D5 case.
      return decideMergeGrant("mt#0000", "agent-canary", [], Date.now()).decision === "deny";
    },
  },
  {
    guardName: "block-nested-fork-dispatch",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { decideFromPayload, GATED_SUBAGENT_TYPE } = await import(
        "../../.minsky/hooks/block-nested-fork-dispatch"
      );
      // A subagent dispatching a fork with no live read-only declaration and
      // the override unset — the mem#665 reproduction the guard was built for.
      const decision = decideFromPayload(
        {
          session_id: "canary",
          cwd: "/Users/x/.local/state/minsky/sessions/00000000-0000-4000-8000-000000000000",
          hook_event_name: "PreToolUse",
          tool_name: "Agent",
          tool_input: { subagent_type: GATED_SUBAGENT_TYPE, prompt: "look something up" },
          agent_id: "agent-canary",
        } as never,
        [],
        Date.now(),
        {}
      );
      return decision.decision === "deny";
    },
  },
  {
    guardName: "dispatch-intent-write-gate",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { decideFromPayload } = await import("../../.minsky/hooks/dispatch-intent-write-gate");
      const sessionId = "00000000-0000-4000-8000-000000000000";
      const nowMs = Date.now();
      // A subagent's session write under a LIVE read-only declaration for that
      // session — the exact write the declaration exists to contain.
      const decision = decideFromPayload(
        {
          session_id: "canary",
          cwd: `/Users/x/.local/state/minsky/sessions/${sessionId}`,
          hook_event_name: "PreToolUse",
          tool_name: "mcp__minsky__session_commit",
          tool_input: { sessionId },
          agent_id: "agent-canary",
        } as never,
        [
          {
            sessionId,
            intent: "read-only",
            issuedAt: new Date(nowMs).toISOString(),
            ttlMs: 30 * 60 * 1000,
            reason: "bounded lookup",
          },
        ],
        nowMs + 1000
      );
      return decision.decision === "deny";
    },
  },
  {
    guardName: "block-subagent-bypass-merge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { decideBypassMerge } = await import("../../.minsky/hooks/block-subagent-bypass-merge");
      // A subagent running the `gh api PUT .../merge` bypass — always denied,
      // no override exists for that audience.
      const decision = decideBypassMerge(
        {
          session_id: "canary",
          cwd: "/some/repo",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: {
            command: "gh api -X PUT /repos/edobry/minsky/pulls/1234/merge -f merge_method=merge",
          },
          agent_id: "agent-canary",
        } as never,
        {}
      );
      return decision.decision === "deny";
    },
  },
  {
    guardName: "block-out-of-band-merge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { decideOutOfBandMerge } = await import("../../.minsky/hooks/block-out-of-band-merge");
      // A PR body documenting a coupled out-of-band step — a standalone
      // trigger phrase plus a pair-required one with its partner in the same
      // paragraph — with the override unset.
      const decision = decideOutOfBandMerge(
        1234,
        "## Summary\n\nShips the service move.\n\n## Deploy\n\n" +
          "Railway config change required post-merge config flip: set rootDirectory " +
          "to services/reviewer after merge.",
        {}
      );
      return decision.decision === "deny";
    },
  },
  {
    guardName: "ask-permission-bridge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { decideAskPermission } = await import("../../.minsky/hooks/ask-permission-bridge");
      const nowMs = Date.now();
      // A main-agent command matching a live grant whose referenced ask FAILS
      // server-side verification — a fabricated or stale grant, denied.
      const decision = decideAskPermission(
        {
          session_id: "canary",
          cwd: "/some/repo",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "railway redeploy --service minsky-mcp" },
        } as never,
        [
          {
            askId: "00000000-0000-4000-8000-000000000000",
            tool: "Bash",
            commandPattern: "^railway redeploy --service minsky-mcp$",
            issuedAt: new Date(nowMs).toISOString(),
            ttlMs: 10 * 60 * 1000,
          } as never,
        ],
        () => ({ verdict: "not-approved", detail: "ask is not in an approved state (canary)" }),
        nowMs
      );
      return decision.decision === "deny";
    },
  },
  {
    guardName: "require-checks-on-bypass-merge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { dispatchBypassCheck } = await import(
        "../../.minsky/hooks/require-checks-on-bypass-merge"
      );
      // A bypass merge whose one required check has a `failure` conclusion —
      // every lookup injected, nothing fetched.
      const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
      const result = dispatchBypassCheck({
        toolName: "Bash",
        command: "gh api -X PUT /repos/edobry/minsky/pulls/1234/merge -f merge_method=merge",
        agentId: undefined,
        overrideEnvValue: undefined,
        prInfoLookup: () => ({
          ok: true,
          info: { headSha: "abcdef0123456789abcdef0123456789abcdef01", baseRefName: "main" },
        }),
        branchProtectionFetch: () =>
          ok(
            JSON.stringify({
              required_status_checks: { contexts: ["build"] },
              enforce_admins: { enabled: false },
            })
          ),
        checkRunsFetch: () =>
          ok(
            JSON.stringify({
              total_count: 1,
              check_runs: [{ name: "build", status: "completed", conclusion: "failure" }],
            })
          ),
      });
      return result.kind === "deny";
    },
  },
  {
    guardName: "require-deploy-verification-before-merge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { checkDeployVerification } = await import(
        "../../.minsky/hooks/require-deploy-verification-before-merge"
      );
      // A deploy-surface PR with no `[no-deploy-impact]` tag and no
      // `Deploy verification:` section.
      const result = checkDeployVerification(
        [{ filename: "infra/index.ts", status: "modified" }] as never,
        "feat: deploy change",
        "## Summary\nno section"
      );
      return result.blocked === true;
    },
  },
  {
    guardName: "require-growth-justification-before-merge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { checkGrowthJustification } = await import(
        "../../.minsky/hooks/require-growth-justification-before-merge"
      );
      // A `.minsky/rules/**` change growing CLAUDE.md by 3,000 bytes — above the
      // 2,000-byte threshold — with no justification marker in the body.
      const result = checkGrowthJustification(
        [{ filename: ".minsky/rules/hook-files.mdc", status: "modified", previous_filename: null }],
        "no marker here",
        103_000,
        100_000
      );
      return result.blocked === true;
    },
  },
  {
    guardName: "require-review-before-merge",
    effects: [enforcementEffect()],
    expects: "deny",
    check: async () => {
      const { validateReviewContent, PROVENANCE_MARKER_START, PROVENANCE_MARKER_END } =
        await import("../../.minsky/hooks/require-review-before-merge");
      const headSha = "abc1234567890";
      // The reviewer bot's latest structured review at HEAD concluded
      // REQUEST_CHANGES with a blocking finding, and no override resolver.
      const provenance = {
        specVerification: [{ criterion: "SC1", status: "Met", evidence: "x" }],
        docImpact: { kind: "no-update-needed", evidence: "none" },
        findings: { blocking: 1, nonBlocking: 0 },
        conclusion: { event: "REQUEST_CHANGES", summary: "one blocking finding" },
        adoptionSweep: null,
      };
      const result = validateReviewContent(
        [
          {
            body: `## Review\n${PROVENANCE_MARKER_START}${JSON.stringify(provenance)}${PROVENANCE_MARKER_END}`,
            commit_id: headSha,
            submitted_at: "2026-09-11T00:00:00Z",
            user_login: "minsky-reviewer[bot]",
          },
        ],
        "1234",
        headSha
      );
      return result.deny === true;
    },
  },
  {
    guardName: "block-github-mcp-pr-writes",
    effects: [enforcementEffect()],
    expects: "deny",
    // The hook file exports nothing; its whole decision is this ADR-026 tier-2
    // leaf in the domain (no env, no fs, no clock), which the entry point calls
    // with `input.tool_name`. Calling it here IS calling the guard's decision.
    check: async () => {
      const { checkToolDenial } = await import(
        "../../packages/domain/src/detectors/github-mcp-pr-write-denial"
      );
      return checkToolDenial("mcp__github__merge_pull_request") !== null;
    },
  },
];
