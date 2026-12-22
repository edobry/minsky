/**
 * The trial start of a new image, before it may replace a running one.
 *
 * The pod is made from the live Deployment, so it has the same command, settings and
 * database login. It runs beside the service it is meant for, which is why it must not do
 * that service's work: every job is off, it has an empty state folder instead of the
 * service's own, and it reaches the database and nothing else.
 */

export type AppName = "reviewer" | "ops";

export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: unknown;
}
export interface Container {
  name: string;
  image: string;
  command: string[];
  env: EnvVar[];
  [key: string]: unknown;
}
export interface PodSpec {
  containers: Container[];
  volumes?: { name: string; [key: string]: unknown }[];
  terminationGracePeriodSeconds?: number;
  [key: string]: unknown;
}

export const CHECK_LABEL = "minsky.dev/rollout-check";
export const CHECK_POLICY = "rollout-check";
/** The database's pods, in the chart for the move and in the staging chart. */
const DATABASE = {
  matchExpressions: [{ key: "app", operator: "In", values: ["postgres", "db"] }],
};

const off = (...names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, "false"]));

/**
 * What the trial start must not do, per service. `rollout.test.ts` fails when a service
 * gets a job whose switch is missing here.
 */
export const TRIAL_SETTINGS: Record<AppName, Record<string, string>> = {
  reviewer: {
    ...off(
      "ADOPTION_SWEEPER_ENABLED",
      "ASKS_RECONCILE_ENABLED",
      "FINDINGS_AGGREGATION_ENABLED",
      "MERGE_STATE_SWEEPER_BOOT_CATCHUP_ENABLED",
      "MERGE_STATE_SWEEPER_ENABLED",
      "PR_WATCH_ENABLED",
      "REVIEWER_BOOT_RECOVERY_ENABLED",
      "SWEEPER_BOOT_CATCHUP_ENABLED",
      "SWEEPER_ENABLED",
      "TIMEOUT_REGIME_WATCH_ENABLED",
      // The sign-in belongs to the running Reviewer.
      "REVIEWER_EXCLUSIVE_SUBSCRIPTION",
      "MINSKY_AUTO_MIGRATE"
    ),
    // Compare the database with the image's migrations, and never apply one.
    MINSKY_REVIEWER_MIGRATIONS: "verify",
  },
  ops: off(
    "ADOPTION_SWEEPER_ENABLED",
    "CAPACITY_CALIBRATION_ENABLED",
    "CAPACITY_CLAUDE_REFRESH_ENABLED",
    "CAPACITY_SAMPLER_ENABLED",
    "PACKAGE_LIFECYCLE_ENABLED",
    "REMAINDER_EXPIRY_ENABLED",
    "TOIL_MINER_ENABLED",
    // The schedule belongs to the running Ops.
    "OPS_EXCLUSIVE_STATE",
    "MINSKY_AUTO_MIGRATE"
  ),
};

/**
 * The command behind the start guard of `preflight.ts`, which only lets a pod start that
 * finds the service's own state: `/bin/sh -ec <script> <program> <command...>`.
 */
export function unguarded(command: readonly string[]): string[] {
  return command[0] === "/bin/sh" && command[1] === "-ec" ? command.slice(4) : [...command];
}

export function trialPod(app: AppName, name: string, live: PodSpec, image: string) {
  const { startupProbe, readinessProbe, livenessProbe, lifecycle, ...rest } = live.containers[0];
  const settings = TRIAL_SETTINGS[app];
  const container: Container = {
    ...(rest as Container),
    image,
    command: unguarded(rest.command),
    env: [
      ...rest.env.filter((entry) => !(entry.name in settings)),
      ...Object.entries(settings).map(([key, value]) => ({ name: key, value })),
    ],
  };
  return {
    apiVersion: "v1",
    kind: "Pod",
    // Not the service's own label: nothing may send this pod a webhook.
    metadata: { name, labels: { [CHECK_LABEL]: app } },
    spec: {
      ...live,
      restartPolicy: "Never",
      terminationGracePeriodSeconds: 2,
      volumes: live.volumes?.map((volume) =>
        "persistentVolumeClaim" in volume ? { name: volume.name, emptyDir: {} } : volume
      ),
      containers: [container],
    },
  };
}

/** Adds to the namespace's "deny everything": trial pods reach the database and name lookup. */
export function trialPolicies() {
  const trial = { matchExpressions: [{ key: CHECK_LABEL, operator: "Exists" }] };
  const database = [{ port: 5432, protocol: "TCP" }];
  const policy = (name: string, spec: object) => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name },
    spec,
  });
  return {
    apiVersion: "v1",
    kind: "List",
    items: [
      policy(CHECK_POLICY, {
        podSelector: trial,
        policyTypes: ["Ingress", "Egress"],
        egress: [
          { to: [{ podSelector: DATABASE }], ports: database },
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
                },
                podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
              },
            ],
            ports: ["UDP", "TCP"].map((protocol) => ({ port: 53, protocol })),
          },
        ],
      }),
      policy(`${CHECK_POLICY}-db`, {
        podSelector: DATABASE,
        policyTypes: ["Ingress"],
        ingress: [{ from: [{ podSelector: trial }], ports: database }],
      }),
    ],
  };
}
