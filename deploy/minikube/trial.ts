/**
 * The trial start of a new version, before it may replace the running one.
 *
 * The pod is made from the new manifest, so it has the same command, settings and database
 * login. It runs beside the service it is meant for, which is why it must not do that
 * service's work: every job is off, it has an empty folder instead of the service's state and
 * sign-ins, and it reaches the database and nothing else. It never applies a migration.
 */
import type { Container, Deployment, ServiceName } from "./service";

export const TRIAL_LABEL = "minsky.dev/trial";
const DATABASE = { matchLabels: { app: "postgres" } };

const off = (...names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, "false"]));

/** `deploy.test.ts` fails when a service gets a job whose switch is missing here. */
export const TRIAL_SETTINGS: Record<ServiceName, Record<string, string>> = {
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
    // The init container of the real pod applies what is pending. Here it is only named.
    MINSKY_REVIEWER_MIGRATIONS: "report",
  },
  ops: off(
    "ADOPTION_SWEEPER_ENABLED",
    "CAPACITY_CALIBRATION_ENABLED",
    "CAPACITY_CLAUDE_REFRESH_ENABLED",
    "CAPACITY_NOTICES_ENABLED",
    "CAPACITY_SAMPLER_ENABLED",
    "PACKAGE_LIFECYCLE_ENABLED",
    "REMAINDER_EXPIRY_ENABLED",
    "TABLE_WRITES_ENABLED",
    "TOIL_MINER_ENABLED",
    "TRANSCRIPT_CHECK_ENABLED",
    // The schedule belongs to the running Ops.
    "OPS_EXCLUSIVE_STATE",
    "MINSKY_AUTO_MIGRATE"
  ),
};

/**
 * The command behind the start guard of `preflight.ts`, which only lets a pod start that
 * finds the service's own state: `/bin/sh -ec <script> <program> <command...>`.
 */
const unguarded = (command: string[]) =>
  command[0] === "/bin/sh" && command[1] === "-ec" ? command.slice(4) : command;

/** An optional secret is a sign-in for one more provider. A trial reviews nothing. */
const isOptional = (valueFrom: unknown) =>
  (valueFrom as { secretKeyRef?: { optional?: boolean } } | undefined)?.secretKeyRef?.optional ===
  true;

export function trialPod(service: ServiceName, manifest: Deployment) {
  // Without the init containers: they apply migrations and prepare the service's own claims.
  const { initContainers, ...spec } = manifest.spec.template.spec;
  const { startupProbe, readinessProbe, livenessProbe, lifecycle, ...rest } = spec.containers[0];
  const settings = TRIAL_SETTINGS[service];
  const container: Container = {
    ...(rest as Container),
    command: unguarded(rest.command),
    env: [
      ...rest.env.filter(({ name, valueFrom }) => !(name in settings) && !isOptional(valueFrom)),
      ...Object.entries(settings).map(([name, value]) => ({ name, value })),
    ],
  };
  const mounted = new Set(container.volumeMounts?.map(({ name }) => name));
  return {
    apiVersion: "v1",
    kind: "Pod",
    // Without the service's own label, so that nothing sends this pod a webhook.
    metadata: { name: `${service}-trial`, labels: { [TRIAL_LABEL]: service } },
    spec: {
      ...spec,
      restartPolicy: "Never",
      terminationGracePeriodSeconds: 2,
      volumes: spec.volumes
        ?.filter(({ name }) => mounted.has(name))
        .map((volume) =>
          "persistentVolumeClaim" in volume ? { name: volume.name, emptyDir: {} } : volume
        ),
      containers: [container],
    },
  };
}

/** Adds to the namespace's "deny everything": trial pods reach the database and name lookup. */
export function trialPolicies() {
  const trial = { matchExpressions: [{ key: TRIAL_LABEL, operator: "Exists" }] };
  const database = [{ port: 5432, protocol: "TCP" }];
  const names = {
    namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
    podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
  };
  const policy = (name: string, spec: object) => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name },
    spec,
  });
  const items = [
    policy("trial", {
      podSelector: trial,
      policyTypes: ["Ingress", "Egress"],
      egress: [
        { to: [{ podSelector: DATABASE }], ports: database },
        { to: [names], ports: ["UDP", "TCP"].map((protocol) => ({ port: 53, protocol })) },
      ],
    }),
    policy("trial-database", {
      podSelector: DATABASE,
      policyTypes: ["Ingress"],
      ingress: [{ from: [{ podSelector: trial }], ports: database }],
    }),
  ];
  return { apiVersion: "v1", kind: "List", items };
}
