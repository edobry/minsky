#!/usr/bin/env bun
import { ApiObject, App, Chart } from "cdk8s";
import { validImage } from "./inputs";

const target = "minsky-pg-lab";
const name = "postgres";
const databaseName = "trialdb";
const headless = "postgres-headless";
const account = "pg-lab";
const config = "pg-config";
const port = 5432;
const uid = 999;
const labels = { app: name };
const fqdn = `${name}.${target}.svc.cluster.local`;
const storage = "/var/lib/postgresql/data";
const hba = "pg_hba.conf";
const bootstrap = "init.sql";
const clientPassword = "CLIENT_PASSWORD";
const secretName = "db-env";
const options = new Map([
  ["--profile", target],
  ["--namespace", target],
  ["--mode", "rehearsal"],
]);

function parse(args: readonly string[]) {
  const pairs = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (pairs.has(args[i]) || !args[i + 1]) throw Error("Invalid PostgreSQL option");
    pairs.set(args[i], args[i + 1]);
  }
  const image = pairs.get("--db-image");
  const claim = pairs.get("--claim");
  if (
    !image ||
    !validImage(image) ||
    !claim ||
    !["primary", "restore", "rollback"].includes(claim) ||
    pairs.size !== options.size + 2 ||
    Array.from(options).some(([k, v]) => pairs.get(k) !== v)
  )
    throw Error("Invalid PostgreSQL rehearsal");
  return { image, claim: `pg-${claim}` };
}

function network(chart: Chart) {
  const db = { matchLabels: labels };
  const roles = { matchExpressions: [{ key: "app", operator: "In", values: ["reviewer", "ops"] }] };
  const toPorts = [{ ports: [{ port: String(port), protocol: "TCP" }] }];
  new ApiObject(chart, "deny", {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "deny" },
    spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
  });
  const cilium = (id: string, spec: object) =>
    new ApiObject(chart, id, {
      apiVersion: "cilium.io/v2",
      kind: "CiliumNetworkPolicy",
      metadata: { name: id },
      spec,
    });
  cilium("db-in", { endpointSelector: db, ingress: [{ fromEndpoints: [roles], toPorts }] });
  cilium("clients", {
    endpointSelector: roles,
    egress: [
      { toEndpoints: [db], toPorts },
      {
        toEndpoints: [
          {
            matchLabels: {
              "k8s:io.kubernetes.pod.namespace": "kube-system",
              "k8s:k8s-app": "kube-dns",
            },
          },
        ],
        toPorts: [
          { ports: [{ port: "53", protocol: "ANY" }], rules: { dns: [{ matchName: fqdn }] } },
        ],
      },
    ],
  });
  for (const service of [name, headless]) {
    new ApiObject(chart, service, {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: service },
      spec: {
        type: "ClusterIP",
        ...(service === headless ? { clusterIP: "None" } : {}),
        selector: labels,
        ports: [{ name, port, targetPort: port }],
      },
    });
  }
}

function pod(image: string, claim: string) {
  const secret = (key: string) => ({
    name: key,
    valueFrom: { secretKeyRef: { name: secretName, key } },
  });
  const file = (key: string) => ({ key, path: key });
  // The entrypoint's temporary init server has no TCP listener.
  const ready = `SELECT current_setting('server_version_num')::int BETWEEN 170000 AND 179999
 AND current_setting('listen_addresses') <> '' AND current_setting('ssl')='on'
 AND EXISTS (SELECT FROM pg_extension WHERE extname='vector')
 AND has_schema_privilege('trial','public','CREATE')`;
  return {
    serviceAccountName: account,
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    terminationGracePeriodSeconds: 90,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: uid,
      runAsGroup: uid,
      fsGroup: uid,
      seccompProfile: { type: "RuntimeDefault" },
    },
    volumes: [
      { name: "data", persistentVolumeClaim: { claimName: claim } },
      {
        name: "tls",
        secret: {
          secretName: "db-tls",
          defaultMode: 0o640,
          items: ["tls.crt", "tls.key"].map(file),
        },
      },
      { name: "config", configMap: { name: config, items: [file(hba)] } },
      { name: "init", configMap: { name: config, items: [file(bootstrap)] } },
      { name: "run", emptyDir: {} },
      { name: "tmp", emptyDir: {} },
    ],
    containers: [
      {
        name,
        image,
        imagePullPolicy: "Never",
        ports: [{ containerPort: port }],
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
        args: [
          name,
          "-c",
          "ssl=on",
          "-c",
          "ssl_cert_file=/tls/tls.crt",
          "-c",
          "ssl_key_file=/tls/tls.key",
          "-c",
          `hba_file=/config/${hba}`,
          "-c",
          "password_encryption=scram-sha-256",
        ],
        env: [
          { name: "PGDATA", value: `${storage}/pgdata` },
          { name: "POSTGRES_USER", value: name },
          { name: "POSTGRES_DB", value: databaseName },
          secret("POSTGRES_PASSWORD"),
          secret(clientPassword),
        ],
        volumeMounts: [
          { name: "data", mountPath: storage },
          { name: "run", mountPath: "/var/run/postgresql" },
          { name: "tmp", mountPath: "/tmp" },
          { name: "tls", mountPath: "/tls", readOnly: true },
          { name: "config", mountPath: "/config", readOnly: true },
          { name: "init", mountPath: "/docker-entrypoint-initdb.d", readOnly: true },
        ],
        readinessProbe: {
          exec: {
            command: [
              "/bin/sh",
              "-ec",
              `psql -XwAt -U postgres -d ${databaseName} -c "${ready}" | grep -qx t`,
            ],
          },
          periodSeconds: 5,
          timeoutSeconds: 3,
        },
      },
    ],
  };
}

export function postgres(args: readonly string[]) {
  const { image, claim } = parse(args);
  const app = new App();
  const scope = new Chart(app, "scope");
  new ApiObject(scope, "namespace", {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: target, labels: { "minsky.dev/profile": target } },
  });
  const chart = new Chart(app, "database", { namespace: target });
  network(chart);
  new ApiObject(chart, account, {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: { name: account },
    automountServiceAccountToken: false,
  });
  new ApiObject(chart, config, {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: config },
    data: {
      [hba]: `local all postgres peer\nhostssl ${databaseName} trial all scram-sha-256\nhost all all all reject\n`,
      [bootstrap]: `BEGIN;
CREATE EXTENSION vector;
\\getenv password ${clientPassword}
CREATE ROLE trial LOGIN PASSWORD :'password';
GRANT CREATE ON SCHEMA public TO trial;
COMMIT;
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
      resources: { requests: { storage: "1Gi" } },
    },
  });
  new ApiObject(chart, "writer", {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: { name },
    spec: {
      serviceName: headless,
      replicas: 1,
      updateStrategy: { type: "OnDelete" },
      selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: pod(image, claim) },
    },
  });
  return { apiVersion: "v1", kind: "List", items: [...scope.toJson(), ...chart.toJson()] };
}

if (import.meta.main)
  await Bun.write(Bun.stdout, `${JSON.stringify(postgres(Bun.argv.slice(2)), null, 2)}\n`);
