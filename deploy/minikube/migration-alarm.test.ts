import { describe, expect, test } from "bun:test";
import { commitOf, FOLLOWED } from "./gitops-alarm";
import {
  APPROVAL_REQUIRED_CODE,
  buildMigrationFailureFinding,
  evaluateMigrationFailure,
  findCurrentFailedMigrationJobs,
  FLUX_MIGRATION_LABEL,
  formatMigrationTags,
  HEALTH_CHECK_FAILED,
  inventoryJobId,
  isCurrentMigrationHealthFailure,
  isValidMigrationAttempt,
  isValidMigrationTag,
  MIGRATION_APPROVAL_TITLE,
  MIGRATION_ATTEMPT_ANNOTATION,
  MIGRATION_CONTAINER,
  MIGRATION_LABEL,
  MIGRATION_NAMESPACE,
  MIGRATION_STEP,
  MIGRATION_STEP_LABEL,
  MIGRATION_STEP_NAMESPACE_LABEL,
  needsMigrationPodQuery,
  parseApprovalRequiredMessage,
  resolveFollowedSteps,
  TERMINATION_MESSAGE_MAX_BYTES,
  type K8sObject,
} from "./migration-alarm";

const A = "main@sha1:aaaaaaaaa1111111111111111111111111111111";
const B = "main@sha1:bbbbbbbbb2222222222222222222222222222222";
const APPROVAL_REQUIRED_KIND = "approval-required";
const IMAGE =
  "ghcr.io/edobry/minsky-reviewer:main-20261222-232438-57cccd649953d67deb10af0e31d7ee4f09d4aec8";

function makeMigrationKustomization(overrides: Partial<K8sObject> = {}): K8sObject {
  return {
    kind: "Kustomization",
    metadata: { name: MIGRATION_STEP, generation: 2, ...overrides.metadata },
    spec: {
      dependsOn: [{ name: "trial" }],
      ...overrides.spec,
    },
    status: {
      observedGeneration: 2,
      lastAppliedRevision: A,
      lastAttemptedRevision: B,
      conditions: [
        {
          type: "Ready",
          status: "False",
          reason: HEALTH_CHECK_FAILED,
          message: "RAW_FLUX_ERROR: sensitive details",
          observedGeneration: 2,
        },
      ],
      inventory: {
        entries: [
          { id: inventoryJobId(MIGRATION_NAMESPACE, "reviewer-migrate-flux"), v: "v1" },
          { id: inventoryJobId(MIGRATION_NAMESPACE, "ops-migrate-flux"), v: "v1" },
        ],
      },
      ...overrides.status,
    },
  };
}

function makeMigrationJob(
  service: "reviewer" | "ops",
  opts: {
    name?: string;
    namespace?: string;
    uid?: string;
    attempt?: string;
    fluxLabel?: string;
    templateFluxLabel?: string;
    templateMigrationLabel?: string;
    deletionTimestamp?: string;
    failed?: boolean;
    complete?: boolean;
    image?: string;
  } = {}
): K8sObject {
  const fluxLabel = opts.fluxLabel ?? service;
  const conditions = [];
  if (opts.failed !== false) {
    conditions.push({
      type: "Failed",
      status: "True",
      reason: "PodFailurePolicy",
      message: "RAW_JOB_CONDITION_SECRET",
    });
  }
  if (opts.complete) {
    conditions.push({ type: "Complete", status: "True" });
  }
  return {
    kind: "Job",
    metadata: {
      name: opts.name ?? `${service}-migrate-flux`,
      namespace: opts.namespace ?? MIGRATION_NAMESPACE,
      uid: opts.uid ?? `${service}-uid-1`,
      ...(opts.deletionTimestamp ? { deletionTimestamp: opts.deletionTimestamp } : {}),
      labels: {
        [MIGRATION_STEP_LABEL]: MIGRATION_STEP,
        [MIGRATION_STEP_NAMESPACE_LABEL]: FOLLOWED.namespace,
        [MIGRATION_LABEL]: service,
        [FLUX_MIGRATION_LABEL]: fluxLabel,
      },
    },
    spec: {
      template: {
        metadata: {
          labels: {
            [MIGRATION_LABEL]: opts.templateMigrationLabel ?? service,
            [FLUX_MIGRATION_LABEL]: opts.templateFluxLabel ?? fluxLabel,
          },
          annotations: {
            ...(opts.attempt === undefined
              ? { [MIGRATION_ATTEMPT_ANNOTATION]: "1" }
              : { [MIGRATION_ATTEMPT_ANNOTATION]: opts.attempt }),
          },
        },
        spec: {
          containers: [{ name: MIGRATION_CONTAINER, image: opts.image ?? IMAGE }],
        },
      },
    },
    status: { conditions },
  };
}

function makeMigrationPod(
  service: "reviewer" | "ops",
  opts: {
    name?: string;
    namespace?: string;
    jobName?: string;
    jobUid?: string;
    attempt?: string;
    fluxLabel?: string;
    migrationLabel?: string;
    phase?: string;
    containerName?: string;
    exitCode?: number;
    message?: string;
    controller?: boolean;
    deletionTimestamp?: string;
    extraOwner?: boolean;
  } = {}
): K8sObject {
  const ownerReferences = [
    {
      apiVersion: "batch/v1",
      kind: "Job",
      name: opts.jobName ?? `${service}-migrate-flux`,
      uid: opts.jobUid ?? `${service}-uid-1`,
      controller: opts.controller ?? true,
    },
    ...(opts.extraOwner
      ? [
          {
            apiVersion: "batch/v1",
            kind: "Job",
            name: "other-job",
            uid: "other-uid",
            controller: true,
          },
        ]
      : []),
  ];
  return {
    kind: "Pod",
    metadata: {
      name: opts.name ?? `${service}-migrate-flux-abc`,
      namespace: opts.namespace ?? MIGRATION_NAMESPACE,
      ...(opts.deletionTimestamp ? { deletionTimestamp: opts.deletionTimestamp } : {}),
      labels: {
        [MIGRATION_LABEL]: opts.migrationLabel ?? service,
        [FLUX_MIGRATION_LABEL]: opts.fluxLabel ?? service,
      },
      annotations: {
        [MIGRATION_ATTEMPT_ANNOTATION]: opts.attempt ?? "1",
      },
      ownerReferences,
    },
    spec: { containers: [{ name: MIGRATION_CONTAINER, image: IMAGE }] },
    status: {
      phase: opts.phase ?? "Failed",
      containerStatuses: [
        {
          name: opts.containerName ?? MIGRATION_CONTAINER,
          state: {
            terminated: {
              exitCode: opts.exitCode ?? 1,
              message: opts.message,
            },
          },
        },
      ],
    },
  };
}

describe("migration tag, attempt, and envelope validation", () => {
  test("validates migration tags including historical hyphenated tags", () => {
    for (const valid of [
      "0001_initial",
      "0042_add_users_table",
      "0019_fix-legacy-index",
      "0129_a1_b2-c3_d4",
    ]) {
      expect(isValidMigrationTag(valid)).toBe(true);
    }

    for (const invalid of [
      "",
      "001_short",
      "00001_long",
      "0001_",
      "0001__double",
      "0001_a--b",
      "0001_a_-b",
      "0001_a-_b",
      "0001_trailing_",
      "0001_trailing-",
      "0001_UpperCase",
      "0001_with space",
      "0001_semi;drop",
      "0001_newline\nfoo",
      null,
      42,
    ]) {
      expect(isValidMigrationTag(invalid)).toBe(false);
    }
  });

  test("validates nonnegative decimal retry attempts", () => {
    for (const valid of ["0", "1", "2", "42", "1000"]) {
      expect(isValidMigrationAttempt(valid)).toBe(true);
    }
    expect(isValidMigrationAttempt("9007199254740992")).toBe(false);
    for (const invalid of ["", "-1", "01", "00", "1.5", " 1", "1 ", "abc", undefined, 1]) {
      expect(isValidMigrationAttempt(invalid)).toBe(false);
    }
  });

  test("parses valid compact v1 envelope and rejects malformed, duplicate, extra-field, and oversized payloads", () => {
    const hyphenTag = "0002_fix-legacy-tag";
    const validPayload = JSON.stringify({
      code: APPROVAL_REQUIRED_CODE,
      tags: ["0001_init", hyphenTag],
    });
    expect(parseApprovalRequiredMessage(validPayload)).toEqual({
      code: APPROVAL_REQUIRED_CODE,
      tags: ["0001_init", hyphenTag],
    });
    expect(parseApprovalRequiredMessage(`${validPayload}\n`)).toEqual({
      code: APPROVAL_REQUIRED_CODE,
      tags: ["0001_init", hyphenTag],
    });

    const rejected: unknown[] = [
      undefined,
      "",
      "not json",
      "[]",
      "null",
      ` ${validPayload}`,
      `${validPayload}\n\n`,
      JSON.stringify({ code: "wrong.code", tags: ["0001_init"] }),
      JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: [] }),
      JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: ["0001_init", "0001_init"] }),
      JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: ["0001_init"], extra: "nope" }),
      JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: ["bad-tag"] }),
    ];
    for (const bad of rejected) {
      expect(parseApprovalRequiredMessage(bad)).toBeUndefined();
    }

    // Exact 4096-byte boundary vs 4097 bytes
    const prefix = `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0001_`;
    const suffix = `"]}`;
    const exactFill = "a".repeat(TERMINATION_MESSAGE_MAX_BYTES - prefix.length - suffix.length);
    const exactPayload = `${prefix}${exactFill}${suffix}`;
    expect(Buffer.byteLength(exactPayload, "utf8")).toBe(TERMINATION_MESSAGE_MAX_BYTES);
    expect(parseApprovalRequiredMessage(exactPayload)?.tags).toEqual([`0001_${exactFill}`]);

    const overPayload = `${prefix}${exactFill}b${suffix}`;
    expect(Buffer.byteLength(overPayload, "utf8")).toBe(TERMINATION_MESSAGE_MAX_BYTES + 1);
    expect(parseApprovalRequiredMessage(overPayload)).toBeUndefined();
  });

  test("only the producer's compact encoding is unambiguous, even for escaped keys", () => {
    const code = `"code":"${APPROVAL_REQUIRED_CODE}"`;
    const tags = '"tags":["0002_second"]';
    for (const body of [
      `{${code},"tags":["0001_first"],${tags}}`,
      `{"code":"different",${code},${tags}}`,
      `{${code},"ta\\u0067s":["0001_first"],${tags}}`,
      `{${tags},${code}}`,
      `{${code}, ${tags}}`,
    ]) {
      expect(parseApprovalRequiredMessage(body)).toBeUndefined();
    }
  });

  test("formats long tag lists without cutting an identifier or hiding omission", () => {
    const many = Array.from(
      { length: 20 },
      (_, i) => `${String(i + 1).padStart(4, "0")}_migration_step_alpha`
    );
    const formatted = formatMigrationTags(many, 120);
    expect(formatted.length).toBeLessThanOrEqual(120);
    expect(formatted).toContain("20 total)");
    expect(formatted).not.toContain("...");
    for (const part of formatted.split(" (+")[0]?.split(", ") ?? []) {
      expect(isValidMigrationTag(part)).toBe(true);
    }

    const hugeSingle = [`0001_${"x".repeat(200)}`, `0002_${"y".repeat(200)}`];
    expect(formatMigrationTags(hugeSingle, 80)).toBe("2 pending migrations");
  });
});

describe("Flux condition, inventory, Job, and Pod binding", () => {
  const approval = JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: ["0042_add_col"] });
  const evaluate = (
    workloads: K8sObject[],
    pods = [makeMigrationPod("reviewer", { message: approval })],
    step = makeMigrationKustomization()
  ) =>
    evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads,
      migrationPods: { items: pods },
      fluxNamespace: FOLLOWED.namespace,
      commitOfImage: commitOf,
    }).kind;
  const completedOps = () => makeMigrationJob("ops", { failed: false, complete: true });

  test("an inventory failure cannot disappear behind a conflicting Flux ownership label", () => {
    const reviewer = makeMigrationJob("reviewer");
    expect(evaluate([reviewer, completedOps()])).toBe(APPROVAL_REQUIRED_KIND);
    const conflicts: Record<string, string>[] = [
      { [MIGRATION_STEP_LABEL]: "trial" },
      { [MIGRATION_STEP_NAMESPACE_LABEL]: "wrong-namespace" },
      { [MIGRATION_STEP_NAMESPACE_LABEL]: "" },
    ];
    for (const labels of conflicts) {
      const ops = makeMigrationJob("ops");
      const conflicting: K8sObject = {
        ...ops,
        metadata: { ...ops.metadata, labels: { ...ops.metadata?.labels, ...labels } },
      };
      expect(evaluate([reviewer, conflicting])).toBe("generic");
    }
  });

  test("missing, duplicated or contradictory inventory and condition data stays generic", () => {
    const job = makeMigrationJob("reviewer");
    const workloads = [job, completedOps()];
    expect(evaluate([job])).toBe("generic");
    expect(evaluate([...workloads, completedOps()])).toBe("generic");
    expect(evaluate([job, makeMigrationJob("ops", { failed: false })])).toBe("generic");
    const step = makeMigrationKustomization();
    const entries = step.status?.inventory?.entries ?? [];
    for (const inventory of [
      { entries: [...entries, ...entries] },
      { entries: [...entries, { id: "corrupt" }] },
      { entries: entries.map((entry) => ({ ...entry, v: "v2" })) },
    ]) {
      expect(
        evaluate(workloads, undefined, makeMigrationKustomization({ status: { inventory } }))
      ).toBe("generic");
    }
    const conditions = step.status?.conditions ?? [];
    for (const condition of [
      { type: "Ready", status: "True", observedGeneration: 2 },
      { type: "Healthy", status: "False", observedGeneration: 1 },
    ]) {
      const conflicting = makeMigrationKustomization({
        status: { conditions: [...conditions, condition] },
      });
      expect(evaluate(workloads, undefined, conflicting)).toBe("generic");
    }
  });

  test("rejects an unbound or malformed migration container, label or image", () => {
    const job = makeMigrationJob("reviewer");
    const ops = completedOps();
    const pod = makeMigrationPod("reviewer", { message: approval });
    // The renderer binds both labels to a service. A bare true cannot establish which one.
    expect(
      evaluate(
        [makeMigrationJob("reviewer", { fluxLabel: "true" }), ops],
        [makeMigrationPod("reviewer", { message: approval, fluxLabel: "true" })]
      )
    ).toBe("generic");
    const migrate = { name: MIGRATION_CONTAINER, image: IMAGE };
    for (const containers of [
      [{ name: "other", image: IMAGE }],
      [migrate, migrate],
      [{ ...migrate, image: "" }],
    ]) {
      const template = { ...job.spec?.template, spec: { containers } };
      expect(evaluate([{ ...job, spec: { template } }, ops])).toBe("generic");
    }
    const different = { ...migrate, image: "different" };
    expect(evaluate([job, ops], [{ ...pod, spec: { containers: [different] } }])).toBe("generic");
  });

  test("only exit 1 can signal missing approval and the failed Pod must be unique", () => {
    const workloads = [makeMigrationJob("reviewer"), completedOps()];
    const makePod = (exitCode: number) =>
      makeMigrationPod("reviewer", { message: approval, exitCode });
    expect(evaluate(workloads, [makePod(1)])).toBe(APPROVAL_REQUIRED_KIND);
    for (const code of [2, 0, 137, -1]) {
      expect(evaluate(workloads, [makePod(code)])).toBe("generic");
    }
    expect(evaluate(workloads, [makePod(1), makePod(1)])).toBe("generic");
    const conflict = makeMigrationPod("reviewer", { message: approval, extraOwner: true });
    expect(evaluate(workloads, [makePod(1), conflict])).toBe("generic");
    const old = makeMigrationPod("reviewer", { jobUid: "retired" });
    expect(evaluate(workloads, [old, makePod(1)])).toBe(APPROVAL_REQUIRED_KIND);
  });

  test("accepts current HealthCheckFailed including first reconciliation with lagging outer observedGeneration", () => {
    const firstReconcile = makeMigrationKustomization({
      metadata: { name: MIGRATION_STEP, generation: 1 },
      status: {
        observedGeneration: undefined,
        lastAppliedRevision: undefined,
        lastAttemptedRevision: B,
        conditions: [
          {
            type: "Ready",
            status: "False",
            reason: HEALTH_CHECK_FAILED,
            observedGeneration: 1,
          },
        ],
      },
    });
    expect(isCurrentMigrationHealthFailure(firstReconcile, B)).toBe(true);

    const laggingOuter = makeMigrationKustomization({
      metadata: { name: MIGRATION_STEP, generation: 3 },
      status: {
        observedGeneration: 2,
        lastAttemptedRevision: B,
        conditions: [
          {
            type: "Ready",
            status: "False",
            reason: HEALTH_CHECK_FAILED,
            observedGeneration: 3,
          },
        ],
      },
    });
    expect(isCurrentMigrationHealthFailure(laggingOuter, B)).toBe(true);

    // Reject missing or stale condition observedGeneration
    const missingCondGen = makeMigrationKustomization({
      status: {
        observedGeneration: 2,
        lastAttemptedRevision: B,
        conditions: [{ type: "Ready", status: "False", reason: HEALTH_CHECK_FAILED }],
      },
    });
    expect(isCurrentMigrationHealthFailure(missingCondGen, B)).toBe(false);

    const staleCondGen = makeMigrationKustomization({
      status: {
        observedGeneration: 2,
        lastAttemptedRevision: B,
        conditions: [
          { type: "Ready", status: "False", reason: HEALTH_CHECK_FAILED, observedGeneration: 1 },
        ],
      },
    });
    expect(isCurrentMigrationHealthFailure(staleCondGen, B)).toBe(false);

    // Reject mismatched revision or non-HealthCheckFailed reason
    expect(isCurrentMigrationHealthFailure(makeMigrationKustomization(), A)).toBe(false);
    const buildFailed = makeMigrationKustomization({
      status: {
        observedGeneration: 2,
        lastAttemptedRevision: B,
        conditions: [
          { type: "Ready", status: "False", reason: "BuildFailed", observedGeneration: 2 },
        ],
      },
    });
    expect(isCurrentMigrationHealthFailure(buildFailed, B)).toBe(false);
  });

  test("ignores stale retained Jobs and rejects deleting or mismatched inventory Jobs", () => {
    const step = makeMigrationKustomization();
    const staleJob = makeMigrationJob("reviewer", {
      name: "reviewer-migrate-deadbeef1234",
      uid: "stale-uid",
    });
    const currentJob = makeMigrationJob("ops", {
      uid: "ops-uid-9",
      attempt: "0",
    });

    const found = findCurrentFailedMigrationJobs(
      step,
      [staleJob, currentJob, makeMigrationJob("reviewer", { failed: false, complete: true })],
      "flux-system",
      commitOf
    );
    expect(found.ambiguous).toBe(false);
    expect(found.jobs).toHaveLength(1);
    expect(found.jobs[0]).toMatchObject({ service: "ops", uid: "ops-uid-9", attempt: "0" });

    const deletingJob = makeMigrationJob("reviewer", {
      deletionTimestamp: "2026-12-27T20:00:00Z",
    });
    expect(
      findCurrentFailedMigrationJobs(step, [deletingJob, completedOps()], "flux-system", commitOf)
        .ambiguous
    ).toBe(true);

    const badAttemptJob = makeMigrationJob("reviewer", { attempt: "-1" });
    expect(
      findCurrentFailedMigrationJobs(step, [badAttemptJob, completedOps()], "flux-system", commitOf)
        .ambiguous
    ).toBe(true);
  });

  test("only requests Pod query on a relevant failed migration step with a matching failed inventory Job", () => {
    const fluxBase = [
      {
        kind: "GitRepository",
        metadata: { name: "infra" },
        status: { artifact: { revision: B }, conditions: [{ type: "Ready", status: "True" }] },
      },
      {
        kind: "Kustomization",
        metadata: { name: "trial" },
        status: {
          lastAppliedRevision: B,
          lastAttemptedRevision: B,
          conditions: [{ type: "Ready", status: "True" }],
        },
      },
      makeMigrationKustomization(),
      {
        kind: "Kustomization",
        metadata: { name: "services" },
        spec: { dependsOn: [{ name: MIGRATION_STEP }] },
        status: { conditions: [{ type: "Ready", status: "False", reason: "DependencyNotReady" }] },
      },
    ];

    const withCurrentJob = {
      flux: { items: fluxBase },
      workloads: { items: [makeMigrationJob("reviewer"), completedOps()] },
    };
    expect(needsMigrationPodQuery(withCurrentJob, FOLLOWED, commitOf)).toBe(true);
    for (const conditions of [
      [{ type: "Ready", status: "False" }],
      [
        { type: "Ready", status: "True" },
        { type: "SourceVerified", status: "False" },
      ],
    ]) {
      const source = { ...fluxBase[0], status: { artifact: { revision: B }, conditions } };
      const flux = { items: [source, ...fluxBase.slice(1)] };
      expect(needsMigrationPodQuery({ ...withCurrentJob, flux }, FOLLOWED, commitOf)).toBe(false);
    }

    // Stale retained Job alone does NOT trigger a Pod query
    const onlyStaleJob = {
      flux: { items: fluxBase },
      workloads: { items: [makeMigrationJob("reviewer", { name: "reviewer-migrate-old123" })] },
    };
    expect(needsMigrationPodQuery(onlyStaleJob, FOLLOWED, commitOf)).toBe(false);

    // Upstream trial failure suppresses migration Pod query
    const trialFailed = {
      flux: {
        items: [
          fluxBase[0],
          {
            kind: "Kustomization",
            metadata: { name: "trial" },
            status: {
              lastAppliedRevision: A,
              lastAttemptedRevision: B,
              conditions: [{ type: "Ready", status: "False", reason: HEALTH_CHECK_FAILED }],
            },
          },
          fluxBase[2],
          fluxBase[3],
        ],
      },
      workloads: { items: [makeMigrationJob("reviewer"), completedOps()] },
    };
    expect(needsMigrationPodQuery(trialFailed, FOLLOWED, commitOf)).toBe(false);
  });

  test("rejects same-name recreated Job UID mismatch, wrong container, wrong attempt, and conflicting Pods", () => {
    const step = makeMigrationKustomization();
    const job = makeMigrationJob("reviewer", { uid: "new-uid-2", attempt: "2" });
    const validMsg = JSON.stringify({
      code: APPROVAL_REQUIRED_CODE,
      tags: ["0042_add_col"],
    });

    // Old Pod from same-name recreated Job (old UID)
    const oldUidResult = evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads: [job, completedOps()],
      migrationPods: {
        items: [
          makeMigrationPod("reviewer", { jobUid: "old-uid-1", attempt: "2", message: validMsg }),
        ],
      },
      fluxNamespace: "flux-system",
      commitOfImage: commitOf,
    });
    expect(oldUidResult.kind).toBe("generic");

    // Wrong retry annotation on owned Pod
    const wrongAttemptResult = evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads: [job, completedOps()],
      migrationPods: {
        items: [
          makeMigrationPod("reviewer", { jobUid: "new-uid-2", attempt: "1", message: validMsg }),
        ],
      },
      fluxNamespace: "flux-system",
      commitOfImage: commitOf,
    });
    expect(wrongAttemptResult.kind).toBe("generic");

    // Wrong container name
    const wrongContainerResult = evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads: [job, completedOps()],
      migrationPods: {
        items: [
          makeMigrationPod("reviewer", {
            jobUid: "new-uid-2",
            attempt: "2",
            containerName: "sidecar",
            message: validMsg,
          }),
        ],
      },
      fluxNamespace: "flux-system",
      commitOfImage: commitOf,
    });
    expect(wrongContainerResult.kind).toBe("generic");

    // Ambiguous: two owned failed Pods with different tag sets
    const ambiguousPodsResult = evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads: [job, completedOps()],
      migrationPods: {
        items: [
          makeMigrationPod("reviewer", {
            name: "pod-1",
            jobUid: "new-uid-2",
            attempt: "2",
            message: validMsg,
          }),
          makeMigrationPod("reviewer", {
            name: "pod-2",
            jobUid: "new-uid-2",
            attempt: "2",
            message: JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: ["0043_other"] }),
          }),
        ],
      },
      fluxNamespace: "flux-system",
      commitOfImage: commitOf,
    });
    expect(ambiguousPodsResult.kind).toBe("generic");

    // Mixed causes across two failed inventory Jobs -> falls back to generic
    const opsJob = makeMigrationJob("ops", { uid: "ops-uid-1", attempt: "1" });
    const mixedJobsResult = evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads: [job, opsJob],
      migrationPods: {
        items: [
          makeMigrationPod("reviewer", { jobUid: "new-uid-2", attempt: "2", message: validMsg }),
          makeMigrationPod("ops", {
            jobUid: "ops-uid-1",
            attempt: "1",
            message: "FATAL: db timeout",
          }),
        ],
      },
      fluxNamespace: "flux-system",
      commitOfImage: commitOf,
    });
    expect(mixedJobsResult.kind).toBe("generic");

    // Valid ops + reviewer approval-required together
    const bothApproved = evaluateMigrationFailure({
      step,
      fetchedRevision: B,
      workloads: [job, opsJob],
      migrationPods: {
        items: [
          makeMigrationPod("reviewer", { jobUid: "new-uid-2", attempt: "2", message: validMsg }),
          makeMigrationPod("ops", {
            jobUid: "ops-uid-1",
            attempt: "1",
            message: JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: ["0100_ops-change"] }),
          }),
        ],
      },
      fluxNamespace: "flux-system",
      commitOfImage: commitOf,
    });
    expect(bothApproved.kind).toBe(APPROVAL_REQUIRED_KIND);
    const finding = buildMigrationFailureFinding({
      evaluation: bothApproved,
      attempted: B,
      applied: A,
      refusedTitle: "REFUSED",
      notFollowingTitle: "NOT_FOLLOWING",
    });
    expect(finding.title).toBe(MIGRATION_APPROVAL_TITLE);
    expect(finding.text).toContain("ops (commit 57cccd649)");
    expect(finding.text).toContain("0100_ops-change");
    expect(finding.text).toContain("reviewer (commit 57cccd649)");
    expect(finding.text).toContain("0042_add_col");
  });

  test("resolves declared migration step without altering legacy two-step clusters", () => {
    const twoStepFlux: K8sObject[] = [
      {
        kind: "Kustomization",
        metadata: { name: "services" },
        spec: { dependsOn: [{ name: "trial" }] },
      },
    ];
    expect(resolveFollowedSteps(twoStepFlux, FOLLOWED)).toEqual(["trial", "services"]);

    const threeStepFlux: K8sObject[] = [
      {
        kind: "Kustomization",
        metadata: { name: "services" },
        spec: { dependsOn: [{ name: MIGRATION_STEP }] },
      },
    ];
    expect(resolveFollowedSteps(threeStepFlux, FOLLOWED)).toEqual([
      "trial",
      MIGRATION_STEP,
      "services",
    ]);
  });
});
