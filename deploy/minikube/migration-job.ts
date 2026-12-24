/**
 * The Job that applies the pending database changes of a new version, before that version may
 * replace the running one. If it fails, nothing is swapped and the running version stays.
 *
 * It runs the migrate command of the new image, so the rule for what needs the operator's yes
 * is the command's own (`docs/local-migration-workflow.md`), and so is the lock that lets two
 * of these Jobs start together. Only this pod has the login that may change tables.
 */
import { tlsVolume } from "./chart";
import { waitProgram } from "./preflight";
import type { Deployment, ServiceName } from "./service";
import { ADDRESS, databasePolicies, listed, PULL, RULES } from "./trial";

export const MIGRATION_LABEL = "minsky.dev/migration";
const COMMAND: Record<ServiceName, string[]> = {
  reviewer: ["bun", "run", "services/reviewer/scripts/migrate.ts"],
  // Ops runs Minsky's own image, so its Job applies Minsky's own tables.
  ops: ["bun", "run", "dist/minsky.js", "persistence", "migrate", "--execute"],
};
const URL_KEY = "MINSKY_PERSISTENCE_POSTGRES_URL";
const TLS = "migrate-db-tls";
const TLS_PATH = "/run/migrate-tls";

/** The commit at the end of a published tag, shortened, or else the tag itself. */
function versionOf(image: string): string {
  const tag = image.slice(image.lastIndexOf(":") + 1);
  const commit = /-([0-9a-f]{12})[0-9a-f]{28}$/.exec(tag)?.[1];
  return (
    commit ??
    tag
      .slice(0, 40)
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-$/, "")
  );
}

const labelsOf = (service: ServiceName) => ({ [MIGRATION_LABEL]: service });

export const migrationPolicies = (service: ServiceName) =>
  databasePolicies(`${service}-migrate`, labelsOf(service));

export function migrationJob(service: ServiceName, manifest: Deployment) {
  const { initContainers, ...spec } = manifest.spec.template.spec;
  const { image, imagePullPolicy, workingDir, securityContext } = spec.containers[0];
  const wait = `import {connect} from "node:net";${waitProgram(RULES, ADDRESS, 2)}`;
  const container = {
    name: "migrate",
    ...{ image, imagePullPolicy, workingDir, securityContext },
    // The wait also gives the network rules time to take effect.
    command: ["/bin/sh", "-ec", 'bun -e "$0"\nexec "$@"', wait, ...COMMAND[service]],
    env: [
      { name: "HOME", value: "/tmp" },
      { name: "NODE_ENV", value: "production" },
      { name: "MINSKY_PERSISTENCE_BACKEND", value: "postgres" },
      { name: "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR", value: TLS_PATH },
      { name: URL_KEY, valueFrom: { secretKeyRef: { name: "migrate-env", key: URL_KEY } } },
    ],
    volumeMounts: [
      { name: "tmp", mountPath: "/tmp" },
      { name: TLS, mountPath: TLS_PATH, readOnly: true },
    ],
    resources: { limits: { memory: "512Mi" } },
  };
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    // Named after the version, because a finished Job cannot be changed. Two images of one commit
    // share the name: `deploy.ts` removes the old Job first, another tool has to replace it.
    metadata: { name: `${service}-migrate-${versionOf(image)}`, labels: labelsOf(service) },
    spec: {
      // A second try for a lost pod or a database that did not answer (exit code 2). Exit code 1
      // is the migrate command's verdict. All changes go in together or not at all.
      backoffLimit: 1,
      podFailurePolicy: {
        rules: [
          {
            action: "FailJob",
            onExitCodes: { containerName: container.name, operator: "In", values: [1] },
          },
        ],
      },
      activeDeadlineSeconds: PULL + 2 * RULES,
      template: {
        // Without the service's own label: no webhook comes in, and no way leads out of the cluster.
        metadata: { labels: labelsOf(service) },
        spec: {
          ...spec,
          restartPolicy: "Never",
          terminationGracePeriodSeconds: 2,
          volumes: [{ name: "tmp", emptyDir: {} }, tlsVolume(TLS, TLS)],
          containers: [container],
        },
      },
    },
  };
}

/** What a tool applies between the trial and the Deployment: the rules, then the Job. */
export const migrationStep = (service: ServiceName, manifest: Deployment) =>
  listed(manifest, [...migrationPolicies(service).items, migrationJob(service, manifest)]);
