/**
 * Turns a task and a suite profile into the manifests of one trial. Pure: no files, no clock, no
 * randomness. The launcher plans twice, first without a submission and then with the checked one.
 */
import { ApiObject, App, Chart, type ApiObjectProps } from "cdk8s";
import { WRAPPERS, type Role } from "./scripts";
import { suiteProfile, type SuiteName } from "./suite-profile";
import { CONFIG_MAP_LIMIT_BYTES, type Task, type TaskFile } from "./task-folder";

export const TRIAL_LABEL = "benchmark-trial";
export const POD_NAME: Record<Role, string> = { worker: "worker", grader: "grader" };
/** A submission travels in a ConfigMap, so it has that limit less room for the object around it. */
export const SUBMISSION_CAP_BYTES = CONFIG_MAP_LIMIT_BYTES - 64 * 1024;
/**
 * Added to the task's own time limit for the pod's backstop deadline, to cover what the wrapper
 * does around the limited step. The wrapper's own limit is the one that records a reason.
 */
export const DEADLINE_MARGIN_SEC = 600;

const ACCOUNT = "trial";
const STAGE = "/trial";

export type Control = "untouched" | "marker" | "reference";

export interface Place {
  /** The images were loaded into the cluster by hand, so the kubelet must not pull them. */
  imagesImported: boolean;
}

export interface Submission {
  diff: Uint8Array;
  baseTree: string;
  finalTree: string;
}

export interface PlanInput {
  task: Task;
  suite: SuiteName;
  control: Control;
  trialId: string;
  /** Required when the task's image is built from a Dockerfile: this package builds nothing. */
  image?: string;
  place: Place;
  submission?: Submission;
}

export interface Plan {
  namespace: string;
  image: string;
  worker: ApiObjectProps[];
  grader: ApiObjectProps[];
}

export function parseControl(value: string): Control {
  if (value === "untouched" || value === "marker" || value === "reference") return value;
  throw new Error(`unknown control ${value}; expected untouched, marker or reference`);
}

function render(manifests: (ApiObjectProps & Record<string, unknown>)[]): ApiObjectProps[] {
  const chart = new Chart(new App(), "trial");
  manifests.forEach((manifest, index) => new ApiObject(chart, `object-${index}`, manifest));
  return chart.toJson() as ApiObjectProps[];
}

/** A ConfigMap key cannot hold a slash, so each file gets a numbered key and its path in `items`. */
function fileVolume(name: string, files: TaskFile[]) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const data: Record<string, string> = {};
  const binaryData: Record<string, string> = {};
  const items = files.map((file, index) => {
    const key = `file-${index}`;
    try {
      data[key] = decoder.decode(file.bytes);
    } catch {
      // intentional-swallow: not UTF-8, so it goes in as bytes
      binaryData[key] = Buffer.from(file.bytes).toString("base64");
    }
    return { key, path: file.path };
  });
  return { data, binaryData, volume: { name, configMap: { name, items } } };
}

export function planTrial(input: PlanInput): Plan {
  const { task, control, trialId, place, submission } = input;
  const profile = suiteProfile(input.suite);
  if (!/^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/.test(trialId)) {
    throw new Error("the trial id must be 1 to 42 lowercase letters, digits or inner hyphens");
  }
  if (profile.graderNetwork === "task" && task.graderNetwork !== "no-network") {
    throw new Error("the networked grader is not built in the first slice");
  }
  const image = input.image ?? (task.image.kind === "named" ? task.image.name : undefined);
  if (!image) throw new Error("this task builds its image from a Dockerfile; name the built image");
  if (control === "reference" && !task.solution.some((file) => file.path === "solve.sh")) {
    throw new Error("the reference control needs solution/solve.sh");
  }

  const namespace = `bench-${trialId}`;
  const labels = { [TRIAL_LABEL]: trialId };
  const meta = (name: string) => ({ name, namespace, labels });
  const resources = { cpu: String(task.cpus), memory: `${task.memoryMiB}Mi` };

  const configMap = (name: string, contents: object) => ({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: meta(name),
    ...contents,
  });
  const wrapper = (role: Role) =>
    configMap(`${role}-wrapper`, { data: { [`${role}.sh`]: WRAPPERS[role] } });

  const pod = (
    role: Role,
    limitSec: number,
    env: Record<string, string>,
    mounted: { name: string; volume: object }[]
  ) => {
    const limit = Math.ceil(limitSec);
    const volumes = [
      {
        name: "wrapper",
        volume: { name: "wrapper", configMap: { name: `${role}-wrapper` } },
      },
      ...mounted,
    ];
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: meta(POD_NAME[role]),
      spec: {
        restartPolicy: "Never",
        serviceAccountName: ACCOUNT,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        activeDeadlineSeconds: limit + DEADLINE_MARGIN_SEC,
        // Both pods of the first slice are offline; a networked grader is refused above.
        dnsPolicy: "None",
        dnsConfig: { nameservers: ["127.0.0.1"] },
        securityContext: { runAsUser: 0, seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: role,
            image,
            ...(place.imagesImported ? { imagePullPolicy: "Never" } : {}),
            command: ["/bin/sh", `${STAGE}/wrapper/${role}.sh`],
            env: [
              ...Object.entries({
                TRIAL_PROJECT: profile.projectDirectory,
                TRIAL_TIME_LIMIT: String(limit),
                TRIAL_NETWORK: "offline",
                ...env,
              }).map(([name, value]) => ({ name, value })),
              { name: "TRIAL_NODE_IP", valueFrom: { fieldRef: { fieldPath: "status.hostIP" } } },
            ],
            resources: { requests: resources, limits: resources },
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            volumeMounts: volumes.map(({ name }) => ({
              name,
              mountPath: `${STAGE}/${name}`,
              readOnly: true,
            })),
          },
        ],
        volumes: volumes.map(({ volume }) => volume),
      },
    };
  };

  const files = (name: string, contents: TaskFile[]) => {
    const { data, binaryData, volume } = fileVolume(name, contents);
    return { manifest: configMap(name, { data, binaryData }), mount: { name, volume } };
  };

  const solution = control === "reference" ? files("solution", task.solution) : undefined;
  const worker = render([
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: namespace,
        labels: {
          ...labels,
          "pod-security.kubernetes.io/enforce": "baseline",
        },
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta("deny-all"),
      spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
    },
    {
      apiVersion: "v1",
      kind: "ResourceQuota",
      metadata: meta("trial"),
      spec: {
        hard: {
          // One pod at a time: a grader cannot be admitted beside a running worker.
          pods: "1",
          "requests.cpu": resources.cpu,
          "requests.memory": resources.memory,
          "limits.cpu": resources.cpu,
          "limits.memory": resources.memory,
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: meta(ACCOUNT),
      automountServiceAccountToken: false,
    },
    wrapper("worker"),
    ...(solution ? [solution.manifest] : []),
    pod(
      "worker",
      task.agentTimeoutSec,
      { TRIAL_CONTROL: control, TRIAL_SUBMISSION_CAP: String(SUBMISSION_CAP_BYTES) },
      solution ? [solution.mount] : []
    ),
  ]);

  // Before the worker has run there is nothing to submit: the placeholders only fill the shape.
  const submitted = submission ?? {
    diff: new Uint8Array(),
    baseTree: "<from the worker>",
    finalTree: "<from the worker>",
  };
  const tests = files("tests", task.tests);
  const grader = render([
    configMap("submission", {
      binaryData: { "submission.diff": Buffer.from(submitted.diff).toString("base64") },
    }),
    tests.manifest,
    wrapper("grader"),
    pod(
      "grader",
      task.verifierTimeoutSec,
      {
        TRIAL_BASE_TREE: submitted.baseTree,
        TRIAL_FINAL_TREE: submitted.finalTree,
        TRIAL_EVIDENCE: profile.testEvidence,
      },
      [
        {
          name: "submission",
          volume: { name: "submission", configMap: { name: "submission" } },
        },
        tests.mount,
      ]
    ),
  ]);

  return { namespace, image, worker, grader };
}

/** The form `kubectl create -f -` reads. */
export function list(items: ApiObjectProps[]) {
  return { apiVersion: "v1", kind: "List", items };
}
