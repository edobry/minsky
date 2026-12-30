/**
 * Runs one trial through `kubectl`, in order: worker, confirmed removal of the worker, checked
 * submission, grader, teardown. kubectl, the clock, sleeping and the output files are injected.
 */
import { dirname, join, resolve, sep } from "node:path";
import { readPayload, sha256 } from "./payload";
import {
  DEADLINE_MARGIN_SEC,
  list,
  planTrial,
  POD_NAME,
  TRIAL_LABEL,
  type PlanInput,
  type Submission,
} from "./plan";
import {
  classify,
  parseRecord,
  recordedReason,
  type UnscoredReason,
  type Verdict,
  type WrapperRecord,
} from "./result";
import type { Role } from "./scripts";
import { checkSubmission } from "./submission";
import { suiteProfile } from "./suite-profile";

export interface KubectlResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Kubectl = (
  args: string[],
  options: { input?: string; timeoutMs: number }
) => Promise<KubectlResult>;

export interface TrialDeps {
  kubectl: Kubectl;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  home: string;
  /** Follows links, so a link to a forbidden kubeconfig is refused. */
  realpath: (path: string) => string;
  exists: (path: string) => boolean;
  /** Creates the folders above the file as needed. */
  write: (path: string, content: string | Uint8Array) => void;
  /** A value no other run has, written on the namespace so that cleanup can tell it is ours. */
  newToken: () => string;
  /** The place's own check that the worker is gone, beside the Kubernetes one. */
  confirmRemoved?: (uid: string) => Promise<boolean>;
}

export interface TrialInput extends Omit<PlanInput, "submission" | "place"> {
  place: { imagesImported: boolean; backend: string; emulation: string };
  outDir: string;
  kubeconfig: string;
  context: string;
  version: string;
}

export const STOP_MARKER = "STOP";
const EXECUTOR = "benchmark-planner";
const OWNER_ANNOTATION = `${EXECUTOR}/owner`;
/** Past the pod's own deadline, so that the kubelet ends the pod before the launcher gives up. */
const WATCH_SLACK_SEC = 60;
const POLL_MS = 2000;
const CALL_MS = 60_000;
/** How long a pod may stay Pending, which covers pulling its image. */
const START_LIMIT_MS = 10 * 60_000;
const REMOVAL_LIMIT_SEC = 60;
const TEARDOWN_LIMIT_SEC = 120;
const NEVER_STARTS = ["ErrImageNeverPull", "InvalidImageName"];

export class Refused extends Error {}

interface PodStatus {
  uid?: string;
  phase?: string;
  reason?: string;
  waiting?: string;
  terminatedReason?: string;
  message?: string;
}

function podStatus(json: string): PodStatus & { raw: unknown } {
  const pod = JSON.parse(json);
  const state = pod?.status?.containerStatuses?.[0]?.state;
  return {
    uid: pod?.metadata?.uid,
    phase: pod?.status?.phase,
    reason: pod?.status?.reason,
    waiting: state?.waiting?.reason,
    terminatedReason: state?.terminated?.reason,
    message: state?.terminated?.message,
    raw: pod?.status,
  };
}

function refuseUnsafeTarget(input: TrialInput, deps: TrialDeps) {
  if (deps.exists(join(dirname(resolve(input.outDir)), STOP_MARKER))) {
    throw new Refused("a stop marker is present: an earlier trial was not confirmed gone");
  }
  if (!input.kubeconfig || !input.context) {
    throw new Refused("an explicit kubeconfig path and context are needed");
  }
  if (input.context === "local-minsky") throw new Refused("local-minsky is the live cluster");
  const real = (path: string) => deps.realpath(resolve(path));
  const config = real(input.kubeconfig.replace(/^~(?=\/)/, deps.home));
  const live = real(join(deps.home, ".local/share/minsky/cluster"));
  if (config === real(join(deps.home, ".kube/config")) || config.startsWith(`${live}${sep}`)) {
    throw new Refused(`${input.kubeconfig} is not a kubeconfig for trials`);
  }
}

export interface TrialResult extends Verdict {
  trialId: string;
  suite: string;
  control: string;
  image: string;
  namespace: string;
  executor: { name: string; version: string; backend: string; emulation: string };
  stepsMs: Record<string, number>;
  peakMemoryBytes: { worker?: number; grader?: number };
  trees: { base?: string; final?: string };
  hashes: { submissionSha256?: string; evidenceSha256?: string };
  solveExit?: number;
  testExit?: number;
  notes: string[];
}

export async function runTrial(input: TrialInput, deps: TrialDeps): Promise<TrialResult> {
  refuseUnsafeTarget(input, deps);
  const profile = suiteProfile(input.suite);
  // Planned before anything is contacted, so a task this cannot run is refused here.
  const plan = planTrial(input);
  const { namespace } = plan;

  const kubectl = (args: string[], timeoutMs = CALL_MS, stdin?: string) =>
    deps.kubectl(["--kubeconfig", input.kubeconfig, "--context", input.context, ...args], {
      input: stdin,
      timeoutMs,
    });

  const leftovers = await kubectl(["get", "namespaces", "-l", TRIAL_LABEL, "-o", "name"]);
  if (leftovers.code !== 0) throw new Refused(`cannot list namespaces: ${leftovers.stderr}`);
  if (leftovers.stdout.trim()) {
    throw new Refused(`a trial namespace is left over: ${leftovers.stdout.trim()}`);
  }

  const out = (name: string, content: string | Uint8Array) =>
    deps.write(join(input.outDir, name), content);
  const result: TrialResult = {
    outcome: "unscored",
    trialId: input.trialId,
    suite: input.suite,
    control: input.control,
    image: plan.image,
    namespace,
    executor: {
      name: EXECUTOR,
      version: input.version,
      backend: input.place.backend,
      emulation: input.place.emulation,
    },
    stepsMs: {},
    peakMemoryBytes: {},
    trees: {},
    hashes: {},
    notes: [],
  };
  const stop = (why: string) => {
    result.notes.push(why);
    deps.write(join(dirname(resolve(input.outDir)), STOP_MARKER), `${input.trialId}: ${why}\n`);
  };

  async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
    const began = deps.now();
    try {
      return await run();
    } finally {
      result.stepsMs[name] = deps.now() - began;
    }
  }

  type Manifests = ReturnType<typeof planTrial>["worker"];
  const token = deps.newToken();
  const body = (manifests: Manifests) => JSON.stringify(list(manifests), null, 2);

  async function send(role: Role, manifests: Manifests) {
    const created = await kubectl(["create", "-f", "-"], CALL_MS, body(manifests));
    if (created.code !== 0) result.notes.push(`create ${role}: ${created.stderr.trim()}`);
    return created.code === 0;
  }

  /**
   * The Namespace goes first and alone: `kubectl create` carries on past an item that fails, and
   * would otherwise put this trial's objects into a namespace of the same name that is not ours.
   */
  async function createWorker() {
    const manifests = plan.worker.map((item) =>
      item.kind === "Namespace"
        ? {
            ...item,
            metadata: { ...item.metadata, annotations: { [OWNER_ANNOTATION]: token } },
          }
        : item
    );
    out("worker-phase.json", body(manifests));
    const own = manifests.filter((item) => item.kind === "Namespace");
    const rest = manifests.filter((item) => item.kind !== "Namespace");
    return (await send("worker", own)) && send("worker", rest);
  }

  async function createGrader(manifests: Manifests) {
    out("grader-phase.json", body(manifests));
    return send("grader", manifests);
  }

  /** Whose the namespace of this trial's name is. */
  async function holder(): Promise<"nobody" | "ours" | "another" | "unknown"> {
    const got = await kubectl(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]);
    if (got.code !== 0) return "unknown";
    if (!got.stdout.trim()) return "nobody";
    const owner = JSON.parse(got.stdout)?.metadata?.annotations?.[OWNER_ANNOTATION];
    return owner === token ? "ours" : "another";
  }

  /** Waits for the pod to end, then saves its status, message and log. */
  async function finishPod(role: Role, limitSec: number) {
    const name = POD_NAME[role];
    const began = deps.now();
    let status: (PodStatus & { raw: unknown }) | undefined;
    let ended: UnscoredReason | undefined;
    let runningSince: number | undefined;
    const allowedMs = (limitSec + DEADLINE_MARGIN_SEC + WATCH_SLACK_SEC) * 1000;
    for (;;) {
      const got = await kubectl(["get", "pod", name, "-n", namespace, "-o", "json"]);
      if (got.code === 0) status = podStatus(got.stdout);
      const phase = status?.phase;
      if (phase === "Succeeded" || phase === "Failed") break;
      const waited = deps.now() - began;
      const pending = phase === undefined || phase === "Pending";
      if (NEVER_STARTS.includes(status?.waiting ?? "") || (pending && waited > START_LIMIT_MS)) {
        ended = "image did not start";
        break;
      }
      if (phase === "Running") runningSince ??= deps.now();
      // Counted from when the pod was first seen running; a slow start does not use it up.
      if (deps.now() - (runningSince ?? began + START_LIMIT_MS) > allowedMs) {
        ended = "time limit";
        break;
      }
      await deps.sleep(POLL_MS);
    }
    const logs = await kubectl(["logs", name, "-n", namespace]);
    out(`${role}-status.json`, JSON.stringify(status?.raw ?? null, null, 2));
    out(`${role}-record.json`, status?.message ?? "");
    out(`${role}.log`, logs.stdout);
    const record = parseRecord(status?.message, role);
    result.peakMemoryBytes[role] = record?.peakMemoryBytes;
    return { record, log: logs.stdout, uid: status?.uid, failure: ended ?? lost(status, record) };
  }

  /** Why a pod that ended has no record of its own. */
  function lost(status: PodStatus | undefined, record: WrapperRecord | undefined) {
    if (status?.terminatedReason === "OOMKilled") return "out of memory" as const;
    if (status?.reason === "DeadlineExceeded") return "time limit" as const;
    if (record) return undefined;
    const started = !["StartError", "ContainerCannotRun"].includes(status?.terminatedReason ?? "");
    return started ? ("record missing or unreadable" as const) : ("image did not start" as const);
  }

  async function workerGone(uid: string | undefined) {
    const limit = `--timeout=${REMOVAL_LIMIT_SEC}s`;
    await kubectl(
      ["delete", "pod", POD_NAME.worker, "-n", namespace, "--wait=true", limit],
      (REMOVAL_LIMIT_SEC + 30) * 1000
    );
    if (!uid) return false;
    const began = deps.now();
    for (;;) {
      const got = await kubectl(["get", "pods", "-n", namespace, "-o", "json"]);
      if (got.code === 0) {
        const items = JSON.parse(got.stdout).items as { metadata: { uid: string } }[];
        if (!items.some((pod) => pod.metadata.uid === uid)) {
          return deps.confirmRemoved ? deps.confirmRemoved(uid) : true;
        }
      }
      if (deps.now() - began > REMOVAL_LIMIT_SEC * 1000) return false;
      await deps.sleep(POLL_MS);
    }
  }

  async function phases(): Promise<Verdict> {
    const unscored = (reason: UnscoredReason): Verdict => ({ outcome: "unscored", reason });

    if (!(await step("createWorker", createWorker))) {
      return unscored("launch failed");
    }
    const worker = await step("worker", () => finishPod("worker", input.task.agentTimeoutSec));
    result.trees = { base: worker.record?.baseTree, final: worker.record?.finalTree };
    result.solveExit = worker.record?.solveExit;
    if (worker.record?.ignoredChanged) {
      result.notes.push(
        `${worker.record.ignoredChanged} changed files that git ignores are not in the submission`
      );
    }

    if (!(await step("removeWorker", () => workerGone(worker.uid)))) {
      stop("the worker could not be confirmed gone");
      return unscored("worker removal unverified");
    }
    if (worker.failure || !worker.record) {
      return unscored(worker.failure ?? "record missing or unreadable");
    }
    if (worker.record.outcome !== "ok") {
      result.notes.push(worker.record.detail);
      return unscored(recordedReason(worker.record));
    }
    const checked = checkSubmission(worker.record, readPayload(worker.log));
    if ("failure" in checked) return unscored(checked.failure);
    const submission: Submission = checked.submission;
    out("submission.diff", submission.diff);
    result.hashes.submissionSha256 = sha256(submission.diff);

    const graded = planTrial({ ...input, submission });
    if (!(await step("createGrader", () => createGrader(graded.grader)))) {
      return unscored("launch failed");
    }
    const grader = await step("grader", () => finishPod("grader", input.task.verifierTimeoutSec));
    result.testExit = grader.record?.testExit;
    if (grader.record?.detail) result.notes.push(grader.record.detail);

    let evidence: string | undefined;
    let failure = grader.failure;
    if (!failure && grader.record?.outcome === "ok") {
      const bytes = readPayload(grader.log);
      if (!bytes || sha256(bytes) !== grader.record.payloadSha256) {
        failure = "record missing or unreadable";
      } else {
        evidence = new TextDecoder().decode(bytes);
        result.hashes.evidenceSha256 = grader.record.payloadSha256;
        out("evidence", bytes);
      }
    }
    const config = input.task.tests.find((file) => file.path === "config.json");
    return classify({
      evidenceKind: profile.testEvidence,
      failure,
      grader: grader.record,
      evidence,
      testConfig: config && new TextDecoder().decode(config.bytes),
    });
  }

  /**
   * Deletes the one namespace this run created, by its exact name and only while it carries this
   * run's token. Answers whether nothing of this run is left.
   */
  async function teardown() {
    const before = await holder();
    if (before === "another") {
      result.notes.push(`${namespace} belongs to another run and was left alone`);
    }
    if (before !== "ours") return before !== "unknown";
    const limit = `--timeout=${TEARDOWN_LIMIT_SEC}s`;
    await kubectl(
      ["delete", "namespace", namespace, "--wait=true", limit],
      (TEARDOWN_LIMIT_SEC + 30) * 1000
    );
    const after = await holder();
    return after === "nobody" || after === "another";
  }

  let verdict: Verdict;
  try {
    verdict = await phases();
  } catch (error) {
    // A kubectl call that threw or answered nonsense still has to end in a teardown and a result.
    result.notes.push(error instanceof Error ? error.message : String(error));
    verdict = { outcome: "unscored", reason: "launch failed" };
  }
  const gone = await step("teardown", teardown).catch((error: unknown) => {
    result.notes.push(error instanceof Error ? error.message : String(error));
    return false;
  });
  if (!gone) {
    stop("the trial namespace could not be confirmed gone");
    result.notes.push(`before teardown: ${verdict.outcome} ${verdict.reason ?? ""}`.trim());
    verdict = { outcome: "unscored", reason: "teardown unverified", reward: verdict.reward };
  }
  Object.assign(result, verdict);
  out("result.json", JSON.stringify(result, null, 2));
  return result;
}
