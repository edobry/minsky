import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { planTrial, SUBMISSION_CAP_BYTES, type Control, type PlanInput } from "./plan";
import { CONFIG_MAP_LIMIT_BYTES, readTask } from "./task-folder";

const fixture = (name: string) => readTask(join(import.meta.dir, "fixtures", name));

function input(control: Control, extra: Partial<PlanInput> = {}): PlanInput {
  return {
    task: fixture("featurebench-shape"),
    suite: "featurebench",
    control,
    trialId: "t1",
    image: "example:tag",
    place: { imagesImported: true },
    ...extra,
  };
}

// The manifests are plain JSON; the tests read them as such.
type Manifest = Record<string, any>;
const plain = (items: unknown): Manifest[] => items as Manifest[];
const kinds = (items: Manifest[]) => items.map((m) => `${m["kind"]}/${m["metadata"].name}`);
const podOf = (items: Manifest[]) => items.find((m) => m["kind"] === "Pod") as Manifest;

const BASE_WORKER = [
  "Namespace/bench-t1",
  "NetworkPolicy/deny-all",
  "ResourceQuota/trial",
  "ServiceAccount/trial",
  "ConfigMap/worker-wrapper",
];
const GRADER = [
  "ConfigMap/submission",
  "ConfigMap/tests",
  "ConfigMap/grader-wrapper",
  "Pod/grader",
];

describe("planTrial", () => {
  for (const control of ["untouched", "marker", "reference"] as const) {
    test(`renders the two phases of a ${control} control`, () => {
      const plan = planTrial(input(control));
      const worker = plain(plan.worker);
      const grader = plain(plan.grader);
      const solution = control === "reference" ? ["ConfigMap/solution"] : [];
      expect(kinds(worker)).toEqual([...BASE_WORKER, ...solution, "Pod/worker"]);
      expect(kinds(grader)).toEqual(GRADER);

      expect(worker[0]?.["metadata"].labels).toEqual({
        "benchmark-trial": "t1",
        "pod-security.kubernetes.io/enforce": "baseline",
      });
      expect(worker[1]?.["spec"]).toEqual({ podSelector: {}, policyTypes: ["Ingress", "Egress"] });
      expect(worker[2]?.["spec"].hard["limits.memory"]).toBe("8192Mi");
      expect(worker[3]?.["automountServiceAccountToken"]).toBe(false);

      for (const pod of [podOf(worker), podOf(grader)]) {
        const { spec } = pod;
        const container = spec.containers[0];
        expect(spec.restartPolicy).toBe("Never");
        expect(spec.serviceAccountName).toBe("trial");
        expect(spec.automountServiceAccountToken).toBe(false);
        expect(spec.enableServiceLinks).toBe(false);
        expect(spec.securityContext).toEqual({
          runAsUser: 0,
          seccompProfile: { type: "RuntimeDefault" },
        });
        expect(container.securityContext).toEqual({
          allowPrivilegeEscalation: false,
          capabilities: { drop: ["ALL"] },
        });
        expect(container.resources.limits).toEqual({ cpu: "2", memory: "8192Mi" });
        expect(container.image).toBe("example:tag");
        expect(container.imagePullPolicy).toBe("Never");
        expect(container.workingDir).toBeUndefined();
        expect(spec.dnsPolicy).toBe("None");
        expect(spec.dnsConfig).toEqual({ nameservers: ["127.0.0.1"] });
        for (const mount of container.volumeMounts) {
          expect(mount.mountPath.startsWith("/trial/")).toBe(true);
        }
      }

      const mounts = (items: Manifest[]) =>
        podOf(items).spec.volumes.map((v: Manifest) => v["configMap"].name);
      expect(mounts(worker)).toEqual(["worker-wrapper", ...(solution.length ? ["solution"] : [])]);
      expect(mounts(grader)).toEqual(["grader-wrapper", "submission", "tests"]);
      const shipped = (items: Manifest[]) =>
        items.flatMap((m) => (m["kind"] === "ConfigMap" ? Object.values(m["data"] ?? {}) : []));
      const testScript = "echo 1 > /logs/verifier/reward.txt";
      const solveScript = 'echo "solved" > answer.txt';
      const has = (items: Manifest[], line: string) =>
        shipped(items).some((text) => String(text).includes(line));
      expect([has(worker, testScript), has(grader, testScript)]).toEqual([false, true]);
      expect([has(worker, solveScript), has(grader, solveScript)]).toEqual([
        control === "reference",
        false,
      ]);
    });
  }

  test("leaves the pull policy to the cluster when images were not imported", () => {
    const plan = planTrial(input("untouched", { place: { imagesImported: false } }));
    expect(podOf(plain(plan.worker)).spec.containers[0].imagePullPolicy).toBeUndefined();
  });

  test("carries the checked submission and the worker's trees into the grader", () => {
    const submission = { diff: new Uint8Array([0, 255, 1]), baseTree: "aaa", finalTree: "bbb" };
    const grader = plain(planTrial(input("marker", { submission })).grader);
    expect(grader[0]?.["binaryData"]["submission.diff"]).toBe("AP8B");
    const env = podOf(grader).spec.containers[0].env;
    expect(env).toContainEqual({ name: "TRIAL_BASE_TREE", value: "aaa" });
    expect(env).toContainEqual({ name: "TRIAL_FINAL_TREE", value: "bbb" });
    expect(env).toContainEqual({
      name: "TRIAL_NODE_IP",
      valueFrom: { fieldRef: { fieldPath: "status.hostIP" } },
    });
  });

  test("ships a file that is not UTF-8 as bytes, under its relative path", () => {
    const task = fixture("featurebench-shape");
    task.tests.push({ path: "data/raw.bin", bytes: new Uint8Array([255, 254]) });
    const tests = plain(planTrial(input("untouched", { task })).grader)[1] as Manifest;
    expect(tests["binaryData"]).toEqual({ "file-1": "//4=" });
    expect(tests["data"]["file-0"]).toContain("Reward: 1");
  });

  test("uses the task's own image and time limits", () => {
    const plan = planTrial({
      ...input("reference"),
      task: fixture("swe-bench-pro-shape"),
      suite: "swe-bench-pro",
      image: undefined,
    });
    const pod = podOf(plain(plan.worker));
    expect(plan.image).toBe("example/swe-bench-pro-shape:latest");
    expect(pod.spec.activeDeadlineSeconds).toBe(900);
    expect(pod.spec.containers[0].env).toContainEqual({ name: "TRIAL_PROJECT", value: "/app" });
  });

  test("refuses a networked grader", () => {
    const task = { ...fixture("swe-bench-pro-shape"), graderNetwork: "public" as const };
    expect(() => planTrial({ ...input("untouched"), task, suite: "swe-bench-pro" })).toThrow(
      "the networked grader is not built in the first slice"
    );
  });

  test("refuses a build-only image with no name, and a bad trial id", () => {
    expect(() => planTrial(input("untouched", { image: undefined }))).toThrow("Dockerfile");
    expect(() => planTrial(input("untouched", { trialId: "No_Good" }))).toThrow("trial id");
  });

  test("keeps the submission cap below what a ConfigMap holds", () => {
    expect(SUBMISSION_CAP_BYTES).toBeLessThan(CONFIG_MAP_LIMIT_BYTES);
  });

  test("gives the same manifests for the same input", () => {
    expect(planTrial(input("reference"))).toEqual(planTrial(input("reference")));
  });
});
