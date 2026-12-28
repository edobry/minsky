import { describe, expect, test } from "bun:test";
import { deliver, type Message } from "./backup-alarm";
import {
  commitOf,
  duration,
  FRESH,
  gitopsAlarmJob,
  judge,
  note,
  ownedPaths,
  questions,
  type FollowState,
  type Reading,
} from "./gitops-alarm";
import { JOBS } from "./jobs";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 23, 19, 0, 0);
const at = (minute: number) => START + minute * MINUTE;

const LABEL = "kustomize.toolkit.fluxcd.io/name";
/** The part of Flux that applies, and the name under which it owns fields. */
const KUSTOMIZE = "kustomize-controller";
const SOURCE_CONTROLLER = "source-controller";
/** Flux's reason when what it applied does not become healthy. */
const UNHEALTHY = "HealthCheckFailed";
/** What Flux says while it waits for what it applied. */
const CHECKING = "Running health checks";
const HOME_FOLDER = "/private/cluster";
const A = "main@sha1:aaaaaaaaa1111111111111111111111111111111";
const B = "main@sha1:bbbbbbbbb2222222222222222222222222222222";
const C = "main@sha1:ccccccccc3333333333333333333333333333333";
const IMAGE =
  "ghcr.io/edobry/minsky-reviewer:main-20261222-232438-57cccd649953d67deb10af0e31d7ee4f09d4aec8";

const NOT_FOLLOWING = "Minsky: the cluster is not following Minsky-Infra";
const REFUSED = "Minsky: a new version was refused";
const BY_HAND = "Minsky: the cluster was changed by hand";
const AGAIN = "Minsky: the cluster follows Minsky-Infra again";

type Loose = Record<string, unknown>;
const ready = (status = "True", reason = "ReconciliationSucceeded", message = "") => ({
  conditions: [{ type: "Ready", status, reason, message }],
});
const source = (status: Loose = {}, spec: Loose = {}) => ({
  kind: "GitRepository",
  metadata: { name: "infra" },
  spec: { interval: "5m", ...spec },
  status: { ...ready("True", "Succeeded"), artifact: { revision: A }, ...status },
});
const step = (name: "trial" | "services", status: Loose = {}, spec: Loose = {}) => ({
  kind: "Kustomization",
  metadata: { name },
  spec: {
    interval: "1h",
    timeout: name === "trial" ? "30m" : "65m",
    ...(name === "services" ? { dependsOn: [{ name: "trial" }] } : {}),
    ...spec,
  },
  status: { ...ready(), lastAppliedRevision: A, lastAttemptedRevision: A, ...status },
});
const part = (name: string, availableReplicas = 1) => ({
  kind: "Deployment",
  metadata: { name },
  status: { availableReplicas },
});
const FLUX_OWNER = {
  manager: KUSTOMIZE,
  operation: "Apply",
  time: "2026-12-23T18:00:00Z",
  fieldsV1: { "f:spec": { "f:template": { "f:spec": { "f:containers": {} } } } },
};
const STATUS_OWNER = {
  manager: "kube-controller-manager",
  operation: "Update",
  subresource: "status",
  time: "2026-12-23T18:01:00Z",
  fieldsV1: { "f:status": { "f:availableReplicas": {} } },
};
const deployment = (name: string, owners: Loose[] = [], spec: Loose = {}, status: Loose = {}) => ({
  kind: "Deployment",
  metadata: {
    name,
    namespace: "local-minsky",
    generation: 3,
    labels: { [LABEL]: "services" },
    managedFields: [FLUX_OWNER, STATUS_OWNER, ...owners],
  },
  spec: { replicas: 1, template: { spec: { containers: [{ name, image: IMAGE }] } }, ...spec },
  status: { observedGeneration: 3, updatedReplicas: 1, availableReplicas: 1, ...status },
});
const trialOf = (service: string, failed?: { reason: string; message: string }) => ({
  kind: "Job",
  metadata: { name: `${service}-trial`, namespace: "local-minsky", labels: { [LABEL]: "trial" } },
  spec: {
    template: {
      metadata: { labels: { "minsky.dev/trial": service } },
      spec: { containers: [{ name: service, image: IMAGE }] },
    },
  },
  status: {
    conditions: [failed ? { type: "Failed", status: "True", ...failed } : { type: "Complete" }],
  },
});

type Parts = {
  source?: Loose;
  trial?: Loose;
  services?: Loose;
  parts?: Loose[];
  workloads?: Loose[];
};
const cluster = (over: Parts = {}): Reading => ({
  flux: {
    items: [
      over.source ?? source(),
      over.trial ?? step("trial"),
      over.services ?? step("services"),
      ...(over.parts ?? [part(SOURCE_CONTROLLER), part(KUSTOMIZE)]),
    ],
  },
  workloads: {
    items: over.workloads ?? [
      deployment("reviewer"),
      deployment("ops"),
      trialOf("reviewer"),
      trialOf("ops"),
    ],
  },
});

/** One look a minute, `count` of them from minute `from`, each reading what `reading` gives. */
function looks(
  state: FollowState,
  from: number,
  count: number,
  reading: Reading | ((minute: number) => Reading) = cluster()
): FollowState {
  for (let minute = from; minute < from + count; minute++) {
    const read = typeof reading === "function" ? reading(minute) : reading;
    state = note(state, judge(read, state.given), at(minute));
  }
  return state;
}

/** A cluster that the job has seen following for ten minutes. */
const FOLLOWING = looks(FRESH, -10, 10);
const titles = (state: FollowState) => state.outbox.map((message) => message.title);
const text = (state: FollowState) => state.outbox.map((message) => message.message).join("\n");

// The trial of B is through and the services have not taken it over.
const SERVICES_BEHIND = cluster({
  source: source({ artifact: { revision: B } }),
  trial: step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
  services: step("services", { ...ready("Unknown", "Progressing", CHECKING) }),
});
const KEY_EXPIRED = cluster({
  source: source(
    ready("False", "GitOperationFailed", "ssh: handshake failed: unable to authenticate")
  ),
});
const UNSIGNED = "Minsky: a commit of Minsky-Infra was refused";
/** Flux's reason for a commit whose signature it does not accept. */
const BAD_SIGNATURE = "InvalidCommitSignature";
/** Flux's reason when it cannot read its list of trusted keys. */
const KEY_LIST_UNREAD = "VerificationError";
const commitIn = (revision: string) => revision.split(":").at(-1) ?? revision;
/** What Flux says about a commit it refuses, as source-controller 1.10.3 words it. */
const refusalOf = (revision: string) => ({
  status: "False",
  reason: BAD_SIGNATURE,
  message: `signature verification of commit '${commitIn(revision)}' failed: unable to verify Git commit SSH signature`,
});
// The newest commit is not signed with a trusted key. What was fetched before stays fetched.
const unsigned = (revision: string, verdictOnlyInReady = false) =>
  cluster({
    source: source({
      conditions: [
        { type: "Ready", ...refusalOf(revision) },
        ...(verdictOnlyInReady ? [] : [{ type: "SourceVerified", ...refusalOf(revision) }]),
      ],
    }),
  });
const KEY_LIST_MISSING = cluster({
  source: source({
    conditions: [
      { type: "Ready", status: "False", reason: KEY_LIST_UNREAD },
      {
        type: "SourceVerified",
        status: "False",
        reason: KEY_LIST_UNREAD,
        message: 'public keys secret error: secrets "trusted-keys" not found',
      },
    ],
  }),
});
const TRIAL_FAILED = cluster({
  source: source({ artifact: { revision: B } }),
  trial: step("trial", {
    ...ready("False", UNHEALTHY, "Job/local-minsky/reviewer-trial failed"),
    lastAttemptedRevision: B,
  }),
  services: step("services", ready("False", "DependencyNotReady", "trial is not ready")),
  workloads: [
    deployment("reviewer"),
    deployment("ops"),
    trialOf("reviewer", { reason: "BackoffLimitExceeded", message: "Job has reached its limit" }),
    trialOf("ops"),
  ],
});
const SCALE_OWNER = {
  manager: "kubectl",
  operation: "Update",
  subresource: "scale",
  time: "2026-12-23T19:00:00Z",
  fieldsV1: { "f:spec": { "f:replicas": {} } },
};
const withReviewer = (owners: Loose[] = [], spec: Loose = {}, status: Loose = {}) =>
  cluster({
    workloads: [
      deployment("reviewer", owners, spec, status),
      deployment("ops"),
      trialOf("reviewer"),
      trialOf("ops"),
    ],
  });
// As a test cluster showed it: `kubectl scale` leaves no owner of the count behind.
const SWITCHED_OFF = withReviewer([], { replicas: 0 }, { availableReplicas: 0 });

describe("a cluster that follows", () => {
  test("raises nothing, however long", () => {
    expect(judge(cluster()).findings).toEqual([]);
    expect(looks(FOLLOWING, 0, 500).outbox).toEqual([]);
  });

  test("reads Flux's times and the commit in an image's tag", () => {
    expect([duration("65m"), duration("1h"), duration("1h5m0s"), duration("30s")]).toEqual([
      65 * MINUTE,
      60 * MINUTE,
      65 * MINUTE,
      30_000,
    ]);
    for (const unreadable of ["", "soon", "5", 5, undefined])
      expect(duration(unreadable)).toBeUndefined();
    expect(commitOf(IMAGE)).toBe("57cccd649");
    expect(commitOf("localhost:5000/trial/app:v2")).toBe("v2");
    expect(commitOf(undefined)).toBe("unknown");
  });
});

describe("the newest commit is not taken over", () => {
  test("a version that comes up within the step's own limit raises nothing", () => {
    const state = looks(looks(FOLLOWING, 0, 65, SERVICES_BEHIND), 65, 30);
    expect(state.outbox).toEqual([]);
  });

  test("one message when it does not, however long that lasts", () => {
    const state = looks(FOLLOWING, 0, 66, SERVICES_BEHIND);
    expect(titles(state)).toEqual([NOT_FOLLOWING]);
    expect(text(state)).toContain("The step services has not taken over commit bbbbbbbbb");
    expect(text(state)).toContain("The cluster runs aaaaaaaaa");
    expect(looks(FOLLOWING, 0, 600, SERVICES_BEHIND).outbox).toHaveLength(1);
  });

  test("a trial that never ends is one message after its own limit, none for the step behind it", () => {
    const stuck = cluster({ source: source({ artifact: { revision: B } }) });
    expect(looks(FOLLOWING, 0, 30, stuck).outbox).toEqual([]);
    expect(text(looks(FOLLOWING, 0, 31, stuck))).toContain("The step trial has not taken over");
    expect(looks(FOLLOWING, 0, 600, stuck).outbox).toHaveLength(1);
  });

  test("the limit is the one the cluster's own step names", () => {
    const quick = cluster({
      source: source({ artifact: { revision: B } }),
      trial: step("trial", { lastAppliedRevision: B }),
      services: step("services", {}, { timeout: "10m" }),
    });
    expect(looks(FOLLOWING, 0, 10, quick).outbox).toEqual([]);
    expect(looks(FOLLOWING, 0, 11, quick).outbox).toHaveLength(1);
  });

  test("a newer commit starts the time again", () => {
    const newer = cluster({
      source: source({ artifact: { revision: C } }),
      trial: step("trial", { lastAppliedRevision: C }),
    });
    const state = looks(looks(FOLLOWING, 0, 60, SERVICES_BEHIND), 60, 65, newer);
    expect(state.outbox).toEqual([]);
    expect(looks(state, 125, 1, newer).outbox).toHaveLength(1);
  });

  test("the time before a sleep of the Mac does not count", () => {
    const state = looks(looks(FOLLOWING, 0, 60, SERVICES_BEHIND), 600, 65, SERVICES_BEHIND);
    expect(state.outbox).toEqual([]);
    expect(looks(state, 665, 1, SERVICES_BEHIND).outbox).toHaveLength(1);
  });

  test("a repository that cannot be fetched is one message after both steps' limits", () => {
    expect(looks(FOLLOWING, 0, 95, KEY_EXPIRED).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 96, KEY_EXPIRED);
    expect(titles(state)).toEqual([NOT_FOLLOWING]);
    expect(text(state)).toContain("cannot fetch Minsky-Infra");
    expect(text(state)).toContain("unable to authenticate");
    expect(looks(FOLLOWING, 0, 900, KEY_EXPIRED).outbox).toHaveLength(1);
  });
});

describe("a new version is refused", () => {
  test("a failed trial is one message with the service and the commit", () => {
    expect(looks(FOLLOWING, 0, 4, TRIAL_FAILED).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 5, TRIAL_FAILED);
    expect(titles(state)).toEqual([REFUSED]);
    expect(text(state)).toContain(
      "The new version of reviewer (commit 57cccd649) failed its trial reviewer-trial: BackoffLimitExceeded"
    );
    expect(text(state)).toContain("Minsky-Infra was tried at commit bbbbbbbbb");
    expect(text(state)).not.toContain("ops");
    expect(looks(FOLLOWING, 0, 600, TRIAL_FAILED).outbox).toHaveLength(1);
  });

  test("a version that does not come up behind a passed trial names the service too", () => {
    const down = cluster({
      source: source({ artifact: { revision: B } }),
      trial: step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
      services: step("services", {
        ...ready("False", UNHEALTHY, "timeout waiting for: [Deployment/reviewer]"),
        lastAttemptedRevision: B,
      }),
      workloads: [
        deployment("reviewer", [], {}, { availableReplicas: 0 }),
        deployment("ops"),
        trialOf("reviewer"),
        trialOf("ops"),
      ],
    });
    const state = looks(FOLLOWING, 0, 5, down);
    expect(titles(state)).toEqual([REFUSED]);
    expect(text(state)).toContain(
      "The new version of reviewer (commit 57cccd649) does not come up"
    );
    expect(text(state)).toContain("Nothing goes back by itself");
  });

  test("Flux's tries in between do not make it a second message", () => {
    const trying = cluster({
      source: source({ artifact: { revision: B } }),
      trial: step("trial", { ...ready("Unknown", "Progressing"), lastAttemptedRevision: B }),
    });
    const state = looks(FOLLOWING, 0, 300, (minute) => (minute % 30 ? TRIAL_FAILED : trying));
    expect(titles(state)).toEqual([REFUSED]);
  });

  test("the next refused commit is a new problem", () => {
    const again = structuredClone(TRIAL_FAILED) as { flux: { items: Loose[] } };
    again.flux.items[0] = source({ artifact: { revision: C } });
    again.flux.items[1] = step("trial", {
      ...ready("False", UNHEALTHY),
      lastAttemptedRevision: C,
    });
    const state = looks(looks(FOLLOWING, 0, 20, TRIAL_FAILED), 20, 20, again);
    expect(titles(state)).toEqual([REFUSED, REFUSED]);
    expect(state.outbox[1]?.message).toContain("tried at commit ccccccccc");
  });

  test("a refusal without a service at fault says what Flux says", () => {
    const broken = cluster({
      source: source({ artifact: { revision: B } }),
      trial: step("trial", {
        ...ready("False", "BuildFailed", "kustomization.yaml: no such file"),
        lastAttemptedRevision: B,
      }),
    });
    expect(text(looks(FOLLOWING, 0, 5, broken))).toContain(
      "Flux could not carry out the step trial. Minsky-Infra was tried at commit bbbbbbbbb. " +
        "The cluster runs aaaaaaaaa. Flux says: BuildFailed: kustomization.yaml: no such file."
    );
  });
});

describe("a commit is refused because of its signature", () => {
  test("one message after five looks, with the commit, the reason and what runs", () => {
    expect(looks(FOLLOWING, 0, 4, unsigned(B)).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 5, unsigned(B));
    expect(titles(state)).toEqual([UNSIGNED]);
    expect(text(state)).toContain(
      "Flux refused commit bbbbbbbbb of Minsky-Infra because of its signature, so it is not taken over. " +
        "The cluster runs aaaaaaaaa. Only a commit signed on the Mac is taken"
    );
    expect(text(state)).toContain(`Flux says: ${BAD_SIGNATURE}: signature verification of commit`);
    expect(text(state)).not.toContain("cannot fetch");
    expect(text(state)).not.toContain("may have expired");
    expect(looks(FOLLOWING, 0, 900, unsigned(B)).outbox).toHaveLength(1);
  });

  test("a commit signed with a trusted key raises nothing", () => {
    const verified = cluster({
      source: source({
        conditions: [
          { type: "Ready", status: "True", reason: "Succeeded" },
          { type: "SourceVerified", status: "True", reason: "Succeeded" },
        ],
      }),
    });
    expect(looks(FOLLOWING, 0, 600, verified).outbox).toEqual([]);
  });

  test("the next refused commit is a new problem", () => {
    const state = looks(looks(FOLLOWING, 0, 20, unsigned(B)), 20, 20, unsigned(C));
    expect(titles(state)).toEqual([UNSIGNED, UNSIGNED]);
    expect(state.outbox[1]?.message).toContain("Flux refused commit ccccccccc");
  });

  test("a signed commit on top is taken over, and fine again is said once", () => {
    const taken = cluster({
      source: source({ artifact: { revision: C } }),
      trial: step("trial", { lastAppliedRevision: C, lastAttemptedRevision: C }),
      services: step("services", { lastAppliedRevision: C, lastAttemptedRevision: C }),
    });
    const state = looks(looks(FOLLOWING, 0, 10, unsigned(B)), 10, 60, taken);
    expect(titles(state)).toEqual([UNSIGNED, AGAIN]);
  });

  test("it stays one problem while Flux checks again and only Ready carries the reason", () => {
    const state = looks(FOLLOWING, 0, 300, (minute) => unsigned(B, minute % 5 === 0));
    expect(titles(state)).toEqual([UNSIGNED]);
    expect(looks(FOLLOWING, 0, 5, unsigned(B, true)).outbox).toHaveLength(1);
  });

  test("a refusal that names no commit is still said", () => {
    const nameless = cluster({
      source: source({
        conditions: [{ type: "SourceVerified", status: "False", reason: BAD_SIGNATURE }],
      }),
    });
    expect(text(looks(FOLLOWING, 0, 5, nameless))).toContain(
      "Flux refused the newest commit of Minsky-Infra because of its signature"
    );
  });

  test("a list of trusted keys that cannot be read is one message that names it", () => {
    expect(looks(FOLLOWING, 0, 4, KEY_LIST_MISSING).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 5, KEY_LIST_MISSING);
    expect(titles(state)).toEqual([NOT_FOLLOWING]);
    expect(text(state)).toContain("cannot check who signed the commits of Minsky-Infra");
    expect(text(state)).toContain('secrets "trusted-keys" not found');
    expect(text(state)).not.toContain("cannot fetch");
    expect(looks(FOLLOWING, 0, 900, KEY_LIST_MISSING).outbox).toHaveLength(1);
  });

  test("it names the commit that runs, not the one fetched last, when that never came up", () => {
    // B was signed and fetched, and failed behind its trial. Then C arrived without a signature.
    const stuck = cluster({
      source: source({
        artifact: { revision: B },
        conditions: [{ type: "SourceVerified", ...refusalOf(C) }],
      }),
      trial: step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
      services: step("services", {
        ...ready("False", UNHEALTHY, "timeout waiting for: [Deployment/reviewer]"),
        lastAttemptedRevision: B,
      }),
    });
    const said = looks(FOLLOWING, 0, 5, stuck).outbox.find((one) => one.title === UNSIGNED);
    expect(said?.message).toContain("Flux refused commit ccccccccc");
    expect(said?.message).toContain("The cluster runs aaaaaaaaa.");
  });

  test("a key list that cannot be read is told from an expired key when only Ready says so", () => {
    const inReadyOnly = cluster({
      source: source(ready("False", KEY_LIST_UNREAD, "public keys secret error: not found")),
    });
    const state = looks(FOLLOWING, 0, 5, inReadyOnly);
    expect(titles(state)).toEqual([NOT_FOLLOWING]);
    expect(text(state)).toContain("cannot check who signed the commits of Minsky-Infra");
    expect(text(state)).not.toContain("may have expired");
  });

  test("a pause says nothing about it", () => {
    const paused = structuredClone(unsigned(B)) as { flux: { items: { spec: Loose }[] } };
    const first = paused.flux.items[0];
    if (first) first.spec.suspend = true;
    expect(looks(FOLLOWING, 0, 600, paused).outbox).toEqual([]);
  });
});

describe("a change by hand", () => {
  test("a service switched off is one message after Flux's hour and the step's limit", () => {
    expect(looks(FOLLOWING, 0, 125, SWITCHED_OFF).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 126, SWITCHED_OFF);
    expect(titles(state)).toEqual([BY_HAND]);
    expect(text(state)).toContain("The Deployment reviewer was changed by hand");
    expect(text(state)).toContain("spec.replicas is 0, a count that Minsky-Infra does not name");
    // A count that the repository names is Flux's own, whatever it is.
    const named = structuredClone(FLUX_OWNER) as { fieldsV1: { "f:spec": Loose } };
    named.fieldsV1["f:spec"]["f:replicas"] = {};
    const three = deployment("reviewer", [], { replicas: 3 }, { availableReplicas: 3 });
    three.metadata.managedFields = [named, STATUS_OWNER];
    const reading = cluster({
      workloads: [three, deployment("ops"), trialOf("reviewer"), trialOf("ops")],
    });
    expect(judge(reading, FOLLOWING.given).findings).toEqual([]);
    expect(looks(FOLLOWING, 0, 900, SWITCHED_OFF).outbox).toHaveLength(1);
  });

  test("a change that Flux puts back within its hour raises nothing", () => {
    const image = {
      manager: "kubectl-set",
      operation: "Update",
      time: "2026-12-23T19:00:00Z",
      fieldsV1: {
        "f:spec": {
          "f:template": {
            "f:spec": { "f:containers": { 'k:{"name":"reviewer"}': { "f:image": {} } } },
          },
        },
      },
    };
    expect(ownedPaths(image.fieldsV1)).toEqual(["spec.template.spec.containers[reviewer].image"]);
    expect(judge(withReviewer([image]), FOLLOWING.given).findings).toHaveLength(1);
    expect(looks(looks(FOLLOWING, 0, 60, withReviewer([image])), 60, 200).outbox).toEqual([]);
  });

  test("a restart by hand, and a service switched off and on again, are no difference", () => {
    const restart = {
      manager: "kubectl-rollout",
      operation: "Update",
      time: "2026-12-23T19:00:00Z",
      fieldsV1: {
        "f:spec": {
          "f:template": {
            "f:metadata": { "f:annotations": { "f:kubectl.kubernetes.io/restartedAt": {} } },
          },
        },
      },
    };
    expect(judge(withReviewer([restart]), FOLLOWING.given).findings).toEqual([]);
    expect(judge(withReviewer([SCALE_OWNER]), FOLLOWING.given).findings).toEqual([]);
  });

  test("what installed a Deployment before the job first saw it is taken as given", () => {
    const installer = {
      manager: "minsky-install",
      operation: "Update",
      time: "2026-12-22T19:00:00Z",
      fieldsV1: { "f:spec": { "f:revisionHistoryLimit": {} } },
    };
    const adopted = withReviewer([installer]);
    expect(looks(FRESH, 0, 500, adopted).outbox).toEqual([]);
    // The same owner on a Deployment that the job already knew is a change by hand.
    const state = looks(FOLLOWING, 0, 500, adopted);
    expect(titles(state)).toEqual([BY_HAND]);
    expect(text(state)).toContain("spec.revisionHistoryLimit by minsky-install");
  });
});

describe("a pause on purpose", () => {
  const paused = (reading: Reading, name: "infra" | "trial" | "services"): Reading => {
    const copy = structuredClone(reading) as {
      flux: { items: { metadata: Loose; spec: Loose }[] };
    };
    for (const item of copy.flux.items) if (item.metadata.name === name) item.spec.suspend = true;
    return copy;
  };

  test("says nothing, whatever is wrong and however long", () => {
    for (const wrong of [SERVICES_BEHIND, TRIAL_FAILED, KEY_EXPIRED, SWITCHED_OFF])
      for (const name of ["infra", "trial", "services"] as const) {
        expect(judge(paused(wrong, name))).toMatchObject({ paused: true, findings: [] });
        expect(looks(FOLLOWING, 0, 1000, paused(wrong, name)).outbox).toEqual([]);
      }
  });

  test("holds when only the followed objects could not be read", () => {
    const half = { flux: paused(cluster(), "services").flux, failure: "timed out" };
    expect(judge(half)).toMatchObject({ paused: true, findings: [] });
    expect(looks(FOLLOWING, 0, 300, half).outbox).toEqual([]);
  });

  test("every limit starts again when it ends", () => {
    let state = looks(FOLLOWING, 0, 60, SERVICES_BEHIND);
    state = looks(state, 60, 10, paused(SERVICES_BEHIND, "services"));
    state = looks(state, 70, 65, SERVICES_BEHIND);
    expect(state.outbox).toEqual([]);
    expect(looks(state, 135, 1, SERVICES_BEHIND).outbox).toHaveLength(1);
  });

  test("a problem reported before it is not reported again after it", () => {
    let state = looks(FOLLOWING, 0, 10, TRIAL_FAILED);
    state = looks(state, 10, 100, paused(TRIAL_FAILED, "trial"));
    expect(titles(looks(state, 110, 100, TRIAL_FAILED))).toEqual([REFUSED]);
  });
});

describe("no repetition, and one word when it is over", () => {
  test("fine again is said once, after it has held", () => {
    const refused = looks(FOLLOWING, 0, 10, TRIAL_FAILED);
    expect(titles(looks(refused, 10, 4))).toEqual([REFUSED]);
    const over = looks(refused, 10, 60);
    expect(titles(over)).toEqual([REFUSED, AGAIN]);
    expect(over.told).toEqual([]);
  });

  test("the same problem after that is a new one", () => {
    const over = looks(looks(FOLLOWING, 0, 10, TRIAL_FAILED), 10, 10);
    expect(titles(looks(over, 20, 10, TRIAL_FAILED))).toEqual([REFUSED, AGAIN, REFUSED]);
  });

  test("a sleep of the Mac does not repeat a reported problem", () => {
    const state = looks(looks(FOLLOWING, 0, 10, TRIAL_FAILED), 600, 100, TRIAL_FAILED);
    expect(titles(state)).toEqual([REFUSED]);
  });

  test("a way back that is still under way is not fine again", () => {
    // B came up behind its trial and failed. The repository goes back to A, which was running,
    // so the applied commit equals the fetched one while the service is still coming up.
    const reviewerDown = [
      deployment("reviewer", [], {}, { availableReplicas: 0 }),
      deployment("ops"),
      trialOf("reviewer"),
      trialOf("ops"),
    ];
    const down = cluster({
      source: source({ artifact: { revision: B } }),
      trial: step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
      services: step("services", {
        ...ready("False", UNHEALTHY, "the Deployment reviewer did not become ready"),
        lastAttemptedRevision: B,
      }),
      workloads: reviewerDown,
    });
    const goingBack = cluster({
      services: step("services", ready("Unknown", "Progressing", CHECKING)),
      workloads: reviewerDown,
    });
    const state = looks(looks(FOLLOWING, 0, 10, down), 10, 30, goingBack);
    expect(titles(state)).toEqual([REFUSED]);
    expect(titles(looks(state, 40, 4))).toEqual([REFUSED]);
    expect(titles(looks(state, 40, 5))).toEqual([REFUSED, AGAIN]);
  });

  test("the messages wait in the backup alarm's outbox and leave once", async () => {
    const got: Message[] = [];
    const send = async (message: Message) => got.push(message) > 0;
    let state = looks(FOLLOWING, 0, 5, TRIAL_FAILED);
    state = await deliver(state, at(5), send, async () => true);
    state = await deliver(looks(state, 5, 5, TRIAL_FAILED), at(10), send, async () => true);
    expect(got.map((message) => message.title)).toEqual([REFUSED]);
    expect(state.outbox).toEqual([]);
  });
});

describe("a check that cannot be made", () => {
  const unreadable: [string, Reading][] = [
    ["kubectl fails", { failure: "Unable to connect to the server: connection refused" }],
    ["kubectl runs into its time limit", { failure: "kubectl ended with 137" }],
    ["an answer that is no list", { flux: "<html>", workloads: "<html>" }],
    ["a list that is none", { flux: { items: "many" }, workloads: { items: [] } }],
    ["only one of the two answers", { flux: cluster().flux, failure: "forbidden" }],
    ["the repository's object is gone", cluster({ source: { kind: "Secret" } })],
    ["a step is gone", cluster({ services: { kind: "Kustomization", metadata: { name: "x" } } })],
    [
      "a limit that cannot be read",
      cluster({ services: step("services", {}, { timeout: "soon" }) }),
    ],
    ["no part of Flux is there", cluster({ parts: [] })],
  ];

  test.each(unreadable)("%s is a problem, never all fine", (_, reading) => {
    const { findings, paused } = judge(reading, FOLLOWING.given);
    expect(paused).toBe(false);
    expect(findings.map((finding) => finding.key)).toEqual(["check"]);
    expect(looks(FOLLOWING, 0, 4, reading).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 500, reading);
    expect(titles(state)).toEqual([NOT_FOLLOWING]);
    expect(text(state)).toContain("Nobody can tell whether the cluster follows Minsky-Infra");
  });

  test("it does not end a reported problem either", () => {
    const state = looks(looks(FOLLOWING, 0, 10, TRIAL_FAILED), 10, 100, { failure: "refused" });
    expect(titles(state)).toEqual([REFUSED, NOT_FOLLOWING]);
  });

  test("a status that Flux never wrote is not all fine", () => {
    const silent = cluster({ source: source({ conditions: [] }) });
    expect(judge(silent).findings.map((finding) => finding.key)).toEqual(["source"]);
    const never = cluster({
      trial: step("trial", { conditions: [], lastAppliedRevision: undefined }),
    });
    expect(judge(never).findings.map((finding) => finding.key)).toEqual(["behind:trial"]);
  });

  test("a part of Flux that is not running is one message", () => {
    const down = cluster({ parts: [part(SOURCE_CONTROLLER, 0), part(KUSTOMIZE)] });
    const state = looks(FOLLOWING, 0, 300, down);
    expect(titles(state)).toEqual([NOT_FOLLOWING]);
    expect(text(state)).toContain("Flux's part source-controller is not running");
  });

  test("a gap shorter than five looks, such as a restart of Docker, raises nothing", () => {
    const state = looks(looks(FOLLOWING, 0, 4, { failure: "connection refused" }), 4, 30);
    expect(state.outbox).toEqual([]);
  });

  test("a step that is not ready at the commit that runs is not all fine", () => {
    const working = cluster({
      services: step("services", ready("Unknown", "Progressing", CHECKING)),
    });
    const waiting = cluster({
      trial: step("trial", ready("False", "ArtifactFailed", "Source artifact not found")),
    });
    const silent = cluster({ trial: step("trial", { conditions: [] }) });
    expect(judge(working).findings.map((finding) => finding.key)).toEqual(["behind:services"]);
    expect(judge(waiting).findings.map((finding) => finding.key)).toEqual(["behind:trial"]);
    expect(judge(silent).findings.map((finding) => finding.key)).toEqual(["behind:trial"]);
    // Flux's own run every hour is over long before the step's limit.
    expect(looks(FOLLOWING, 0, 65, working).outbox).toEqual([]);
    const stuck = looks(FOLLOWING, 0, 66, working);
    expect(titles(stuck)).toEqual([NOT_FOLLOWING]);
    expect(text(stuck)).toContain("The step services is not ready at commit aaaaaaaaa");
  });

  test("owners that were not read are a problem, and are not taken as given", () => {
    const unread = deployment("reviewer");
    const bare = { ...unread, metadata: { ...unread.metadata, managedFields: undefined } };
    const reading = cluster({
      workloads: [bare, deployment("ops"), trialOf("reviewer"), trialOf("ops")],
    });
    const look = judge(reading, {});
    expect(look.findings.map((finding) => finding.key)).toEqual(["check"]);
    expect(look.findings[0]?.text).toContain(
      "Who holds the fields of the Deployment reviewer cannot be read"
    );
    expect(Object.keys(look.given)).toEqual(["local-minsky/ops"]);
    expect(titles(looks(FOLLOWING, 0, 300, reading))).toEqual([NOT_FOLLOWING]);
  });

  test("a step whose objects cannot be found is a problem", () => {
    const reading = cluster({ workloads: [trialOf("reviewer"), trialOf("ops")] });
    const [finding, ...more] = judge(reading).findings;
    expect(finding?.key).toBe("check");
    expect(finding?.text).toContain("Nothing that the step services applied can be found");
    expect(more).toEqual([]);
  });

  test("the cluster is asked who holds which field, and is only read", () => {
    const { flux, workloads } = questions(HOME_FOLDER, "local-minsky");
    for (const command of [flux, workloads]) {
      expect(command.slice(0, 5)).toEqual([
        "kubectl",
        "--kubeconfig=/private/cluster/kubeconfig",
        "--context=local-minsky",
        "--request-timeout=15s",
        "get",
      ]);
      expect(command.at(-1)).toBe("--output=json");
    }
    expect(flux).toContain("--namespace=flux-system");
    expect(workloads).toContain("--show-managed-fields");
    expect(workloads).toContain("--selector=kustomize.toolkit.fluxcd.io/name");
  });

  test("a cluster that never followed anything is left alone", () => {
    expect(looks(FRESH, 0, 500, { failure: "no resource type gitrepositories" })).toBe(FRESH);
  });
});

describe("the Mac job", () => {
  const job = (profile: string) => gitopsAlarmJob({ home: HOME_FOLDER, profile });

  test("looks every minute at its own cluster, with absolute paths only", () => {
    const { everySeconds, program, label } = job("local-minsky");
    expect(label).toBe("dev.minsky.gitops-alarm");
    expect(everySeconds).toBe(60);
    expect(program.filter((part) => part.startsWith("/"))).toHaveLength(3);
    expect(program.slice(-3)).toEqual(["look", HOME_FOLDER, "local-minsky"]);
  });

  test("a rehearsal never reaches the phone", () => {
    expect(job("gitops-alarm").program.slice(-3)).toEqual([
      "gitops-alarm",
      "--stand-in",
      "/private/cluster/logs/phone-stand-in.jsonl",
    ]);
  });

  test("is installed and removed with the cluster's other jobs", () => {
    expect(JOBS).toContain(gitopsAlarmJob);
  });
});

describe("a database migration step (mt#6812 regression)", () => {
  const MIGRATION_LABEL = "minsky.dev/migration";
  const FLUX_MIGRATION_LABEL = "minsky.dev/flux-migration";
  const ATTEMPT_ANNOTATION = "minsky.dev/migration-attempt";
  const APPROVAL_TITLE = "Minsky: a database migration waits for your approval";
  const APPROVAL_CODE = "minsky.migration.approval-required.v1";
  const RECONCILED = "ReconciliationSucceeded";
  const DEP_NOT_READY = "DependencyNotReady";
  const MIGRATION_NOT_READY = "migration is not ready";
  const POD_FAILURE_POLICY = "PodFailurePolicy";

  const migrationStep = (status: Loose = {}, spec: Loose = {}, metadata: Loose = {}) => ({
    kind: "Kustomization",
    metadata: { name: "migration", generation: 1, ...metadata },
    spec: {
      interval: "1h",
      timeout: "24m",
      dependsOn: [{ name: "trial" }],
      ...spec,
    },
    status: {
      conditions: [
        {
          type: "Ready",
          status: "True",
          reason: RECONCILED,
          message: "",
          observedGeneration: 1,
        },
      ],
      observedGeneration: 1,
      lastAppliedRevision: A,
      lastAttemptedRevision: A,
      inventory: {
        entries: [
          { id: "local-minsky_reviewer-migrate-flux_batch_Job", v: "v1" },
          { id: "local-minsky_ops-migrate-flux_batch_Job", v: "v1" },
        ],
      },
      ...status,
    },
  });

  const migrationJobObj = (
    service: "reviewer" | "ops",
    opts: {
      name?: string;
      uid?: string;
      attempt?: string;
      failed?: { reason: string; message: string };
    } = {}
  ) => ({
    kind: "Job",
    metadata: {
      name: opts.name ?? `${service}-migrate-flux`,
      namespace: "local-minsky",
      uid: opts.uid ?? `${service}-job-uid-1`,
      labels: {
        [LABEL]: "migration",
        "kustomize.toolkit.fluxcd.io/namespace": "flux-system",
        [MIGRATION_LABEL]: service,
        [FLUX_MIGRATION_LABEL]: service,
      },
    },
    spec: {
      template: {
        metadata: {
          labels: {
            [MIGRATION_LABEL]: service,
            [FLUX_MIGRATION_LABEL]: service,
          },
          annotations: {
            [ATTEMPT_ANNOTATION]: opts.attempt ?? "1",
          },
        },
        spec: { containers: [{ name: "migrate", image: IMAGE }] },
      },
    },
    status: {
      conditions: [
        opts.failed
          ? { type: "Failed", status: "True", ...opts.failed }
          : { type: "Complete", status: "True" },
      ],
    },
  });

  const migrationPodObj = (
    service: "reviewer" | "ops",
    opts: {
      jobName?: string;
      jobUid?: string;
      attempt?: string;
      message?: string;
    } = {}
  ) => ({
    kind: "Pod",
    metadata: {
      name: `${service}-migrate-flux-pod-1`,
      namespace: "local-minsky",
      labels: {
        [MIGRATION_LABEL]: service,
        [FLUX_MIGRATION_LABEL]: service,
      },
      annotations: {
        [ATTEMPT_ANNOTATION]: opts.attempt ?? "1",
      },
      ownerReferences: [
        {
          apiVersion: "batch/v1",
          kind: "Job",
          name: opts.jobName ?? `${service}-migrate-flux`,
          uid: opts.jobUid ?? `${service}-job-uid-1`,
          controller: true,
        },
      ],
    },
    spec: { containers: [{ name: "migrate", image: IMAGE }] },
    status: {
      phase: "Failed",
      containerStatuses: [
        {
          name: "migrate",
          state: {
            terminated: {
              exitCode: 1,
              message: opts.message ?? "",
            },
          },
        },
      ],
    },
  });

  const migrationReading = (
    status: Loose,
    jobs: Loose[] = [],
    sourceStatus: Loose = {},
    deployments: Loose[] = [deployment("reviewer"), deployment("ops")]
  ): Reading => ({
    flux: {
      items: [
        source({ artifact: { revision: B }, ...sourceStatus }),
        step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
        migrationStep({ lastAttemptedRevision: B, ...status }),
        step("services", ready("False", DEP_NOT_READY, MIGRATION_NOT_READY), {
          dependsOn: [{ name: "migration" }],
        }),
        part(SOURCE_CONTROLLER),
        part(KUSTOMIZE),
      ],
    },
    workloads: { items: [...deployments, trialOf("reviewer"), trialOf("ops"), ...jobs] },
  });

  const failure = {
    conditions: [{ type: "Ready", status: "False", reason: UNHEALTHY, observedGeneration: 1 }],
  };

  test("a migration failure and missing Jobs produce a single alarm even with services waiting", () => {
    for (const reading of [migrationReading(failure), migrationReading(failure, [], {}, [])]) {
      const state = looks(FOLLOWING, 0, 8, reading);
      expect(titles(state)).toEqual([REFUSED]);
      expect(text(state)).toContain("The database migration failed.");
      expect(text(state)).not.toContain("Nothing that the step");
    }
    const healthy = migrationReading({ lastAppliedRevision: B });
    expect(text(looks(FOLLOWING, 0, 5, healthy))).toContain(
      "Nothing that the step migration applied can be found."
    );
  });

  test("garbled revisions cannot suppress or contaminate failed or slow migration findings", () => {
    const jobs = [migrationJobObj("reviewer"), migrationJobObj("ops")];
    for (const invalid of [42, { toString: "private" }, "private", ["private"]]) {
      for (const status of [
        { ...failure, lastAttemptedRevision: invalid },
        { ...failure, lastAppliedRevision: invalid },
        { ...ready("Unknown", "Progressing"), lastAppliedRevision: invalid },
      ]) {
        const result = judge(migrationReading(status, jobs), FOLLOWING.given);
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]?.text).toContain("unknown");
        expect(JSON.stringify(result.findings)).not.toContain("private");
      }
    }
  });

  test("a three-step source failure uses the sum of all three timeouts", () => {
    const reading = migrationReading(
      { lastAppliedRevision: B },
      [migrationJobObj("ops")],
      ready("False", "GitOperationFailed")
    );
    const sourceFailure = judge(reading, FOLLOWING.given).findings.find((f) => f.key === "source");
    expect(sourceFailure?.afterMs).toBe((30 + 24 + 65) * MINUTE);
  });

  test("recognizes declared migration step, suppresses raw details, and reports validated approval tags", () => {
    const reading: Reading = {
      flux: {
        items: [
          source({ artifact: { revision: B } }),
          step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
          migrationStep({
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: UNHEALTHY,
                message: "RAW_FLUX_SECRET_DETAIL: Job/local-minsky/reviewer-migrate-flux failed",
                observedGeneration: 1,
              },
            ],
            lastAppliedRevision: A,
            lastAttemptedRevision: B,
          }),
          step("services", ready("False", DEP_NOT_READY, MIGRATION_NOT_READY), {
            dependsOn: [{ name: "migration" }],
          }),
          part(SOURCE_CONTROLLER),
          part(KUSTOMIZE),
        ],
      },
      workloads: {
        items: [
          deployment("reviewer"),
          deployment("ops"),
          trialOf("reviewer"),
          trialOf("ops"),
          migrationJobObj("reviewer", {
            name: "reviewer-migrate-stale123",
            uid: "stale-uid",
            failed: { reason: "BackoffLimitExceeded", message: "RAW_STALE_JOB_ERROR" },
          }),
          migrationJobObj("reviewer", {
            uid: "rev-uid-2",
            attempt: "2",
            failed: { reason: POD_FAILURE_POLICY, message: "RAW_CURRENT_JOB_ERROR" },
          }),
          migrationJobObj("ops"),
        ],
      },
      ...({
        migrationPods: {
          items: [
            migrationPodObj("reviewer", {
              jobUid: "rev-uid-2",
              attempt: "2",
              message: JSON.stringify({
                code: APPROVAL_CODE,
                tags: ["0042_add_index", "0043_legacy-hyphen-tag"],
              }),
            }),
          ],
        },
      } as Record<string, unknown>),
    };

    const state = looks(FOLLOWING, 0, 5, reading);
    expect(titles(state)).toEqual([APPROVAL_TITLE]);
    expect(text(state)).toContain("0042_add_index, 0043_legacy-hyphen-tag");
    expect(text(state)).not.toContain("RAW_FLUX_SECRET_DETAIL");
    expect(text(state)).not.toContain("RAW_STALE_JOB_ERROR");
    expect(text(state)).not.toContain("RAW_CURRENT_JOB_ERROR");
    expect(text(state)).not.toContain("failed its trial");
  });

  test("fails closed when services declares a migration dependency whose Kustomization is missing", () => {
    const missingMigration = cluster({
      services: step("services", {}, { dependsOn: [{ name: "migration" }] }),
    });
    const result = judge(missingMigration, FOLLOWING.given);
    expect(result.findings.map((f) => f.key)).toEqual(["check"]);
    expect(result.findings[0]?.text).toContain("migration");
  });

  test("questions includes a read-only local-minsky Flux migration Pod query", () => {
    const { migrationPods } = questions(HOME_FOLDER, "local-minsky");
    expect(migrationPods.slice(0, 5)).toEqual([
      "kubectl",
      "--kubeconfig=/private/cluster/kubeconfig",
      "--context=local-minsky",
      "--request-timeout=15s",
      "get",
    ]);
    expect(migrationPods).toContain("--namespace=local-minsky");
    expect(migrationPods).toContain(`--selector=${FLUX_MIGRATION_LABEL}`);
    expect(migrationPods).toContain("pods");
    expect(migrationPods.at(-1)).toBe("--output=json");
  });

  test("supports first reconciliation where Ready observedGeneration is current and outer lags", () => {
    const firstRun: Reading = {
      flux: {
        items: [
          source({ artifact: { revision: B } }),
          step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
          migrationStep(
            {
              observedGeneration: undefined,
              lastAppliedRevision: undefined,
              lastAttemptedRevision: B,
              conditions: [
                {
                  type: "Ready",
                  status: "False",
                  reason: UNHEALTHY,
                  message: "RAW_FIRST_RECONCILE_DETAIL",
                  observedGeneration: 1,
                },
              ],
            },
            {},
            { generation: 1 }
          ),
          step("services", ready("False", DEP_NOT_READY, MIGRATION_NOT_READY), {
            dependsOn: [{ name: "migration" }],
          }),
          part(SOURCE_CONTROLLER),
          part(KUSTOMIZE),
        ],
      },
      workloads: {
        items: [
          deployment("reviewer"),
          deployment("ops"),
          trialOf("reviewer"),
          trialOf("ops"),
          migrationJobObj("reviewer"),
          migrationJobObj("ops", {
            uid: "ops-first-uid",
            attempt: "0",
            failed: { reason: POD_FAILURE_POLICY, message: "RAW_OPS_ERROR" },
          }),
        ],
      },
      migrationPods: {
        items: [
          migrationPodObj("ops", {
            jobUid: "ops-first-uid",
            attempt: "0",
            message: JSON.stringify({
              code: APPROVAL_CODE,
              tags: ["0120_ops_schema_change"],
            }),
          }),
        ],
      },
    };

    expect(looks(FOLLOWING, 0, 4, firstRun).outbox).toEqual([]);
    const state = looks(FOLLOWING, 0, 5, firstRun);
    expect(titles(state)).toEqual([APPROVAL_TITLE]);
    expect(text(state)).toContain("ops (commit 57cccd649)");
    expect(text(state)).toContain("0120_ops_schema_change");
    expect(text(state)).not.toContain("RAW_FIRST_RECONCILE_DETAIL");
    expect(text(state)).not.toContain("RAW_OPS_ERROR");
  });

  test("suppresses raw migration details on slow, malformed, and hostile readings", () => {
    const slowMigration: Reading = {
      flux: {
        items: [
          source({ artifact: { revision: B } }),
          step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
          migrationStep({
            conditions: [
              {
                type: "Ready",
                status: "Unknown",
                reason: "Progressing",
                message: "RAW_SLOW_DB_URL_postgres://secret@host/db",
                observedGeneration: 1,
              },
            ],
            lastAppliedRevision: A,
            lastAttemptedRevision: B,
          }),
          step("services", ready("False", DEP_NOT_READY, MIGRATION_NOT_READY), {
            dependsOn: [{ name: "migration" }],
          }),
          part(SOURCE_CONTROLLER),
          part(KUSTOMIZE),
        ],
      },
      workloads: {
        items: [
          deployment("reviewer"),
          deployment("ops"),
          trialOf("reviewer"),
          trialOf("ops"),
          migrationJobObj("reviewer"),
          migrationJobObj("ops"),
        ],
      },
    };

    expect(looks(FOLLOWING, 0, 24, slowMigration).outbox).toEqual([]);
    const slowState = looks(FOLLOWING, 0, 25, slowMigration);
    expect(titles(slowState)).toEqual([NOT_FOLLOWING]);
    expect(text(slowState)).toContain("The step migration has not taken over commit bbbbbbbbb");
    expect(text(slowState)).not.toContain("RAW_SLOW_DB_URL");

    const hostileAndMalformed: Reading = {
      flux: {
        items: [
          source({ artifact: { revision: B } }),
          step("trial", { lastAppliedRevision: B, lastAttemptedRevision: B }),
          migrationStep({
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: UNHEALTHY,
                message: "HOSTILE_FLUX_PAYLOAD_SECRET",
                observedGeneration: 1,
              },
            ],
            lastAppliedRevision: A,
            lastAttemptedRevision: B,
          }),
          step("services", ready("False", DEP_NOT_READY, MIGRATION_NOT_READY), {
            dependsOn: [{ name: "migration" }],
          }),
          part(SOURCE_CONTROLLER),
          part(KUSTOMIZE),
        ],
      },
      workloads: {
        items: [
          deployment("reviewer"),
          deployment("ops"),
          trialOf("reviewer"),
          trialOf("ops"),
          migrationJobObj("ops"),
          migrationJobObj("reviewer", {
            uid: "rev-hostile-uid",
            attempt: "1",
            failed: { reason: POD_FAILURE_POLICY, message: "HOSTILE_JOB_PAYLOAD_SECRET" },
          }),
        ],
      },
      migrationPods: "<html>malformed pod response HOSTILE_POD_HTML</html>",
    };

    const hostileState = looks(FOLLOWING, 0, 5, hostileAndMalformed);
    expect(titles(hostileState)).toEqual([REFUSED]);
    expect(text(hostileState)).toContain(
      "The database migration for reviewer (commit 57cccd649) failed."
    );
    expect(text(hostileState)).not.toContain("HOSTILE_FLUX_PAYLOAD_SECRET");
    expect(text(hostileState)).not.toContain("HOSTILE_JOB_PAYLOAD_SECRET");
    expect(text(hostileState)).not.toContain("HOSTILE_POD_HTML");
  });

  test("distinguishes changed causes on the same revision, suppresses duplicates, honors pauses, and sends one recovery", () => {
    const threeStepReading = (
      mode: "healthy" | "generic" | "approval-a" | "approval-b" | "paused"
    ): Reading => {
      const healthy = mode === "healthy";
      const rev = healthy ? B : B;
      const migStatus = healthy
        ? {
            conditions: [
              {
                type: "Ready",
                status: "True",
                reason: RECONCILED,
                message: "",
                observedGeneration: 1,
              },
            ],
            observedGeneration: 1,
            lastAppliedRevision: rev,
            lastAttemptedRevision: rev,
          }
        : {
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: UNHEALTHY,
                message: "RAW_NEVER_SHOWN",
                observedGeneration: 1,
              },
            ],
            observedGeneration: 1,
            lastAppliedRevision: A,
            lastAttemptedRevision: rev,
          };

      const attempt = mode === "approval-b" ? "2" : "1";
      const podMessage =
        mode === "approval-a"
          ? JSON.stringify({
              code: APPROVAL_CODE,
              tags: ["0042_first_change"],
            })
          : mode === "approval-b"
            ? JSON.stringify({
                code: APPROVAL_CODE,
                tags: ["0043_second-change"],
              })
            : "FATAL: connection refused";

      return {
        flux: {
          items: [
            source({ artifact: { revision: rev } }),
            step("trial", { lastAppliedRevision: rev, lastAttemptedRevision: rev }),
            migrationStep(migStatus, mode === "paused" ? { suspend: true } : {}),
            step(
              "services",
              healthy
                ? { lastAppliedRevision: rev, lastAttemptedRevision: rev }
                : ready("False", DEP_NOT_READY, MIGRATION_NOT_READY),
              { dependsOn: [{ name: "migration" }] }
            ),
            part(SOURCE_CONTROLLER),
            part(KUSTOMIZE),
          ],
        },
        workloads: {
          items: [
            deployment("reviewer"),
            deployment("ops"),
            trialOf("reviewer"),
            trialOf("ops"),
            migrationJobObj("reviewer", {
              uid: `rev-uid-${attempt}`,
              attempt,
              ...(healthy ? {} : { failed: { reason: POD_FAILURE_POLICY, message: "RAW_JOB" } }),
            }),
            migrationJobObj("ops"),
          ],
        },
        migrationPods: {
          items: healthy
            ? []
            : [
                migrationPodObj("reviewer", {
                  jobUid: `rev-uid-${attempt}`,
                  attempt,
                  message: podMessage,
                }),
              ],
        },
      };
    };

    // Pause suppresses alerts completely
    expect(looks(FOLLOWING, 0, 30, threeStepReading("paused")).outbox).toEqual([]);

    // Generic failure -> 1 alert, no duplicates over 10 looks
    let state = looks(FOLLOWING, 0, 10, threeStepReading("generic"));
    expect(titles(state)).toEqual([REFUSED]);

    // Cause changes to approval-a on the SAME revision B -> 1 new alert, no duplicates
    state = looks(state, 10, 10, threeStepReading("approval-a"));
    expect(titles(state)).toEqual([REFUSED, APPROVAL_TITLE]);
    expect(state.outbox[1]?.message).toContain("0042_first_change");

    // Cause changes to approval-b on the SAME revision B -> 1 new alert, no duplicates
    state = looks(state, 20, 10, threeStepReading("approval-b"));
    expect(titles(state)).toEqual([REFUSED, APPROVAL_TITLE, APPROVAL_TITLE]);
    expect(state.outbox[2]?.message).toContain("0043_second-change");

    // Recovery after 5 clean looks -> EXACTLY ONE recovery message
    state = looks(state, 30, 4, threeStepReading("healthy"));
    expect(titles(state)).toEqual([REFUSED, APPROVAL_TITLE, APPROVAL_TITLE]);
    state = looks(state, 34, 10, threeStepReading("healthy"));
    expect(titles(state)).toEqual([REFUSED, APPROVAL_TITLE, APPROVAL_TITLE, AGAIN]);
    expect(state.told).toEqual([]);
  });
});
