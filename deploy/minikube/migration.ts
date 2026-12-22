#!/usr/bin/env bun
import { ApiObject, App, Chart } from "cdk8s";
import { subscriptionTemplate } from "./enrollment";
import { workload } from "./chart";
import { addHandoffPolicies } from "./egress";
import { localName, validImage } from "./inputs";
import { gateDir, gateHba, protectedGate } from "./protected";

const namespace = "local-minsky";
const db = "postgres";
const labels = { app: db };
const port = 5432;
const host = `${db}.${namespace}.svc.cluster.local`;
const headless = "postgres-headless";
const claim = "postgres-data";
const config = "pg-config";
const uid = 999;
const auth = "all scram-sha-256 clientcert=verify-full";
const mount = "/var/lib/postgresql/data";
const run = "/var/run/postgresql";
const hba = "pg_hba.conf";
const tcp = { port, protocol: "TCP" };
const dbSelector = { matchLabels: labels };
const account = "handoff";

function parse(args: readonly string[]) {
  const invalid = (): never => {
    throw Error("Invalid local migration inputs");
  };
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i + 1] || values.has(args[i])) invalid();
    values.set(args[i], args[i + 1]);
  }
  const get = (k: string) => values.get(`--${k}`) ?? invalid();
  if (get("profile") !== namespace || get("namespace") !== namespace) invalid();
  if (get("mode") === "subscription" && values.size === 5) {
    const operation = get("operation"),
      image = get("reviewer-image");
    if (
      (operation === "link" ||
        operation === "reconnect" ||
        operation === "enroll" ||
        operation === "verify" ||
        operation === "revoke") &&
      validImage(image)
    )
      return { operation, image } as const;
    invalid();
  }
  if (get("mode") === "route" && values.size === 4) {
    const gateway = get("gateway");
    const [a, b] = gateway.split(".").map(Number);
    if (
      gateway.split(".").length !== 4 ||
      !gateway
        .split(".")
        .every(
          (v) =>
            String(Number(v)) === v &&
            Number.isInteger(Number(v)) &&
            Number(v) >= 0 &&
            Number(v) <= 255
        ) ||
      !(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
    )
      invalid();
    return { gateway };
  }
  if (get("mode") !== "prepare" || (values.size !== 6 && values.size !== 7)) invalid();
  const guarded = values.size === 7;
  const supervised = guarded && get("admission") === "supervised";
  if (guarded && !supervised && get("admission") !== "protected") invalid();
  const images = { db: get("db-image"), reviewer: get("reviewer-image"), ops: get("ops-image") };
  const names = Object.values(images);
  if (!names.every(validImage) || new Set(names.map(localName)).size !== names.length) invalid();
  return { images, guarded, supervised };
}

/** What the Mac reaches from outside, each through a port that Docker publishes on 127.0.0.1. */
const MAC_ROUTES = [
  { name: "mac-route", app: db, title: "sql", port, nodePort: 31497 },
  { name: "reviewer-route", app: "reviewer", title: "http", port: 3000, nodePort: 31498 },
];

function route(chart: Chart, gateway: string) {
  for (const { name, app, title, port, nodePort } of MAC_ROUTES) {
    new ApiObject(chart, `${name}-gateway`, {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name },
      spec: {
        podSelector: { matchLabels: { app } },
        policyTypes: ["Ingress"],
        ingress: [
          { from: [{ ipBlock: { cidr: `${gateway}/32` } }], ports: [{ port, protocol: "TCP" }] },
        ],
      },
    });
    new ApiObject(chart, `${name}-listener`, {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name },
      spec: {
        selector: { app },
        type: "NodePort",
        externalTrafficPolicy: "Local",
        ports: [{ name: title, port, targetPort: port, nodePort }],
      },
    });
  }
}

function server(chart: Chart, image: string, guarded: boolean, supervised: boolean) {
  const options = [
    "listen_addresses=*",
    "port=5432",
    `unix_socket_directories=${run}`,
    "ssl=on",
    "ssl_cert_file=/tls/tls.crt",
    "ssl_key_file=/tls/tls.key",
    "ssl_ca_file=/tls/ca.crt",
    `hba_file=${guarded ? gateHba : `/config/${hba}`}`,
    ...(guarded
      ? ["event_triggers=on", "synchronous_commit=on"]
      : // The backup reads changes through a slot (BACKUP.md). PostgreSQL drops the slot
        // before the changes kept for it can fill the disk, and closes a change file
        // every five minutes so the backup can take it.
        ["max_slot_wal_keep_size=8GB", "archive_timeout=300"]),
    "wal_level=replica",
    "password_encryption=scram-sha-256",
  ];
  const gate = guarded
    ? protectedGate({ auth, data: `${mount}/pgdata`, run, uid, options, supervised })
    : undefined;
  for (const name of [db, headless])
    new ApiObject(chart, `${name}-svc`, {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name },
      spec: {
        type: "ClusterIP",
        ...(name === headless ? { clusterIP: "None" } : {}),
        selector: labels,
        ports: [{ name: db, port, targetPort: port }],
      },
    });
  new ApiObject(chart, "db-in", {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "db-in" },
    spec: {
      podSelector: dbSelector,
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [
            {
              podSelector: {
                matchExpressions: [{ key: "app", operator: "In", values: ["reviewer", "ops"] }],
              },
            },
          ],
          ports: [tcp],
        },
      ],
    },
  });
  new ApiObject(chart, config, {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: config },
    data: gate
      ? gate.data
      : {
          [hba]: `local all postgres peer
hostssl replication minsky_backup ${auth}
hostssl postgres minsky_backup ${auth}
hostssl minsky +minsky_clients ${auth}
host all all all reject
`,
        },
  });
  new ApiObject(chart, claim, {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: claim },
    spec: {
      storageClassName: "standard",
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "64Gi" } },
    },
  });
  const probe = `SELECT NOT pg_is_in_recovery() AND current_setting('ssl')='on'
 AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
 AND EXISTS (SELECT FROM pg_extension WHERE extname='vector')
 AND NOT EXISTS (SELECT FROM pg_hba_file_rules WHERE error IS NOT NULL)`;
  // Direct postgres invocation refuses an unpopulated claim. Never initialize an empty replacement.
  new ApiObject(chart, db, {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: { name: db },
    spec: {
      replicas: 0,
      serviceName: headless,
      selector: dbSelector,
      updateStrategy: { type: "OnDelete" },
      template: {
        metadata: { labels },
        spec: {
          serviceAccountName: account,
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 180,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: uid,
            runAsGroup: uid,
            seccompProfile: { type: "RuntimeDefault" },
          },
          initContainers: [
            {
              name: "stage-tls",
              image,
              imagePullPolicy: "Never",
              command: [
                "/bin/sh",
                "-ec",
                "umask 077; for f in ca.crt tls.crt tls.key; do cat /input/$f > /tls/$f; test -s /tls/$f; done",
              ],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              volumeMounts: [
                { name: "input", mountPath: "/input", readOnly: true },
                { name: "tls", mountPath: "/tls" },
              ],
            },
          ],
          volumes: [
            { name: "data", persistentVolumeClaim: { claimName: claim } },
            {
              name: "input",
              secret: {
                secretName: "db-tls",
                defaultMode: 0o444,
                items: ["ca.crt", "tls.crt", "tls.key"].map((key) => ({ key, path: key })),
              },
            },
            { name: "tls", emptyDir: { medium: "Memory" } },
            { name: "config", configMap: { name: config } },
            ...(gate ? [{ name: "gate", emptyDir: { medium: "Memory" } }] : []),
            { name: "run", emptyDir: {} },
            { name: "tmp", emptyDir: {} },
          ],
          containers: [
            {
              name: db,
              image,
              imagePullPolicy: "Never",
              command: gate ? gate.command : [db],
              ...(gate
                ? {}
                : {
                    args: ["-D", `${mount}/pgdata`, ...options.flatMap((option) => ["-c", option])],
                  }),
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              volumeMounts: [
                { name: "data", mountPath: mount },
                { name: "tls", mountPath: "/tls", readOnly: true },
                { name: "config", mountPath: "/config", readOnly: true },
                ...(gate ? [{ name: "gate", mountPath: gateDir }] : []),
                { name: "run", mountPath: run },
                { name: "tmp", mountPath: "/tmp" },
              ],
              readinessProbe: {
                exec: {
                  command: gate
                    ? gate.ready
                    : [
                        "/bin/sh",
                        "-ec",
                        `psql -XwAt -U postgres -d minsky -c "${probe}" | grep -qx t`,
                      ],
                },
                timeoutSeconds: 5,
                periodSeconds: 10,
              },
            },
          ],
        },
      },
    },
  });
}

export function migration(args: readonly string[]) {
  const input = parse(args);
  if (input.operation) return subscriptionTemplate(namespace, input.image, input.operation);
  const app = new App();
  const scope = new Chart(app, "scope");
  const chart = new Chart(app, "target", { namespace });
  if (input.images) {
    new ApiObject(scope, "namespace", {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: namespace, labels: { "minsky.dev/profile": namespace } },
    });
    addHandoffPolicies(chart, host, port, db);
    new ApiObject(chart, account, {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name: account },
      automountServiceAccountToken: false,
    });
    server(chart, input.images.db, input.guarded, input.supervised);
    for (const role of ["reviewer", "ops"] as const)
      workload(chart, role, input.images[role], { host, port }, true, input.guarded);
  } else route(chart, input.gateway);
  return { apiVersion: "v1", kind: "List", items: [...scope.toJson(), ...chart.toJson()] };
}
if (import.meta.main)
  await Bun.write(Bun.stdout, `${JSON.stringify(migration(Bun.argv.slice(2)), null, 2)}\n`);
