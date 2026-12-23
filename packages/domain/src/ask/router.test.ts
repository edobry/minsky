/* eslint-disable custom/no-real-fs-in-tests -- test infrastructure: temp dirs for hermetic policy-router integration tests */
/**
 * Tests for the Ask router (policyFirstRoute).
 *
 * Three scenarios per the spec:
 *   1. End-to-end: authorization.approve Ask with a CLAUDE.md fixture containing
 *      "auto-approve formatter commits" → routed to the operator, NOT closed. No
 *      kind is eligible for a policy close any more, so the router closes nothing.
 *   2. Routing-only (uncovered): direction.decide with no policy match →
 *      RoutedAsk has state="routed", routingTarget="operator", transport.kind="inbox".
 *   3. capability.escalate uncovered → transport.kind="subagent", routingTarget="subagent".
 *
 * The tests that verify routing (Phase 2) do not write CLAUDE.md fixtures;
 * only Phase 1 coverage tests use real FS to create fixture files.
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

import { policyFirstRoute, buildPolicyClosedEvent } from "./router";
import * as policyModule from "./policy";
import { closeWithPolicy } from "./transports/policy-resolver";
import type { TransportBinding } from "./router";
import type { Ask } from "./types";

// ---------------------------------------------------------------------------
// Shared constants (avoid magic-string-duplication warnings)
// ---------------------------------------------------------------------------

const KIND_AUTH_APPROVE: Ask["kind"] = "authorization.approve";
const KIND_DIR_DECIDE: Ask["kind"] = "direction.decide";
const KIND_CAPABILITY_ESCALATE: Ask["kind"] = "capability.escalate";
const KIND_STUCK_UNBLOCK: Ask["kind"] = "stuck.unblock";
const KIND_COORD_NOTIFY: Ask["kind"] = "coordination.notify";
const KIND_QUALITY_REVIEW: Ask["kind"] = "quality.review";
const KIND_INFO_RETRIEVE: Ask["kind"] = "information.retrieve";

/** A line that reads as a grant. It used to close an ask whose title named lint fixes. */
const LINT_POLICY_LINE = "policy: lint fixes are auto-approved without operator sign-off.";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

/** Minimal valid Ask fixture. Does not use `as` casts. */
function makeAsk(kind: Ask["kind"], title = "test ask"): Ask {
  return {
    id: "router-test-ask-001",
    kind,
    classifierVersion: "v1",
    requestor: "test-agent:proc:abc123",
    state: "classified",
    title,
    question: `Please resolve: ${title}`,
    createdAt: new Date().toISOString(),
    metadata: {},
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("the retired policy phase", () => {
  it("leaves no matcher and no file loader to call: the policy module holds types only", () => {
    // The router used to read CLAUDE.md and every rule file for each ask, to
    // reach a result that was always "not covered". With nothing exported
    // here there is nothing left for the router to read with.
    expect(Object.keys(policyModule)).toEqual([]);
  });
});

describe("policyFirstRoute", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "ask-router-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe("Phase 1: no policy text closes an ask", () => {
    it("routes an authorization.approve Ask to the operator even when CLAUDE.md says auto-approve formatter commits", async () => {
      await writeFile(
        join(tmpDir, "CLAUDE.md"),
        `
# Auto-approvals

- auto-approve formatter commits: commits that only change formatting (whitespace,
  semicolons, trailing commas) are pre-approved without requiring manual review.
`,
        "utf-8"
      );

      const ask = makeAsk(KIND_AUTH_APPROVE, "Approve formatter commit changes");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
      expect(result.response).toBeUndefined();
      expect(result.packagedPayload.citation).toBeUndefined();
    });

    it("an approval question without options goes to the operator, whatever unrelated rule text shares its words", async () => {
      // The shape of the last real questions the router closed by itself: a title
      // with ordinary words, no options field, and a rule file that happens to use
      // one of those words next to "policy" or "allowed".
      await writeFile(
        join(tmpDir, "CLAUDE.md"),
        [
          "## Terminal caveats",
          "",
          "Pairing a terminal with tmux is allowed once passthrough is on.",
          "The guard's own policy: fires at most once per phrase per turn.",
        ].join("\n"),
        "utf-8"
      );

      const ask = makeAsk(KIND_AUTH_APPROVE, "Allow one-time pairing and turn it on for the phone");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
      expect(result.response).toBeUndefined();
    });

    it("does not set closedAt when the policy text reads as a grant", async () => {
      await writeFile(
        join(tmpDir, "CLAUDE.md"),
        "auto-approve test runs without manual review.",
        "utf-8"
      );

      const ask = makeAsk(KIND_AUTH_APPROVE, "Approve test runs");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.closedAt).toBeUndefined();
      expect(result.routedAt).toBeTruthy();
    });

    it("records no policy response for an ask whose title a policy line names", async () => {
      await writeFile(join(tmpDir, "CLAUDE.md"), LINT_POLICY_LINE, "utf-8");

      const ask = makeAsk(KIND_AUTH_APPROVE, "Approve lint fix");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
      expect(result.response).toBeUndefined();
    });

    it("AT3 (mt#2666): a quality.review disposition Ask is NOT policy-closed even when CLAUDE.md pairs 'review' with authority keywords (c26eca0a reproducer)", async () => {
      // The incident paragraph shape: "review" + "silent-allow" in one statement.
      await writeFile(
        join(tmpDir, "CLAUDE.md"),
        `
## Branch Freshness Guard

PreToolUse on session_commit: blocks when origin/main has commits the branch lacks.
On block: rebase, review for overlap, retry. Fail: silent-allow on 4 routine paths.
`,
        "utf-8"
      );

      const ask: Ask = {
        ...makeAsk(
          KIND_QUALITY_REVIEW,
          "Calibration review: per-detector flip/tune/retire disposition"
        ),
        options: [
          { label: "Approve all", value: "approve-all" },
          { label: "Custom", value: "custom" },
        ],
      };
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.routingTarget).not.toBe("policy");
      expect(result.state).not.toBe("closed");
    });

    it("mt#2666: an options-bearing authorization.approve Ask skips phase 1", async () => {
      await writeFile(
        join(tmpDir, "CLAUDE.md"),
        "- auto-approve formatter commits: pre-approved without manual review.",
        "utf-8"
      );

      const ask: Ask = {
        ...makeAsk(KIND_AUTH_APPROVE, "Approve formatter commit changes"),
        options: [{ label: "Approve", value: "yes" }],
      };
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.routingTarget).not.toBe("policy");
    });
  });

  describe("buildPolicyClosedEvent (mt#2666 SC4)", () => {
    it("builds the audit event from a policy closure, carrying the citation", async () => {
      await writeFile(join(tmpDir, "CLAUDE.md"), LINT_POLICY_LINE, "utf-8");
      // The router no longer produces a policy closure, so the closure is built
      // directly: the event builder still has to read the rows already stored.
      const ask = makeAsk(KIND_AUTH_APPROVE, "Approve lint fix");
      const routed = await policyFirstRoute(ask, { workspaceRoot: tmpDir });
      expect(buildPolicyClosedEvent(routed)).toBeNull();
      const result = closeWithPolicy(ask, {
        source: "CLAUDE.md",
        quote: LINT_POLICY_LINE,
      });
      expect(result.state).toBe("closed");

      const event = buildPolicyClosedEvent(result);
      expect(event).not.toBeNull();
      expect(event?.eventType).toBe("ask.policy_closed");
      expect(event?.payload["askId"]).toBe(ask.id);
      expect(event?.payload["citationSource"]).toBe("CLAUDE.md");
    });

    it("returns null for a routed (non-policy) result", async () => {
      await writeFile(join(tmpDir, "CLAUDE.md"), "# Nothing relevant\n", "utf-8");
      const ask = makeAsk(KIND_DIR_DECIDE, "Decide the migration strategy");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });
      expect(buildPolicyClosedEvent(result)).toBeNull();
    });
  });

  describe("Phase 2: uncovered asks — routing by kind", () => {
    it("routes a direction.decide Ask with no policy match to operator via inbox", async () => {
      // Empty CLAUDE.md — no policy coverage.
      await writeFile(
        join(tmpDir, "CLAUDE.md"),
        "# Project guidelines\n\nFollow clean architecture.",
        "utf-8"
      );

      const ask = makeAsk(KIND_DIR_DECIDE, "Choose between SQL and NoSQL for analytics");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
    });

    it("routes a capability.escalate Ask to subagent", async () => {
      const ask = makeAsk(KIND_CAPABILITY_ESCALATE, "Model too small — need Opus");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("subagent");
      expect(result.transport.kind).toBe("subagent");
    });

    it("routes a stuck.unblock Ask to subagent", async () => {
      const ask = makeAsk(KIND_STUCK_UNBLOCK, "Stuck after 3 attempts on type error");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("subagent");
      expect(result.transport.kind).toBe("subagent");
    });

    it("routes a coordination.notify Ask to mesh", async () => {
      const ask = makeAsk(KIND_COORD_NOTIFY, "Notify peer session of schema change");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("peer");
      expect(result.transport.kind).toBe("mesh");
    });

    it("routes a quality.review Ask to reviewer via inbox", async () => {
      const ask = makeAsk(KIND_QUALITY_REVIEW, "Review PR #42 before merge");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("reviewer");
      expect(result.transport.kind).toBe("inbox");
    });

    it("routes an information.retrieve Ask to retriever transport", async () => {
      const ask = makeAsk(KIND_INFO_RETRIEVE, "Fetch the prior migration artifact");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("retriever");
      expect(result.transport.kind).toBe("retriever");
    });

    it("sets routedAt on routed asks", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, "Pick deployment strategy");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.routedAt).toBeTruthy();
      // Should be a valid ISO-8601 date
      const routedAtMs = result.routedAt !== undefined ? new Date(result.routedAt).getTime() : 0;
      expect(routedAtMs).toBeGreaterThan(0);
    });

    it("preserves the original Ask fields (id, kind, requestor, question)", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, "Architectural choice");
      ask.parentTaskId = "mt#999";

      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.id).toBe(ask.id);
      expect(result.kind).toBe(ask.kind);
      expect(result.requestor).toBe(ask.requestor);
      expect(result.question).toBe(ask.question);
      expect(result.parentTaskId).toBe("mt#999");
    });

    it("packages the question in the payload", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, "Choose DB");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.packagedPayload.question).toBe(ask.question);
    });
  });

  describe("workspaceRoot defaults", () => {
    it("falls back to process.cwd() when workspaceRoot is not provided", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, "Pick strategy");
      // Should not throw even without explicit workspaceRoot
      const result = await policyFirstRoute(ask);
      expect(result.state).toBe("routed");
    });
  });

  describe("specContent policy consultation", () => {
    it("does not close an ask on a 'permitted' clause in the task spec", async () => {
      const specContent = `
## Constraints

The following steps are permitted: approve and run the CI test suite at any time.
`;
      const ask = makeAsk(KIND_AUTH_APPROVE, "Approve CI step");
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir, specContent });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
      expect(result.response).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // mt#1457 — capability-aware routing
  // -------------------------------------------------------------------------

  describe("capability-aware routing (mt#1457)", () => {
    /** Stub registry that lets tests toggle the capability state. */
    function makeRegistry(hasElicitation: boolean) {
      return {
        hasElicitation: () => hasElicitation,
        activeElicitationServer: () => null,
      };
    }

    const QUESTION_ARCH_CHOICE = "Architectural choice";

    it("direction.decide routes to elicitation when registry reports hasElicitation=true", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, QUESTION_ARCH_CHOICE);
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      expect(result.state).toBe("routed");
      expect(result.transport.kind).toBe("elicitation");
      expect(result.routingTarget).toBe("operator");
    });

    it("direction.decide falls back to inbox when hasElicitation=false", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, QUESTION_ARCH_CHOICE);
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(false),
      });

      expect(result.state).toBe("routed");
      expect(result.transport.kind).toBe("inbox");
      expect(result.routingTarget).toBe("operator");
    });

    it("direction.decide falls back to inbox when no capabilityRegistry is provided", async () => {
      const ask = makeAsk(KIND_DIR_DECIDE, QUESTION_ARCH_CHOICE);
      const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

      expect(result.state).toBe("routed");
      expect(result.transport.kind).toBe("inbox");
    });

    it("async kinds (capability.escalate) ignore the capability registry — sync axis only", async () => {
      const ask = makeAsk(KIND_CAPABILITY_ESCALATE, "Need bigger model");
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      // capability.escalate is async per the sync/async axis — should still
      // route to subagent regardless of elicitation capability.
      expect(result.state).toBe("routed");
      expect(result.transport.kind).toBe("subagent");
      expect(result.routingTarget).toBe("subagent");
    });

    it("async kinds (quality.review) ignore the capability registry", async () => {
      const ask = makeAsk(KIND_QUALITY_REVIEW, "Review my output");
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      expect(result.transport.kind).toBe("inbox");
    });

    it("async kinds (coordination.notify) ignore the capability registry", async () => {
      const ask = makeAsk(KIND_COORD_NOTIFY, "Heads up");
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      expect(result.transport.kind).toBe("mesh");
    });

    it("async kinds (information.retrieve) ignore the capability registry", async () => {
      const ask = makeAsk(KIND_INFO_RETRIEVE, "Look up X");
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      expect(result.transport.kind).toBe("retriever");
    });

    it("async kinds (stuck.unblock) ignore the capability registry", async () => {
      const ask = makeAsk(KIND_STUCK_UNBLOCK, "Stuck on X");
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      expect(result.transport.kind).toBe("subagent");
    });

    it("policy text does not pre-empt routing, with or without elicitation", async () => {
      // Phase 1 used to close a policy-eligible ask before Phase 2 picked a
      // transport. No kind is eligible now, so the ask reaches Phase 2 and the
      // operator. authorization.approve is not a sync kind: it goes to the inbox
      // even when the client could show a dialog.
      const claudeMdPath = join(tmpDir, "CLAUDE.md");
      await writeFile(claudeMdPath, "Policy: auto-approve formatter commits on test scope.\n");

      const ask = makeAsk(KIND_AUTH_APPROVE, "Approve formatter commit");
      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: makeRegistry(true),
      });

      expect(result.state).toBe("routed");
      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
      expect(result.response).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Severity-forced operator routing across EVERY kind (mt#3851)
  // -------------------------------------------------------------------------

  describe("severity: incident forces operator routing (mt#3851)", () => {
    // Asserted per-kind rather than over a loop-with-one-expectation so that a
    // kind added to the transport-binding matrix later cannot slip in with a
    // non-operator severity row unnoticed. mt#3714 shipped this criterion but
    // only reached the policy phase; it was verified against
    // authorization.approve, the one kind whose Phase-2 default is ALREADY the
    // operator, so the gap was invisible. These are the five that were broken.
    const FORCED_TO_OPERATOR: ReadonlyArray<[string, Ask["kind"]]> = [
      ["capability.escalate", KIND_CAPABILITY_ESCALATE],
      ["stuck.unblock", KIND_STUCK_UNBLOCK],
      ["information.retrieve", KIND_INFO_RETRIEVE],
      ["coordination.notify", KIND_COORD_NOTIFY],
      ["quality.review", KIND_QUALITY_REVIEW],
      ["authorization.approve", KIND_AUTH_APPROVE],
      ["direction.decide", KIND_DIR_DECIDE],
    ];

    for (const [label, kind] of FORCED_TO_OPERATOR) {
      it(`routes ${label} to the operator when severity is incident`, async () => {
        const ask: Ask = { ...makeAsk(kind, `incident ask: ${label}`), severity: "incident" };

        const result = await policyFirstRoute(ask, { workspaceRoot: tmpDir });

        expect(result.routingTarget).toBe("operator");
        expect(result.transport.kind).toBe("inbox");
      });
    }

    it("does not force the operator when severity is absent — ADR-008 defaults hold", async () => {
      // The other direction: this is an OVERRIDE, not a flipped default. If
      // these rows moved, the fix would be amending ADR-008's
      // transport-binding matrix, which is explicitly out of scope for mt#3851.
      const expected: ReadonlyArray<[Ask["kind"], string, TransportBinding["kind"]]> = [
        [KIND_CAPABILITY_ESCALATE, "subagent", "subagent"],
        [KIND_STUCK_UNBLOCK, "subagent", "subagent"],
        [KIND_INFO_RETRIEVE, "retriever", "retriever"],
        [KIND_COORD_NOTIFY, "peer", "mesh"],
        [KIND_QUALITY_REVIEW, "reviewer", "inbox"],
        [KIND_DIR_DECIDE, "operator", "inbox"],
      ];

      for (const [kind, routingTarget, transportKind] of expected) {
        const result = await policyFirstRoute(makeAsk(kind), { workspaceRoot: tmpDir });
        expect(result.routingTarget).toBe(routingTarget);
        expect(result.transport.kind).toBe(transportKind);
      }
    });

    it("beats the elicitation preference — the walked-away operator needs the inbox", async () => {
      // Elicitation is a synchronous dialog requiring an attached client, and
      // severity exists for the case where nobody is attached.
      const ask: Ask = { ...makeAsk(KIND_DIR_DECIDE), severity: "incident" };

      const result = await policyFirstRoute(ask, {
        workspaceRoot: tmpDir,
        capabilityRegistry: {
          hasElicitation: () => true,
          activeElicitationServer: () => null,
        },
      });

      expect(result.routingTarget).toBe("operator");
      expect(result.transport.kind).toBe("inbox");
    });
  });
});
