/**
 * The trial start of a new version, before it may replace the running one.
 *
 * The pod is made from the new manifest, so it has the same command, settings and database
 * login. It runs beside the service it is meant for, which is why it must not do that
 * service's work: every job is off, it has an empty folder instead of the service's state and
 * sign-ins, and it reaches the database and nothing else. It never applies a migration.
 *
 * `deploy.ts` starts that pod and asks it from outside. For a tool that only applies files,
 * `trial` prints the same pod as a Job that asks itself.
 */
import { waitProgram } from "./preflight";
import type { Container, Deployment, ServiceName } from "./service";

export const TRIAL_LABEL = "minsky.dev/trial";
/** What each service answers on `/health`, and where. */
export const HEALTH = {
  reviewer: { port: 3000, name: "minsky-reviewer" },
  ops: { port: 48767, name: "minsky-ops" },
};
/**
 * Seconds for the network rules to take effect, for a version to answer, and for an image of
 * 800 to 900 MB to arrive. The last two are what `deploy.ts` allows.
 */
export const [RULES, START, PULL] = [60, 180, 1200];
/** Where the database is, for `waitProgram` in a pod without the start guard. */
export const ADDRESS =
  "const url=new URL(process.env.MINSKY_PERSISTENCE_POSTGRES_URL),host=url.hostname,port=url.port||5432;";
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
    // The Job after the trial applies what is pending (`migration-job.ts`). Here it is only named.
    MINSKY_REVIEWER_MIGRATIONS: "report",
  },
  ops: off(
    "ADOPTION_SWEEPER_ENABLED",
    "CAPACITY_CALIBRATION_ENABLED",
    "CAPACITY_CLAUDE_REFRESH_ENABLED",
    "CAPACITY_CODEX_RESETS_ENABLED",
    "CAPACITY_CODEX_PACE_ENABLED",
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
  // Without the init container: it prepares the service's own claims.
  const { initContainers, ...spec } = manifest.spec.template.spec;
  const { startupProbe, readinessProbe, livenessProbe, lifecycle, ...rest } = spec.containers[0];
  const settings = TRIAL_SETTINGS[service];
  const container: Container = {
    ...(rest as Container),
    command: unguarded(rest.command),
    env: [
      ...rest.env.filter(
        ({ name, valueFrom }) =>
          !(name in settings) && !name.startsWith("OPS_PROBE_") && !isOptional(valueFrom)
      ),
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

/**
 * Adds to the namespace's "deny everything": the pods with these labels reach the database and
 * name lookup. Named per service and step, so that no two tool steps own the same rule.
 */
export function databasePolicies(prefix: string, labels: Record<string, string>) {
  const pods = { matchLabels: labels };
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
    policy(prefix, {
      podSelector: pods,
      policyTypes: ["Ingress", "Egress"],
      egress: [
        { to: [{ podSelector: DATABASE }], ports: database },
        { to: [names], ports: ["UDP", "TCP"].map((protocol) => ({ port: 53, protocol })) },
      ],
    }),
    policy(`${prefix}-database`, {
      podSelector: DATABASE,
      policyTypes: ["Ingress"],
      ingress: [{ from: [{ podSelector: pods }], ports: database }],
    }),
  ];
  return { apiVersion: "v1", kind: "List", items };
}
export const trialPolicies = (service: ServiceName) =>
  databasePolicies(`${service}-trial`, { [TRIAL_LABEL]: service });

/**
 * What the Job runs instead of the version's command: it waits for the database, which also
 * shows that the rules above are in effect, starts the version, and asks it until it answers
 * with its name and commit. Its last line says how it ended. Plain text, so that it comes out
 * the same from every Bun.
 */
export function trialProgram(
  name: string,
  port: number,
  commit: string,
  command: string[],
  [rules, start] = [RULES, START]
) {
  return `
 import {connect} from "node:net";
 {${waitProgram(rules, ADDRESS, 2)}
 }
 const version=Bun.spawn(${JSON.stringify(command)},{stdin:"ignore",stdout:"inherit",stderr:"inherit"});
 let over=false;
 const end=async(code,line)=>{over=true;version.kill(9);await version.exited;console.log(line);process.exit(code)};
 version.exited.then((code)=>over||end(1,"Trial failed: the version ended by itself with exit code "+code));
 const until=Date.now()+${start * 1000};
 let last="none";
 while (Date.now()<until) {
   await Bun.sleep(1000);
   try {
     const answer=await fetch("http://127.0.0.1:${port}/health",{signal:AbortSignal.timeout(3000)});
     const {service,commit}=await answer.json();
     if (service==="${name}" && commit==="${commit}") await end(0,"Trial passed: ${name} answers at commit ${commit}");
     last=JSON.stringify({service,commit});
   } catch {}
 }
 await end(1,"Trial failed: /health did not name ${name} at commit ${commit} within ${start} s. Last answer: "+last);`;
}

export function trialJob(service: ServiceName, manifest: Deployment) {
  const { metadata, spec } = trialPod(service, manifest);
  const [container] = spec.containers;
  const commit = /-([0-9a-f]{40})$/.exec(container.image)?.[1];
  if (!commit) throw new Error(`The tag of ${container.image} does not end with a commit`);
  const { name, port } = HEALTH[service];
  const command = ["bun", "-e", trialProgram(name, port, commit, container.command)];
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    // One name for all versions: a finished Job cannot be changed, so Flux makes a changed one
    // anew (`force: true`). A new version and a way back run it, the same files again do not,
    // and no old Job stays behind. It is never removed by a timer, or Flux would run it again.
    metadata: { name: metadata.name },
    spec: {
      // A second try for a pod that was lost (the Mac slept, the cluster restarted) or that did
      // not reach the database (exit code 2). Exit code 1 is the program's verdict: no retry.
      backoffLimit: 1,
      podFailurePolicy: {
        rules: [
          {
            action: "FailJob",
            onExitCodes: { containerName: container.name, operator: "In", values: [1] },
          },
        ],
      },
      // The end in every case, also for an image that never arrives: both tries and the download.
      activeDeadlineSeconds: PULL + 2 * (RULES + START),
      template: {
        metadata: { labels: metadata.labels },
        spec: { ...spec, containers: [{ ...container, command }] },
      },
    },
  };
}

/** The objects of one step as a tool applies them: in the namespace of the service. */
export function listed<T extends { metadata: object }>(manifest: Deployment, objects: T[]) {
  const { namespace } = manifest.metadata;
  const items = objects.map((item) => ({ ...item, metadata: { ...item.metadata, namespace } }));
  return { apiVersion: "v1", kind: "List", items };
}

/** What is applied before a version may replace the running one: the rules, then the Job. */
export const trial = (service: ServiceName, manifest: Deployment) =>
  listed(manifest, [...trialPolicies(service).items, trialJob(service, manifest)]);
