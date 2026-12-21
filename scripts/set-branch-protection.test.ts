import { describe, expect, test } from "bun:test";
import { buildDesiredConfig, isLiveCompliant, auditProtection } from "./set-branch-protection";

const CI = ["build", "Prevent Placeholder Tests", "cold-start-migrate"].map((context) => ({
  context,
  app_id: 15368,
}));
const APPROVAL = { context: "minsky-reviewer/approval", app_id: 3470137 };
const desired = buildDesiredConfig(false);

function live(checks: { context: string; app_id: number | null }[]) {
  return {
    enforce_admins: { enabled: false },
    required_status_checks: { strict: true, contexts: checks.map((c) => c.context), checks },
    required_pull_request_reviews: { dismiss_stale_reviews: true },
  };
}

describe("main branch protection", () => {
  test("a full apply cannot activate approval, replace a different App or lose unrelated checks", () => {
    expect(() => auditProtection(live(CI), desired, true)).toThrow("audit-only");
    expect(() =>
      auditProtection(live([...CI, { ...APPROVAL, app_id: null }]), desired, true)
    ).toThrow("audit-only");
    const extra = { context: "external", app_id: 1 };
    expect(() => auditProtection(live([...CI, APPROVAL, extra]), desired, true)).toThrow(
      "audit-only"
    );
  });

  test("refuses replacement even when a compliant snapshot predates a rollback", () => {
    const snapshot = live([...CI, APPROVAL]);
    expect(auditProtection(snapshot, desired, false).compliant).toBe(true);
    expect(() => auditProtection(snapshot, desired, true)).toThrow("audit-only");
  });

  test("keeps the administrator exemption and pins all four required checks to their apps", () => {
    expect(desired.enforce_admins).toBe(false);
    expect(desired.required_pull_request_reviews.dismiss_stale_reviews).toBe(true);
    expect(desired.required_status_checks).toEqual({
      strict: true,
      checks: [...CI, APPROVAL],
    });
    expect(isLiveCompliant(live([...CI, APPROVAL]), desired)).toEqual({
      compliant: true,
      reasons: [],
    });
  });

  test("reports missing approval even when findings are required", () => {
    const findings = { ...APPROVAL, context: "minsky-reviewer/findings" };
    expect(isLiveCompliant(live([...CI, findings]), desired).compliant).toBe(false);
  });

  test("rejects a context with the right name but a missing or different app", () => {
    for (const app_id of [null, -1, 15368]) {
      const state = live([...CI, { ...APPROVAL, app_id }]);
      expect(isLiveCompliant(state, desired).compliant).toBe(false);
    }
  });

  test("detects missing stale dismissal and accidental administrator enforcement", () => {
    const state = live([...CI, APPROVAL]);
    state.required_pull_request_reviews.dismiss_stale_reviews = false;
    expect(isLiveCompliant(state, desired).compliant).toBe(false);
    state.required_pull_request_reviews.dismiss_stale_reviews = true;
    state.enforce_admins.enabled = true;
    expect(isLiveCompliant(state, desired).compliant).toBe(false);
  });
});
