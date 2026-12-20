import { expect, test } from "bun:test";
import { postgres } from "./postgres";

const policyKind = "CiliumNetworkPolicy";
const args =
  "--profile minsky-pg-lab --namespace minsky-pg-lab --mode rehearsal --db-image docker.io/library/lab-pg:mt5596 --claim primary".split(
    " "
  );
const ns = "minsky-pg-lab";
const fqdn = `postgres.${ns}.svc.cluster.local`;
const render = (claim = "primary") => postgres(args.with(-1, claim));
function get(kind: string, name: string, claim = "primary") {
  const resource = render(claim).items.find((o) => o.kind === kind && o.metadata.name === name);
  if (!resource) throw Error(`Missing ${name}`);
  return resource;
}
const database = () => get("StatefulSet", "postgres").spec;
const settings = () => get("ConfigMap", "pg-config").data;
test("only the named private fixture and a tagged local image can render", () => {
  for (let i = 0; i < args.length; i += 2) {
    expect(() => postgres(args.toSpliced(i, 2))).toThrow();
    expect(() => postgres([...args, ...args.slice(i, i + 2)])).toThrow();
  }
  for (const [flag, value] of [
    ["--mode", "live"],
    ["--claim", "production"],
    ["--profile", "default"],
    ["--namespace", "minsky-handoff"],
    ["--db-image", "pg:latest"],
    ["--db-image", "remote.io/pg:17"],
  ]) {
    expect(() => postgres(args.with(args.indexOf(flag) + 1, value))).toThrow();
  }
  expect(() => postgres([...args, "--password", "fake"])).toThrow();
});
test("three isolated disks use exactly one writer and stable service identity", () => {
  const baseline = render();
  expect(render()).toEqual(baseline);
  expect(baseline.items.map((o) => o.kind).sort()).toEqual(
    [
      "Namespace",
      "ServiceAccount",
      "ConfigMap",
      "Service",
      "Service",
      "StatefulSet",
      "PersistentVolumeClaim",
      "NetworkPolicy",
      policyKind,
      policyKind,
    ].sort()
  );
  for (const item of baseline.items)
    expect(item.kind === "Namespace" ? item.metadata.name : item.metadata.namespace).toBe(ns);
  for (const disk of ["primary", "restore", "rollback"]) {
    const name = `pg-${disk}`;
    expect(get("PersistentVolumeClaim", name, disk).spec).toEqual({
      storageClassName: "standard",
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "1Gi" } },
    });
    expect(JSON.stringify(render(disk)).replaceAll(name, "pg-primary")).toEqual(
      JSON.stringify(baseline)
    );
    expect(get("StatefulSet", "postgres", disk).spec.template.spec.volumes).toContainEqual({
      name: "data",
      persistentVolumeClaim: { claimName: name },
    });
  }
  expect(database()).toMatchObject({
    replicas: 1,
    serviceName: "postgres-headless",
    updateStrategy: { type: "OnDelete" },
  });
  expect(get("Service", "postgres").spec).toEqual({
    type: "ClusterIP",
    selector: { app: "postgres" },
    ports: [{ name: "postgres", port: 5432, targetPort: 5432 }],
  });
  expect(get("Service", "postgres-headless").spec.clusterIP).toBe("None");
  expect(JSON.stringify(baseline)).not.toMatch(
    /hostPath|hostPort|nodePort|subPath|LoadBalancer|postgres:\/\//
  );
});
test("run PostgreSQL 17 unprivileged with private key, named secrets and TLS-only TCP", () => {
  const pod = database().template.spec;
  expect(pod.securityContext).toMatchObject({
    runAsUser: 999,
    runAsGroup: 999,
    fsGroup: 999,
    runAsNonRoot: true,
  });
  expect(pod.automountServiceAccountToken).toBe(false);
  expect(get("ServiceAccount", "pg-lab").automountServiceAccountToken).toBe(false);
  expect(pod.containers).toHaveLength(1);
  const [db] = pod.containers;
  expect(db.env).toContainEqual({ name: "POSTGRES_DB", value: "trialdb" });
  expect(db.readinessProbe.exec.command.join(" ")).toContain("-d trialdb");
  expect(db.imagePullPolicy).toBe("Never");
  expect(db.securityContext).toMatchObject({
    readOnlyRootFilesystem: true,
    allowPrivilegeEscalation: false,
    capabilities: { drop: ["ALL"] },
  });
  expect(db.args).toEqual([
    "postgres",
    "-c",
    "ssl=on",
    "-c",
    "ssl_cert_file=/tls/tls.crt",
    "-c",
    "ssl_key_file=/tls/tls.key",
    "-c",
    "hba_file=/config/pg_hba.conf",
    "-c",
    "password_encryption=scram-sha-256",
  ]);
  expect(db.readinessProbe.exec.command.join(" ")).toContain("170000");
  expect(pod.volumes.find((v: { name: string }) => v.name === "tls").secret).toEqual({
    secretName: "db-tls",
    defaultMode: 0o640,
    items: ["tls.crt", "tls.key"].map((key) => ({ key, path: key })),
  });
  for (const name of ["CLIENT_PASSWORD", "POSTGRES_PASSWORD"])
    expect(db.env).toContainEqual({
      name,
      valueFrom: { secretKeyRef: { name: "db-env", key: name } },
    });
  expect(settings()["pg_hba.conf"].trim().split("\n")).toEqual([
    "local all postgres peer",
    "hostssl trialdb trial all scram-sha-256",
    "host all all all reject",
  ]);
  expect(settings()["init.sql"]).toContain("CREATE EXTENSION vector");
  expect(settings()["init.sql"]).toContain("CREATE ROLE trial LOGIN");
});
test("Cilium permits only database endpoints on 5432 and exact client DNS", () => {
  const roles = { matchExpressions: [{ key: "app", operator: "In", values: ["reviewer", "ops"] }] };
  const db = { matchLabels: { app: "postgres" } };
  const toPorts = [{ ports: [{ port: "5432", protocol: "TCP" }] }];
  expect(get("NetworkPolicy", "deny").spec).toEqual({
    podSelector: {},
    policyTypes: ["Ingress", "Egress"],
  });
  expect(get(policyKind, "db-in").spec).toEqual({
    endpointSelector: db,
    ingress: [{ fromEndpoints: [roles], toPorts }],
  });
  expect(get(policyKind, "clients").spec).toEqual({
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
});
