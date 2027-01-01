import { describe, expect, test } from "bun:test";
import { resolveDelegation, type DelegationPolicy } from "./provider-policy";

const stoppedReason = "provider-stopped";
const now = Date.UTC(2026, 11, 31, 1);
const subject = {
  resourceId: "res",
  provider: "broker",
  accountRef: "account",
  subscriptionId: "subscription",
  planId: "included",
};
const route = {
  evidenceId: "exact-route",
  resourceId: subject.resourceId,
  payer: subject.provider,
  accountRef: subject.accountRef,
  subscriptionId: subject.subscriptionId,
  planId: subject.planId,
  modelId: "model",
  provider: "gemini",
  verifiedAt: now - 10,
  validUntil: now + 30,
};
const job = {
  jobId: "work",
  delegation: { jobId: "work", attemptId: "attempt-1", client: "codex", routes: [route] },
};
const policy: DelegationPolicy = {
  authority: "operator",
  sourceRef: "direction",
  revision: "v2",
  effectiveAt: now - 100,
  validUntil: now + 50,
  preferred: [],
  providers: [{ provider: "gemini", effect: "allow" }],
};

describe("delegation evidence", () => {
  test("only the separately verified model provider can match an allowance", () => {
    const decide = resolveDelegation({ assessedAt: now, delegationPolicy: policy }, job);
    expect(decide(subject, route.modelId)).toMatchObject({
      kind: "allowed",
      direction: {
        provider: route.provider,
        revision: policy.revision,
        validUntil: route.validUntil,
      },
    });
    expect(decide(subject, "another-model")).toMatchObject({ kind: "hold" });
    expect(decide({ ...subject, accountRef: "replacement" }, route.modelId)).toMatchObject({
      kind: "hold",
    });
  });

  test("a named exception covers only the specified attempt and ends at its deadline", () => {
    const exception = {
      jobId: job.jobId,
      client: job.delegation.client,
      attemptId: job.delegation.attemptId,
      evidenceId: route.evidenceId,
      resourceId: subject.resourceId,
      modelId: route.modelId,
      sourceRef: "explicit-exception",
      startsAt: now,
      validUntil: now + 5,
    };
    const stop = { provider: "gemini", effect: "stop", exceptions: [exception] } as const;
    const check = (at: number, replacement = exception) =>
      resolveDelegation(
        {
          assessedAt: at,
          delegationPolicy: { ...policy, providers: [{ ...stop, exceptions: [replacement] }] },
        },
        job
      )(subject, route.modelId);
    expect(check(now)).toMatchObject({
      kind: "allowed",
      direction: { exceptionRef: exception.sourceRef, validUntil: now + 5 },
    });
    for (const change of [
      { client: "claude" },
      { attemptId: "retry" },
      { jobId: "another" },
      { resourceId: "different" },
      { modelId: "alternate" },
      { evidenceId: "changed" },
    ])
      expect(check(now, { ...exception, ...change })).toMatchObject({
        kind: "hold",
        reason: stoppedReason,
      });
    expect(check(now - 1)).toMatchObject({ kind: "hold", direction: { validUntil: now } });
    expect(check(now + 5)).toMatchObject({ kind: "hold", reason: stoppedReason });

    const second = { ...exception, sourceRef: "other-exception", validUntil: now + 10 };
    const overlap = (at: number, startsAt = now) =>
      resolveDelegation(
        {
          assessedAt: at,
          delegationPolicy: {
            ...policy,
            providers: [{ ...stop, exceptions: [exception, { ...second, startsAt }] }],
          },
        },
        job
      )(subject, route.modelId);
    expect(overlap(now)).toMatchObject({
      kind: "hold",
      reason: stoppedReason,
      direction: { validUntil: now + 5 },
    });
    expect(overlap(now + 5)).toMatchObject({
      kind: "allowed",
      direction: { exceptionRef: second.sourceRef, validUntil: now + 10 },
    });
    expect(overlap(now + 10)).toMatchObject({ kind: "hold", reason: stoppedReason });
  });

  test("an unreadable direction, duplicate identity or stale proof holds only delegated work", () => {
    for (const delegationPolicy of [
      null,
      undefined,
      { ...policy, revision: "" },
      { ...policy, effectiveAt: now + 1 },
      { ...policy, validUntil: now },
      {
        ...policy,
        providers: [...policy.providers, { provider: "gemini", effect: "stop" as const }],
      },
      { ...policy, preferred: ["gemini", "gemini"] },
    ]) {
      const input = { assessedAt: now, delegationPolicy };
      expect(resolveDelegation(input, job)(subject, route.modelId)).toMatchObject({
        kind: "hold",
        reason: "provider-policy-unverified",
      });
      for (const operation of ["embeddings", "indexing"]) {
        expect(
          resolveDelegation(input, { operation, jobId: "service" })(subject, route.modelId).kind
        ).toBe("independent");
        expect(resolveDelegation(input, { ...job, operation })(subject, route.modelId).kind).toBe(
          "hold"
        );
      }
    }
    const input = { assessedAt: now, delegationPolicy: policy };
    for (const routes of [
      [],
      [route, route],
      [route, { ...route, provider: "replacement" }],
      [{ ...route, evidenceId: "" }],
      [{ ...route, verifiedAt: now + 1 }],
      [{ ...route, validUntil: now }],
      [{ ...route, payer: route.provider }],
      [{ ...route, subscriptionId: "other" }],
      [{ ...route, planId: "replacement" }],
    ]) {
      const claim = { ...job, delegation: { ...job.delegation, routes } };
      expect(resolveDelegation(input, claim)(subject, route.modelId)).toMatchObject({
        kind: "hold",
        reason: "provider-binding-unverified",
      });
    }
    expect(resolveDelegation(input, { jobId: job.jobId })(subject, route.modelId).kind).toBe(
      "hold"
    );
    expect(resolveDelegation({ assessedAt: now }, job)(subject, route.modelId).kind).toBe("hold");
  });
});
