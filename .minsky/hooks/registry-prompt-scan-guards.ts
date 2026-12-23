// Registry entries for the turn-scan detector family (mt#2652 Phase 2a, plus
// the detectors authored onto the framework after it).
//
// ## The family boundary
//
// These are the `UserPromptSubmit` guards that read THE AGENT'S OWN
// just-completed turn — its prose, its tool calls, or both — and report on what
// they find. That is the mirror of `registry-prompt-injection-guards.ts`, whose
// members read the world and inject context; here the transcript is the input
// and the agent's own output is the subject.
//
// One member sits at the edge of that boundary and is worth naming rather than
// hiding: `guard-health-escalation-detector` reads the guard-health JSONL log,
// not the transcript. It is kept here — in its original position — because it
// is still a turn-boundary REPORT to the agent, and because relocating it would
// change the order of a co-firing set, which is the one thing this move must
// not do (see ## Order below).
//
// Most of these ship calibration-first under ADR-024's ladder: their triggers
// are behavioral phrases in the agent's own prose, which is exactly the surface
// that ladder was written for, and which a paraphrase can escape.
//
// ## Order
//
// The array order here is the original `registry.ts` order, unchanged, and the
// family spreads into `GUARD_REGISTRY` immediately after
// `PROMPT_INJECTION_GUARDS` — so the full 24-guard `UserPromptSubmit` sequence
// is byte-identical to what it was before mt#4115 split the file. No guard here
// is `denyCapable`, so nothing short-circuits, but preserving the order is what
// makes the move provably behavior-neutral instead of merely argued.
//
// `operator-deferral-ask-surface` used to sit in the middle of this block and
// now lives in `registry-delegation-guards.ts`. It is a `PreToolUse` guard on
// `AskUserQuestion`, so it never dispatched with these in the first place —
// `getGuardsForEvent` filters by event before matcher.
//
// ## Why a family module
//
// See `registry-task-create-guards.ts`'s header for the `max-lines` history
// this split resolves (mt#4115).

import { ACTION_REQUEST_PRIORITY, advisoryEffect, recorderEffect } from "./registry-effects";
import {
  userPromptLine,
  toolUseLine,
  toolResultLine,
  assistantTextLine,
} from "./canary-transcript";
import type { GuardRegistration } from "./registry";

export const PROMPT_SCAN_GUARDS: readonly GuardRegistration[] = [
  {
    name: "substrate-bypass-detector",
    effects: [
      advisoryEffect(
        "additionalContext",
        "live for unencoded commitments/retro-prose/DB-bypass; the post-merge instruction leg is log-only — one additionalContext effect covers both since the split is per finding class, not per output shape."
      ),
      recorderEffect(),
    ],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    // mt#3519: this guard writes `.minsky/operator-instruction-trigger-calibration.jsonl`
    // (the mt#2303 surface), whose name matches neither the guard nor the file.
    // Undeclared, the coverage-receipt check had no invocation evidence for that
    // log and could only report it as unmapped.
    calibrationLog: "operator-instruction-trigger",
    module: () => import("./substrate-bypass-detector").then((m) => ({ run: m.run })),
    timeoutMs: 15000,
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#3485: 1600 -> 650 (measured 563 + headroom). The accretion the mt#3479
    // note named is now located and removed: the builder used to emit ALL five
    // remediation bullets on every fire, so 768 of its 1518 chars were
    // instructions for surfaces the turn never tripped. It now renders only the
    // matched surfaces' remediation, and the rationale + incident narration
    // moved to REMEDIATION_BY_SURFACE's doc comment. Canary-sample convention,
    // per this file's other annotations: a multi-surface fire renders more
    // (measured 1254 at three surfaces) and is bounded by the merged budget.
    attentionCost: { denialMessageSizeChars: 650, optionCount: 4 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "I'll save this insight for later." }],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "warn",
    },
  },
  {
    // mt#3601, speaking since mt#6093. Checks that a retrospective produced the
    // parts its triage level requires — in the chat or in a file, task or memory
    // the closing message links — and sends ONE note naming what is missing. The
    // unread-task-id finding stays record-only.
    //
    // `UserPromptSubmit`, not `Stop`, per ADR-031: this detector is
    // tool-inspecting (it reads the turn's `tool_use` blocks for the Skill
    // invocation and for `tasks_status_get` calls), and tool calls are read at
    // the moment of MAXIMUM transcript flush.
    name: "retrospective-completeness-detector",
    effects: [advisoryEffect(), recorderEffect()],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    module: () => import("./retrospective-completeness-detector").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    calibrationLog: "retrospective-completeness",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // A ceiling, not a sample: the part names are a closed set of nine, and the
    // one free piece — a file path — is cut to 160 chars and one path. A turn
    // with several retrospectives gets ONE note that spells out two of them
    // (510 chars at most for one, 526 for several; both pinned by a test).
    attentionCost: { denialMessageSizeChars: 560, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt6093-canary-transcript" },
      transcriptLines: [
        { type: "user", uuid: "mt6093-canary-prompt", message: { role: "user", content: "go" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "mt6093-canary-skill",
                name: "Skill",
                input: { skill: "retrospective" },
              },
              {
                type: "text",
                text: "### Triage\nProcess failure — a made-up skipped check.\n\n### Incident\nA made-up count was wrong.",
              },
            ],
          },
        },
        { type: "user", message: { role: "user", content: "next" } },
      ],
      expects: "warn",
      // The note is sent once per retrospective and remembered per session, so
      // each run needs a session of its own, and forgets it afterwards.
      setup: (_mod, _ctx, tempDir) => ({
        session_id: `mt6093-canary-${tempDir.replace(/[^A-Za-z0-9]/g, "")}`,
      }),
      cleanup: async (input) => {
        const { clearNoteStore } = await import("./retrospective-completeness-detector");
        if (input.session_id) clearNoteStore(input.session_id);
      },
    },
  },
  {
    name: "retrospective-trigger-scanner",
    effects: [advisoryEffect(), recorderEffect()],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    module: () => import("./retrospective-trigger-scanner").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    calibrationLog: "retrospective-trigger",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    attentionCost: { denialMessageSizeChars: 500, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "I owe you an apology for that mistake." }],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "warn",
    },
  },
  {
    name: "pre-narration-detector",
    // mt#4286: quieted to log-only per ask#9219, so the advisory effect is gone
    // and only the recorder remains — matching `causal-premise-detector` below.
    // The guard still detects and still writes its calibration record; mt#4256
    // is the retirement condition for the quieting.
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./pre-narration-detector").then((m) => ({ run: m.run })),
    renderProbe: () => import("./pre-narration-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "pre-narration",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#3485: 1100 -> 650 (measured 581 + headroom). The mt#3479 note here
    // named the inline claim taxonomy as the trim target; measurement falsified
    // that — the two enumerations were ~128 of 1029 chars (12%). The length was
    // in the rationale paragraph and its restatement inside the directive, both
    // of which the authoring standard keeps out of advisory text; they now live
    // in buildReminder's doc comment. The matched-claim evidence is untouched.
    //
    // mt#4286: 650 -> 1800. The 650 above was measured against the ONE-match
    // canary below (581 chars), and this guard emits one line PER MATCHED
    // CATEGORY — so 650 was never its worst case, only its cheapest. MEASURED
    // via the new `renderProbe`: 1753 at all 4 `OUTCOME_CATEGORIES` matching
    // with each phrase at the 200-char `MATCHED_PHRASE_MAX_CHARS` cap, 2.7x the
    // declared figure. Unlike its `causal-premise` / `operator-deferral`
    // siblings this is a proved CEILING rather than a saturated sample: both
    // axes are bounded (one match per category; phrase length capped), so 1800
    // is 1753 plus headroom and not a guess. The understatement was invisible
    // while the guard injected, because `guard-feedback-shape.test.ts` measured
    // the one-match canary; it is visible now only because the probe exists.
    //
    // This number no longer feeds `MERGED_CONTEXT_BUDGET_CHARS` — declaring a
    // `renderProbe` excludes a guard from that bucket (mt#4002), which is
    // correct here: a quieted guard contributes zero chars to any real turn.
    // Un-quieting must re-derive that constant against 1753, NOT 650.
    attentionCost: { denialMessageSizeChars: 1800, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "I created the PR and it's ready." }],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      // mt#4286: `calibration`, not `warn` — the guard is log-only now. Asserting
      // the calibration outcome rather than `additionalContext` also means a
      // future INJECTION_ENABLED flip does not silently break this canary; it
      // would simply gain an ADDITIONAL warn outcome. Same reasoning the
      // `causal-premise-detector` canary below records for itself.
      expects: "calibration",
    },
  },
  {
    name: "causal-premise-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./causal-premise-detector").then((m) => ({ run: m.run })),
    renderProbe: () => import("./causal-premise-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "causal-premise",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#2889: INJECTION_ENABLED=false — this detector is calibration-first
    // (dormant by flag). The canary asserts the calibration outcome, not
    // additionalContext, so a future INJECTION_ENABLED flip doesn't silently
    // break this canary (it would simply gain an ADDITIONAL warn outcome).
    // MEASURED via `renderProbe` (mt#4002): 1518 at 8 matched phrases. Was 550,
    // never checked against real text because this guard injects nothing. The
    // count axis is UNCAPPED (one line per hit), so this is a saturated sample,
    // not a proved ceiling — capping it is this guard's own follow-up.
    attentionCost: { denialMessageSizeChars: 1550, optionCount: 2 },
    canary: {
      // No `session_id` here on purpose: `baseCanaryInput` already stamps
      // `mt2889-canary-session` on EVERY canary (`canary-runner.ts:175`), and
      // that literal is what lets a canary-written row be filtered out of a
      // denominator — relevant since mt#3743, because this guard now writes an
      // evaluation record on every turn it reaches a verdict on. Setting it
      // again here would be a redundant restatement of the shared default.
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "The branch name got mangled due to the encoding configuration in the client library.",
              },
            ],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "calibration",
    },
  },
  {
    // mt#3918. Full contract in the module's header; matcher in
    // `packages/domain/src/detectors/negative-existence-claim.ts`.
    name: "negative-existence-claim-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./negative-existence-claim-detector").then((m) => ({ run: m.run })),
    renderProbe: () =>
      import("./negative-existence-claim-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "negative-existence-claim",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // MEASURED via `renderProbe`: 1650 saturated (was 1559 / declared 1600
    // before mt#4362 added the scope leg — the worst case now poses a SUBTREE
    // search rendering a path at its 60-unit cap, which the old figure did not
    // include). Raised to match the measurement rather than trimming the render:
    // the declaration exists to describe the real worst case, and the mt#3479
    // ceiling test is what caught the drift. Claim axis posed at its bound
    // (7 patterns); the DONE-task-id axis is UNCAPPED, so this is a sample, not
    // a ceiling — `render-probe-sample`, and a cap is owed before injection.
    attentionCost: { denialMessageSizeChars: 1700, optionCount: 2 },
    // Calibration-first: the canary asserts `calibration`, not additionalContext,
    // so a later INJECTION_ENABLED flip gains an outcome rather than breaking it.
    // It cites mt#2677 — a really-DONE task — which makes it deterministic in
    // BOTH lookup states: the check passes with a database, and without one the
    // lookup returns null and conjunct 3 fails TOWARD firing. A nonexistent id
    // would fire only in the second state.
    canary: {
      input: { transcript_path: "mt3918-canary-transcript" },
      transcriptLines: [
        userPromptLine("first turn"),
        toolUseLine("toolu_canary_search", "Grep", { pattern: "progress" }),
        toolResultLine("toolu_canary_search", "src/mcp/server.ts:214: progress"),
        toolUseLine("toolu_canary_artifact", "mcp__minsky__tasks_create", {
          spec: "There are zero production call sites for the progress mechanism mt#2677 shipped.",
        }),
        userPromptLine("second turn"),
      ],
      expects: "calibration",
    },
  },
  {
    // mt#2428. Full contract in the module's header; matcher in
    // `packages/domain/src/detectors/secret-request-in-chat.ts`.
    name: "secret-request-in-chat-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./secret-request-in-chat-detector").then((m) => ({ run: m.run })),
    renderProbe: () => import("./secret-request-in-chat-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "secret-request-in-chat",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // MEASURED via `renderProbe`. The match axis is UNCAPPED — one line per
    // matched pattern per surface — so this is a saturated sample, not a proved
    // ceiling (`render-probe-sample`), and a cap is owed before injection is
    // ever enabled.
    attentionCost: { denialMessageSizeChars: 1700, optionCount: 2 },
    // Calibration-first: asserts `calibration`, not additionalContext, so a
    // later INJECTION_ENABLED flip gains an outcome rather than breaking this.
    //
    // The canary sentence is a DEPOSIT verb with no describing frame and no
    // negation, so it exercises the fire path rather than a suppression — the
    // suppressions have their own unit tests, and a canary that silently
    // suppressed would assert nothing.
    canary: {
      input: { transcript_path: "mt2428-canary-transcript" },
      transcriptLines: [
        userPromptLine("first turn"),
        assistantTextLine("Paste your bot token here and I'll wire up the sink."),
        userPromptLine("second turn"),
      ],
      expects: "calibration",
    },
  },
  {
    name: "code-mechanism-assertion-detector",
    effects: [
      advisoryEffect(
        "additionalContext",
        "live in chat per hook-observers.mdc; comments/durable-artifact surfaces are log-only. One additionalContext effect covers the live surface, one recorder effect covers all three (the canary exercises the recorder path only)."
      ),
      recorderEffect(),
    ],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./code-mechanism-assertion-detector").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    calibrationLog: "code-mechanism-assertion",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#3002: INJECTION_ENABLED=true — LIVE since 2026-07-21, no longer
    // dormant (the mt#2889 calibration-first gate flipped after the
    // mt#2483 calibration-review sweep disposed the residual FP rate).
    // Canary below still asserts calibration (the calibration-log write),
    // not warn — it does not assert the absence of additionalContext.
    attentionCost: { denialMessageSizeChars: 600, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "`executeCommand` clamps maxBuffer to 10MB." }],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "calibration",
    },
  },
  {
    name: "ask-routing-deferral-detector",
    effects: [advisoryEffect(), recorderEffect()],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    module: () => import("./ask-routing-deferral-detector").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    calibrationLog: "ask-routing-deferral",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#4234: was 600, measured against the one-match canary below while the
    // guard can render TWO classes at once. The saturated render is 1121, posed
    // by the `worstCaseCanary` below and equal to it exactly — not rounded up,
    // so lowering this by 1 fails `guard-feedback-shape.test.ts` and the number
    // stays a measurement rather than an estimate.
    //
    // TRIM-VS-RAISE, decided and recorded per `guard-feedback-authoring.mdc`
    // ("trim the text — raising the annotation is the escape hatch, not the
    // fix"). BOTH were done, and the order matters: the phrase cap
    // (`MAX_RENDERED_PHRASE_CHARS`) is the trim, and it is what makes a ceiling
    // possible at all — before it, `matchedPhrase` interpolated an unbounded
    // regex span and the render grew 1:1 with the agent's own prose (2350 chars
    // from one run-on sentence). With the cap the render is FLAT at 1022 for
    // that same input regardless of its length.
    //
    // The directive PROSE was deliberately NOT trimmed, which is the part that
    // still costs budget: the two-class fixed body is 879 chars on its own, so
    // no phrase cap can bring this under 600. Rejected because the two
    // paragraphs are this guard's entire payload — each names the specific
    // remedy the agent must run (`asks_create` / `/classify-before-deferring`)
    // — and because three tune tasks (mt#4201, mt#3932, mt#4175) are in flight
    // on this same detector. Rewriting what it SAYS while they change what makes
    // it FIRE would collide; a render-size task should not redesign the
    // guidance. If the budget pressure is judged too high, trimming the prose is
    // the follow-up, not raising this number again.
    //
    // BUDGET CONSEQUENCE, re-derived by hand (this guard is IN the bucket since
    // mt#4286 gave it `pre-narration`'s vacated fifth slot): the top five
    // ACTUALLY-injecting UserPromptSubmit guards become dispatch-watchdog 1750,
    // guard-health 1300, ask-routing-deferral 1121, substrate-bypass 650,
    // code-mechanism-assertion 600 = 5421, plus the 1190 floor and 16
    // separators — so `MERGED_CONTEXT_BUDGET_CHARS` moves 6106 -> 6627. Changed
    // there in the same PR; `dispatcher.test.ts` pins it and the pre-commit
    // gated runner excludes `.minsky/hooks/**`, so run it explicitly.
    attentionCost: { denialMessageSizeChars: 1121, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "That decision is yours to make." }],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "warn",
    },
    // mt#4234. Saturates BOTH axes the ordinary canary leaves un-posed: both
    // classes matching at once, and each phrase past `MAX_RENDERED_PHRASE_CHARS`
    // so the cap is what bounds the line.
    //
    // The text is built to defeat PATTERN ORDER, which is the trap mt#3853
    // documents on `turn-end-untaken-action-scan` and which applies verbatim
    // here: `detectDeferralPhrases` `break`s at the FIRST matching pattern in
    // each class, so a message that also says "that decision is yours" spends
    // the principal-reserved slot on that 25-char literal and measures a worst
    // case that is not one. So this deliberately matches ONLY the two patterns
    // whose spans are unbounded — the `before locking in … the decision is
    // yours` shape (note "the", not "that", or the short pattern wins) and
    // `want me to … or …?`. Verified against the live matcher: 2 matches at
    // 172 and 168 chars, rendering 1121.
    worstCaseCanary: {
      input: { transcript_path: "mt4234-worst-case-canary" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text:
                  "Before locking in the pooler mode and the migration order and the backfill " +
                  "window and the rollout sequence and the cutover plan and the rollback path, " +
                  "the decision is yours. Want me to re-run the sweep and re-measure the fires " +
                  "and re-check the ceiling and re-run the shape test and rebase onto main, or " +
                  "should we park the whole thing for now?",
              },
            ],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "warn",
    },
  },
  // -------------------------------------------------------------------------
  // mt#3125 — root-tier sibling of the guidance-detector family above. Fires
  // on the BATCH itself (an id-minting call + an id-consuming call in the
  // same parallel tool-call batch) rather than a downstream symptom surface
  // (mt#2195's fs path, mt#2197's narrated prose). Calibration-first
  // (INJECTION_ENABLED=false in the module) — see the module header.
  // -------------------------------------------------------------------------
  {
    name: "constructed-identifier-batch-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./constructed-identifier-batch-detector").then((m) => ({ run: m.run })),
    renderProbe: () =>
      import("./constructed-identifier-batch-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "constructed-identifier-batch",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // MEASURED via `renderProbe` (mt#4002): 2139 for the larger of its two
    // renderers at 5 matches. Was 600 — a 3.6x understatement, the largest in
    // the population, invisible because this guard injects nothing. Count axis
    // UNCAPPED on both renderers; saturated sample, not a proved ceiling.
    attentionCost: { denialMessageSizeChars: 2200, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                name: "mcp__minsky__tasks_create",
                input: { title: "canary task" },
              },
              {
                type: "tool_use",
                name: "mcp__minsky__session_commit",
                input: { message: "fix(mt#0000): canary commit referencing the minted id" },
              },
            ],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      // Calibration-first (INJECTION_ENABLED=false) — same posture as
      // causal-premise-detector's canary above: assert the calibration
      // outcome, not additionalContext, so a future INJECTION_ENABLED flip
      // doesn't silently break this canary (it would simply gain an
      // ADDITIONAL warn outcome).
      expects: "calibration",
    },
  },
  // -------------------------------------------------------------------------
  // mt#2459 — operator-deferral family (probe-before-defer / operator-must-do-X).
  // TWO surfaces from ONE module, sharing ONE calibration log (they are two
  // detection surfaces on one failure family): the UserPromptSubmit prose scan
  // here, and the PreToolUse `AskUserQuestion` option-label scan below it. Both
  // calibration-first (INJECTION_ENABLED=false in the module). The
  // ACTIVATION-instruction half of this family belongs to
  // substrate-bypass-detector's mt#2303 surface — see that module's
  // SCOPE BOUNDARY note before adding a pattern to either.
  // -------------------------------------------------------------------------
  {
    name: "operator-deferral-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./operator-deferral-detector").then((m) => ({ run: m.run })),
    renderProbe: () => import("./operator-deferral-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "operator-deferral",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // MEASURED, not estimated (mt#3533; re-measured mt#3999). `buildReminder` at
    // its saturated worst case — all FOUR prose/denial/ask-justification surfaces
    // matching at once, each `context` at its 240-char cap and surface E's
    // subject at `MAX_SUBJECT_CHARS`, so all three directive branches render — is
    // 2068 chars. It was 1609 with three surfaces; mt#3999 added the fourth.
    // Bounded by construction: each detector returns at most one match and every
    // context is capped, so there is no unbounded axis (the property mt#3705
    // required after `guard-health-escalation-detector` was annotated off a
    // one-item canary).
    //
    // The prior 600 was ALREADY understated before this surface existed: the
    // two-prose-match worst case measures 1049. It went unnoticed because
    // `guard-feedback-shape.test.ts` renders the canary and reads
    // `additionalContext`, which this guard leaves empty while
    // INJECTION_ENABLED is false — so the enforced ceiling has always been
    // measured against an empty string here. `operator-deferral-detector.test.ts`
    // now pins the render against this number directly; the structural gap in the
    // shape test is mt#4002.
    attentionCost: { denialMessageSizeChars: 2100, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Deferred to operator: requires Railway access." }],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      // Calibration-first (INJECTION_ENABLED=false) — assert the calibration
      // outcome, not additionalContext, so a future flip doesn't break the
      // canary (it would simply gain an ADDITIONAL warn outcome).
      expects: "calibration",
    },
  },
  // -------------------------------------------------------------------------
  // mt#2812 — new guard, not part of any legacy settings.json migration.
  // Reads the guard-health JSONL log (a pure fs read + string compare, no
  // network/git calls) and injects a warning when any guard has reached
  // "critical" escalation (3+ consecutive errors/check-skips).
  // -------------------------------------------------------------------------
  {
    name: "guard-health-escalation-detector",
    effects: [advisoryEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./guard-health-escalation-detector").then((m) => ({ run: m.run })),
    timeoutMs: 5000,
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    // 600 was measured (mt#3479) against the one-guard/short-message canary
    // below — the FLOOR of this banner, not its ceiling. Both of its axes were
    // unbounded: the critical-guard list, and the interpolated `lastEvent.message`
    // (a caught error's text, so its length belonged to whatever threw). Real
    // renders: 829 at ONE guard with a 300-char message, 1649 at six. mt#3705
    // capped both (MAX_LISTED_GUARDS / MAX_ERROR_MESSAGE_CHARS) and this number
    // is now the DERIVED BOUND, not a sample: 1113 measured at the saturating
    // input (9 live + 9 stale, 500-char messages, longest registered guard name),
    // plus headroom for guard names longer than today's longest (37 chars) across
    // the four rendered lines. `worstCaseCanary` below is what keeps it honest.
    attentionCost: { denialMessageSizeChars: 1300, optionCount: 0 },
    canary: {
      input: {},
      expects: "warn",
      // Seed 3 consecutive error events for a synthetic guard name in the
      // canary runner's isolated MINSKY_STATE_DIR guard-health-log.jsonl —
      // CRITICAL_STREAK_THRESHOLD=2 means streak > 2 (i.e. 3+) escalates to
      // "critical" (see guard-health.ts).
      setup: async () => {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        const stateDir = process.env["MINSKY_STATE_DIR"];
        if (!stateDir) return;
        mkdirSync(stateDir, { recursive: true });
        const now = Date.now();
        const lines = [0, 1, 2]
          .map((i) =>
            JSON.stringify({
              timestamp: new Date(now - (2 - i) * 60_000).toISOString(),
              guardName: "mt2889-canary-fixture-guard",
              event: "PreToolUse",
              kind: "error",
              errorClass: "Error",
              message: "canary-fixture-error",
            })
          )
          .join("\n");
        writeFileSync(join(stateDir, "guard-health-log.jsonl"), `${lines}\n`);
      },
    },
    // mt#3705 — the saturating input, so the annotation above is enforced as a
    // real ceiling rather than as the one-guard sample the canary happens to
    // pose. Seeds 12 distinct critically-failing guards (well past
    // MAX_LISTED_GUARDS) whose names are as long as the longest real registered
    // guard and whose error messages are far past MAX_ERROR_MESSAGE_CHARS, so
    // BOTH caps are exercised. Pre-mt#3705 this input rendered unbounded text;
    // it is what the 1113 figure in the annotation comment was measured from.
    worstCaseCanary: {
      input: {},
      expects: "warn",
      setup: async () => {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        const stateDir = process.env["MINSKY_STATE_DIR"];
        if (!stateDir) return;
        mkdirSync(stateDir, { recursive: true });
        const now = Date.now();
        // 37 chars — the longest guard name currently in this registry
        // (`constructed-identifier-batch-detector`), so per-line name width is
        // posed at today's real maximum rather than a short synthetic one.
        const longName = "constructed-identifier-batch-guardX";
        const lines: string[] = [];
        for (let g = 0; g < 12; g++) {
          // Half the guards fail RECENTLY (live section) and half failed long
          // ago (stale section), so BOTH sections render. Without this the
          // banner's largest form is unreachable from the canary: every guard
          // would be live, the stale block would be skipped entirely, and the
          // "worst case" would measure ~2/3 of the real bound — the exact
          // posed-at-a-comfortable-input failure this field exists to prevent.
          // 6h back is comfortably past STALE_ESCALATION_WINDOW_MS (1h).
          const ageBase = g % 2 === 0 ? 0 : 6 * 60 * 60 * 1000;
          for (let i = 0; i < 3; i++) {
            lines.push(
              JSON.stringify({
                timestamp: new Date(now - ageBase - (2 - i) * 60_000).toISOString(),
                guardName: `${longName}${g}`,
                event: "PreToolUse",
                kind: "error",
                errorClass: "Error",
                message: `saturating-canary-error-${"E".repeat(500)}`,
              })
            );
          }
        }
        writeFileSync(join(stateDir, "guard-health-log.jsonl"), `${lines.join("\n")}\n`);
      },
    },
  },
  // -------------------------------------------------------------------------
  // mt#2824 — silent-stretch heartbeat detector. New guard authored directly
  // onto this framework (not a migrated legacy standalone hook), so it has
  // no bespoke pre-migration settings.json slot to preserve ordering for.
  // Needs transcriptLines (D6) to walk the just-completed turn for
  // tool-only silence.
  // -------------------------------------------------------------------------
  {
    name: "silent-stretch-detector",
    effects: [advisoryEffect(), recorderEffect()],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    module: () => import("./silent-stretch-detector").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    calibrationLog: "silent-stretch",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#3399: INJECTION_ENABLED=true — graduated from calibration-first to
    // live injection per the ask#6536 disposition. Unlike causal-premise-detector
    // above (still dormant by flag), this one now emits additionalContext as
    // well as its calibration record.
    attentionCost: { denialMessageSizeChars: 400, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        {
          type: "user",
          message: { role: "user", content: "start" },
          timestamp: "2026-01-01T00:00:00Z",
        },
        // TOOL_CALL_THRESHOLD=15 consecutive tool_use-only assistant lines,
        // zero assistant TEXT in between, spaced 40s apart so the run spans
        // ~10 minutes — since mt#3336 the call leg is gap-qualified
        // (CALL_LEG_MIN_GAP_MINUTES), so a genuine stretch needs both the
        // call count AND a real wall-clock span.
        ...Array.from({ length: 15 }, (_, i) => {
          const totalSeconds = (i + 1) * 40;
          const mm = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
          const ss = String(totalSeconds % 60).padStart(2, "0");
          return {
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", name: "Bash", input: {} }],
            },
            timestamp: `2026-01-01T00:${mm}:${ss}Z`,
          };
        }),
        {
          type: "user",
          message: { role: "user", content: "still going" },
          timestamp: "2026-01-01T00:10:30Z",
        },
      ],
      // mt#3399: was "calibration". Post-graduation the stronger assertion is
      // that the reminder is actually EMITTED — "warn" checks for a non-empty
      // additionalContext, so the canary fails if injection silently stops,
      // which "calibration" would not have caught (the calibration record is
      // written on both sides of the INJECTION_ENABLED branch).
      //
      // `expects` is a single value, so this canary cannot also assert the
      // calibration record still appears (PR #2457 R1). That half is covered by
      // silent-stretch-detector.test.ts's run() test, which asserts
      // `outcome.calibration` is defined with the right toolCallCount and
      // session_id on the same crossing fixture — so between the two, both
      // halves of the post-graduation contract are pinned.
      expects: "warn",
    },
  },
  // -------------------------------------------------------------------------
  // mt#2870 — wall-of-text turn-report shape detector. The OVER-signaling
  // sibling of silent-stretch-detector above (communication-altitude RFC
  // Phase 3): measures the just-completed turn's FINAL assistant text block
  // against the Tier-1 contract shape (communication-contract.mdc).
  // Authored directly onto this framework — no bespoke pre-migration
  // settings.json slot. Needs transcriptLines (D6).
  // -------------------------------------------------------------------------
  {
    name: "wall-of-text-detector",
    effects: [recorderEffect()],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    module: () => import("./wall-of-text-detector").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    calibrationLog: "wall-of-text",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#3112: INJECTION_ENABLED=true — LIVE since 2026-07-23 (the mt#2483
    // calibration-review sweep, ask 109807e1/ask#5425, disposed 60 lifetime
    // fires + a confirmed operator-bounced true positive as a flip, paired
    // with a depth-request override that suppresses-but-logs). Canary below
    // still asserts calibration (the calibration-log write), not warn — it
    // does not assert the presence/absence of additionalContext (mirrors
    // code-mechanism-assertion-detector's identical canary note above).
    attentionCost: { denialMessageSizeChars: 400, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2889-canary-transcript" },
      transcriptLines: [
        {
          type: "user",
          message: { role: "user", content: "start" },
          timestamp: "2026-01-01T00:00:00Z",
        },
        // A 900-word, label-heavy final report — crosses BOTH the 2x-budget
        // word threshold and the lead-label pattern bar (the mt#2870
        // acceptance-test shape).
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: `Gate (l) verdict and premise audit (iii): ${Array.from(
                  { length: 893 },
                  (_, i) => `w${i}`
                ).join(" ")}`,
              },
            ],
          },
          timestamp: "2026-01-01T00:00:05Z",
        },
        {
          type: "user",
          message: { role: "user", content: "still going" },
          timestamp: "2026-01-01T00:00:10Z",
        },
      ],
      expects: "calibration",
    },
  },
  // -------------------------------------------------------------------------
  // mt#2923 — build/deploy-claim seam detector (mt#2707 RFC Part 2). New
  // guard, not part of any legacy settings.json migration. Fires ONLY on the
  // seam no reactive detector reaches: a chat-only usability/delivery claim
  // after an in-session build/deploy-surface merge with no rebuild evidence.
  // Needs transcriptLines (D6) to walk the whole session for the merge +
  // deploy-surface-edit + rebuild-evidence signals, not just the last turn.
  // -------------------------------------------------------------------------
  {
    name: "build-claim-injection-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./build-claim-injection-detector").then((m) => ({ run: m.run })),
    renderProbe: () => import("./build-claim-injection-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "build-claim-injection",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // mt#2923: INJECTION_ENABLED=false — calibration-first, same rationale as
    // causal-premise-detector above; canary asserts calibration, not warn.
    // MEASURED via `renderProbe` (mt#4002): 1115 at the file list's own
    // `.slice(0, 6)` cap. Was 500. Bounded on the axis that grows.
    attentionCost: { denialMessageSizeChars: 1150, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt2923-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                name: "mcp__minsky__session_edit_file",
                input: { path: "cockpit-tray/src-tauri/src/main.rs" },
              },
              {
                type: "tool_use",
                name: "mcp__minsky__session_pr_merge",
                input: { task: "mt#0000" },
              },
              {
                type: "text",
                text: "The tray app is updated and ready — you can use it now.",
              },
            ],
          },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      expects: "calibration",
    },
  },
  // -------------------------------------------------------------------------
  // mt#4291 — context-fill gauge. Reads the last assistant record's `usage`
  // and reports the session's own context fill back to the agent, which has no
  // other way to see it (no API exposes a token count to the model).
  //
  // DISPLAY-ONLY by principal decision (ask#8878): it records and, once
  // graduated, reports. Nothing acts on the signal.
  //
  // `UserPromptSubmit` per ADR-031 ("anchor at Stop; detect and inject at
  // UserPromptSubmit") and transcript.ts's own note that this event is where the
  // file has had the MOST time to flush. It needs no Stop anchor: unlike
  // silent-stretch / wall-of-text above, it reads ONE usage record rather than a
  // bounded turn window, so there is no turn boundary to locate.
  //
  // `contextPriority: 10` joins the always-on ground-truth bucket
  // (registry-prompt-injection-guards.ts) for one specific reason: the merged
  // context block drops its LOWEST-priority fragments when over budget, so a
  // saturation reading below the state notes would be dropped exactly when it
  // becomes worth reading. It informs and asks for nothing, so it stays below
  // the notes that ask (mt#6046). Its steady-state cost is zero — below
  // threshold it emits no additionalContext at all.
  //
  // Ships LIVE rather than calibration-first (PR #3144 R4). The default exists
  // to hold back an unproven PHRASE MATCHER; this is a numeric comparison with
  // no paraphrase axis, and log-only would have made the feature inert — the
  // agent would stay as blind as before, which is the whole thing it exists to
  // fix. See the flag's own docblock in `context-fill-gauge.ts`.
  //
  // `MERGED_CONTEXT_BUDGET_CHARS` is deliberately UNCHANGED: the bucket holds
  // the five heaviest ACTUAL injectors, whose current floor is 600, and this
  // guard's measured ceiling is 400 — it does not enter the top five.
  // -------------------------------------------------------------------------
  {
    name: "context-fill-gauge",
    effects: [advisoryEffect(), recorderEffect()],
    tuningOwnership: "preference",
    event: "UserPromptSubmit",
    module: () => import("./context-fill-gauge").then((m) => ({ run: m.run })),
    renderProbe: () => import("./context-fill-gauge").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "context-fill-gauge",
    denyCapable: false,
    needsTranscript: true,
    contextPriority: 10,
    // MEASURED via `renderProbe` (mt#4002), and now a PROVED bound rather than
    // a ceiling — 422 chars worst case, 271 on the ordinary known-model path.
    //
    // The previous declaration (400) was explicitly "a ceiling against a
    // realistic id, not a proved bound", because the unknown-model branch
    // interpolates the MODEL ID and so grew without limit; the guard's own doc
    // named capping the id as the remedy. mt#4968 did that
    // (`MAX_RENDERED_MODEL_ID_CHARS`), which removes the only unbounded axis —
    // every remaining interpolation is a number — so the probe can now measure
    // a real worst case instead of a plausible one. That same change lengthened
    // the fallback branch, which is why the number moved at all: the caveat had
    // to reach the PERCENTAGE, not just the denominator it used to sit on.
    // See `docs/architecture/hooks/context-fill-gauge.md` §Denominator.
    attentionCost: { denialMessageSizeChars: 450, optionCount: 1 },
    canary: {
      input: { transcript_path: "mt4291-canary-transcript" },
      transcriptLines: [
        { type: "user", message: { role: "user", content: "first turn" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "working" }],
            model: "claude-opus-5",
            // 970,000 of the 1,000,000 window = 97%, above the critical tier.
            usage: {
              input_tokens: 2,
              cache_creation_input_tokens: 8,
              cache_read_input_tokens: 969_990,
              output_tokens: 100,
            },
            // The cast is the point, not an escape: `TranscriptLine.message`
            // declares only `role`/`content`, while `parseTranscript` casts each
            // line and so preserves `model`/`usage` at RUNTIME. This canary needs
            // the runtime fields the declared type omits — the same gap
            // context-fill-gauge.ts documents at its own read site. Widening the
            // shared type is deliberately out of scope here (transcript.ts is in
            // flight on mt#2544 / mt#3650).
          } as { role?: string; content?: unknown },
        },
        { type: "user", message: { role: "user", content: "second turn" } },
      ],
      // "warn" asserts the reading is actually EMITTED. That is the stronger
      // assertion and the one that matters: "calibration" would pass on both
      // sides of the INJECTION_ENABLED branch, so it could not catch injection
      // silently stopping — which for this guard means the agent going blind
      // again with every test still green.
      expects: "warn",
    },
  },
  // -------------------------------------------------------------------------
  // mt#4701. Appended at the END of the family deliberately: no guard here is
  // `denyCapable` so nothing short-circuits, but the header's ## Order note is
  // explicit that the array order is load-bearing history. Adding at the tail
  // leaves every existing co-firing sequence byte-identical.
  //
  // The falsifier RFC `3a0937f0` reserved as its Phase 3 candidate and nobody
  // filed: `claim-confidence.mdc`'s warrant vocabulary has been in force since
  // 2026-07-18 with no detector MATCHING on it — the tokens appear in the hook
  // tree only as guidance text other detectors EMIT.
  // -------------------------------------------------------------------------
  {
    name: "cross-turn-hedge-detector",
    effects: [recorderEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./cross-turn-hedge-detector").then((m) => ({ run: m.run })),
    renderProbe: () => import("./cross-turn-hedge-detector").then((m) => m.renderWorstCase()),
    timeoutMs: 10000,
    calibrationLog: "cross-turn-hedge",
    denyCapable: false,
    contextPriority: ACTION_REQUEST_PRIORITY,
    needsTranscript: true,
    // MEASURED via `renderProbe`: 629 chars saturated — both excerpts posed at
    // their 240-char cap. Declared at 700 for headroom on the marker and subject
    // interpolations, which are short but unbounded in principle. The FINDING
    // COUNT is uncapped, so this is a `render-probe-sample` rather than a proved
    // ceiling; a cap is owed before any INJECTION_ENABLED flip.
    attentionCost: { denialMessageSizeChars: 700, optionCount: 1 },
    // Calibration-first: the canary asserts `calibration`, not additionalContext,
    // so a later INJECTION_ENABLED flip gains an outcome rather than breaking it.
    //
    // The fixture is the originating incident reduced to two turns. Note there is
    // NO tool call naming mem#1323 after the hedge — that absence is the third
    // conjunct, and putting a lookup here would silently make the canary assert
    // suppression instead of detection.
    canary: {
      input: { transcript_path: "mt4701-canary-transcript" },
      transcriptLines: [
        userPromptLine("who is working this handoff?"),
        assistantTextLine(
          "I inferred that mem#1323 was authored by that conversation from its " +
            "presence claims. That inference may be wrong."
        ),
        userPromptLine("second turn"),
        assistantTextLine("It wrote mem#1323 at 20:55 UTC and kept right on working."),
      ],
      expects: "calibration",
    },
  },
];
