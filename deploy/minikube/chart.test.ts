import { expect, test } from "bun:test";
import { synthesize } from "./chart";

const target = "minsky-stage";
const names = ["db", "reviewer", "ops"] as const;
const args = [
  "--profile",
  target,
  "--namespace",
  target,
  "--mode",
  "staging",
  "--loop",
  "package-lifecycle",
  "--reviewer-image",
  "reviewer:test",
  "--ops-image",
  "ops:test",
  "--db-image",
  "db:test",
];
const render = () => synthesize(args);
function resource(kind: string, name: string) {
  const object = render().items.find((item) => item.kind === kind && item.metadata.name === name);
  if (!object) throw new Error(`Missing ${kind}/${name}`);
  return object;
}
const pod = (name: string) => resource("Deployment", name).spec.template.spec;
const env = (name: string) =>
  Object.fromEntries(
    pod(name).containers[0].env.map(
      (entry: { name: string; value?: string; valueFrom?: unknown }) => [
        entry.name,
        entry.value ?? entry.valueFrom,
      ]
    )
  );

test("emits only the staging objects, with explicit target and stable bytes", () => {
  const list = render();
  expect(JSON.stringify(render())).toBe(JSON.stringify(list));
  expect([list.kind, list.apiVersion]).toEqual(["List", "v1"]);
  expect(list.items.map((o) => `${o.kind}/${o.metadata.name}`).sort()).toEqual(
    [
      `Namespace/${target}`,
      "ServiceAccount/lab",
      "Service/db",
      "Service/reviewer",
      "NetworkPolicy/deny",
      "NetworkPolicy/db-in",
      "NetworkPolicy/db-out",
      ...names.flatMap((name) => [`Deployment/${name}`, `PersistentVolumeClaim/${name}-state`]),
    ].sort()
  );
  for (const item of list.items) {
    expect(item.metadata.namespace).toBe(item.kind === "Namespace" ? undefined : target);
  }
  expect(resource("Namespace", target).metadata.labels["minsky.dev/profile"]).toBe(target);
  expect(resource("ServiceAccount", "lab").automountServiceAccountToken).toBe(false);
  expect(() => synthesize([...args, "--cutover"])).toThrow();
});

test("only the two application labels may connect to the database in this namespace", () => {
  const db = { matchLabels: { app: "db" } };
  const clients = {
    matchExpressions: [{ key: "app", operator: "In", values: ["reviewer", "ops"] }],
  };
  const ports = [{ port: 5432, protocol: "TCP" }];
  const policy = (name: string) => resource("NetworkPolicy", name).spec;
  expect(policy("deny")).toEqual({ podSelector: {}, policyTypes: ["Ingress", "Egress"] });
  expect(policy("db-in")).toEqual({
    podSelector: db,
    policyTypes: ["Ingress"],
    ingress: [{ from: [{ podSelector: clients }], ports }],
  });
  expect(policy("db-out")).toEqual({
    podSelector: clients,
    policyTypes: ["Egress"],
    egress: [{ to: [{ podSelector: db }], ports }],
  });
  for (const [app, port] of [
    ["reviewer", 3000],
    ["db", 5432],
  ] as const) {
    expect(resource("Service", app).spec).toEqual({
      type: "ClusterIP",
      selector: { app },
      ports: [{ port, targetPort: port, protocol: "TCP" }],
    });
  }
});

for (const app of names)
  test(`${app} uses one isolated replica and its own private claim`, () => {
    const spec = resource("Deployment", app).spec;
    expect([spec.replicas, spec.strategy, spec.selector.matchLabels]).toEqual([
      1,
      { type: "Recreate" },
      { app },
    ]);
    expect(spec.template.metadata.labels.app).toBe(app);
    const p = pod(app);
    const db = app === "db";
    const uid = db ? 999 : 10001;
    expect(p.serviceAccountName).toBe("lab");
    expect(p.automountServiceAccountToken).toBe(false);
    expect(p.enableServiceLinks).toBe(false);
    for (const key of [
      "hostNetwork",
      "hostPID",
      "hostIPC",
      "initContainers",
      "shareProcessNamespace",
    ])
      expect(p[key]).toBeUndefined();
    expect(p.securityContext).toEqual({
      fsGroup: uid,
      runAsUser: uid,
      runAsGroup: uid,
      runAsNonRoot: true,
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(p.containers).toHaveLength(1);
    const [c] = p.containers;
    expect([c.name, c.image, c.imagePullPolicy]).toEqual([app, `${app}:test`, "Never"]);
    expect(c.envFrom).toBeUndefined();
    expect(c.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    const claimName = `${app}-state`;
    expect(resource("PersistentVolumeClaim", claimName).spec).toEqual({
      accessModes: ["ReadWriteOnce"],
      storageClassName: "standard",
      resources: { requests: { storage: db ? "1Gi" : "64Mi" } },
    });
    expect(p.volumes).toEqual([
      { name: "state", persistentVolumeClaim: { claimName } },
      { name: "tmp", emptyDir: {} },
      ...(db ? [{ name: "run", emptyDir: {} }] : []),
    ]);
    expect(c.volumeMounts).toEqual([
      { name: "state", mountPath: db ? "/var/lib/postgresql/data" : "/state" },
      { name: "tmp", mountPath: "/tmp" },
      ...(db ? [{ name: "run", mountPath: "/var/run/postgresql" }] : []),
    ]);
  });

const ref = (app: string, key: string) => ({ secretKeyRef: { name: `${app}-env`, key } });
const dbUrl = "MINSKY_PERSISTENCE_POSTGRES_URL";
test("pg_isready inherits the same role and database as initialization", () => {
  const db = pod("db").containers[0];
  expect(db.command).toBeUndefined();
  expect(db.readinessProbe.exec.command).toEqual(["pg_isready", "-h", "127.0.0.1"]);
  expect(env("db")).toEqual({
    PGDATA: "/var/lib/postgresql/data/pgdata",
    POSTGRES_USER: ref("db", "POSTGRES_USER"),
    POSTGRES_DB: ref("db", "POSTGRES_DB"),
    POSTGRES_PASSWORD: ref("db", "POSTGRES_PASSWORD"),
    PGUSER: ref("db", "POSTGRES_USER"),
    PGDATABASE: ref("db", "POSTGRES_DB"),
  });
});
const common = {
  HOME: "/tmp",
  NODE_ENV: "production",
  MINSKY_LOG_MODE: "STRUCTURED",
  MINSKY_PERSISTENCE_BACKEND: "postgres",
  ADOPTION_SWEEPER_ENABLED: "false",
};
test("Reviewer pins subscription auth, runs the live jobs and separates readiness from identity", () => {
  const p = pod("reviewer");
  const [c] = p.containers;
  expect(c.command).toEqual(["bun", "run", "services/reviewer/src/server.ts"]);
  expect(c.ports).toEqual([{ containerPort: 3000 }]);
  expect(p.terminationGracePeriodSeconds).toBe(2100);
  expect(c.readinessProbe.httpGet).toEqual({ path: "/ready", port: 3000 });
  const keys = [
    ...["APP_ID", "INSTALLATION_ID", "PRIVATE_KEY", "WEBHOOK_SECRET"].map(
      (s) => `MINSKY_REVIEWER_${s}`
    ),
    "REVIEWER_RETRIGGER_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
  ];
  expect(env("reviewer")).toEqual({
    ...common,
    PORT: "3000",
    XDG_CONFIG_HOME: "/state",
    REVIEWER_PROVIDER: "openai",
    REVIEWER_OPENAI_AUTH: "subscription",
    REVIEWER_MODEL: "gpt-6.2-sol",
    // The lab has no claude program, so it reviews with ChatGPT alone.
    REVIEWER_ROUTE_BY_AUTHOR: "false",
    MINSKY_REVIEWER_TIER2_ENABLED: "true",
    REVIEWER_CHUNK_CONCURRENCY: "5",
    REVIEWER_SECOND_REVIEW: "false",
    REVIEWER_COMPOSITION_CONVERGENCE_ENABLED: "true",
    REVIEWER_STRUCTURAL_CLAIM_VERIFICATION_ENABLED: "true",
    REVIEWER_EXPERIMENT_MODEL: "gpt-6.1-terra",
    REVIEWER_INCREMENTAL_DIFF_ENABLED: "true",
    REVIEWER_BOOT_RECOVERY_ENABLED: "true",
    REVIEWER_WORKSPACE_CLEANUP: "false",
    SWEEPER_ENABLED: "true",
    MERGE_STATE_SWEEPER_ENABLED: "true",
    PR_WATCH_ENABLED: "true",
    ASKS_RECONCILE_ENABLED: "false",
    FINDINGS_AGGREGATION_ENABLED: "false",
    TIMEOUT_REGIME_WATCH_ENABLED: "false",
    REVIEWER_DRAIN_TIMEOUT_MS: "280000",
    REVIEWER_STOP_LIMIT_SECONDS: "2080",
    [dbUrl]: ref("reviewer", dbUrl),
    ...Object.fromEntries(keys.map((key) => [key, ref("reviewer", key)])),
  });
});
test("Ops preserves due state on the private non-default path and enables its two jobs", () => {
  const p = pod("ops");
  const [c] = p.containers;
  expect(c.command).toEqual([
    "bun",
    "run",
    "dist/minsky.js",
    "ops",
    "start",
    "--local-daemon",
    "--port",
    "48767",
    "--state-file",
    "/state/ops/loops.json",
  ]);
  expect(c.ports).toBeUndefined();
  expect(p.terminationGracePeriodSeconds).toBe(120);
  expect(env("ops")).toEqual({
    ...common,
    [dbUrl]: ref("ops", dbUrl),
    OPS_DRAIN_TIMEOUT_MS: "90000",
    OPS_EXCLUSIVE_STATE: "true",
    OPS_PROBE_POD_IP: { fieldRef: { apiVersion: "v1", fieldPath: "status.podIP" } },
    OPS_PROBE_SCHEDULE: JSON.stringify([
      { name: "package-lifecycle", mode: "dry-run", intervalMs: 900000 },
      { name: "table-writes", mode: "live" },
    ]),
    ADOPTION_SWEEPER_EXECUTE: "false",
    PACKAGE_LIFECYCLE_ENABLED: "true",
    PACKAGE_LIFECYCLE_EXECUTE: "false",
    PACKAGE_LIFECYCLE_INTERVAL_MS: "900000",
    TOIL_MINER_ENABLED: "false",
    REMAINDER_EXPIRY_ENABLED: "false",
    REMAINDER_EXPIRY_EXECUTE: "false",
    TABLE_WRITES_ENABLED: "true",
    TABLE_WRITES_EXECUTE: "true",
    MINSKY_PROJECT: "edobry/minsky",
    TRANSCRIPT_CHECK_ENABLED: "false",
  });
});

test("Ops readiness checks the schedule over HTTP at the original cadence", () => {
  // The old exec evaluated the JSON itself. Ops now tests the same negative cases in process.
  const [ops] = pod("ops").containers;
  expect(ops.readinessProbe).toEqual({
    httpGet: { path: "/minsky-ops/ready", port: 48767 },
    periodSeconds: 5,
    timeoutSeconds: 3,
  });
  expect(ops.readinessProbe.exec).toBeUndefined();
});

for (const [name, port] of [
  ["reviewer", 3000],
  ["ops", 48767],
] as const)
  test(`${name} validates identity at startup and uses service-specific HTTP liveness`, () => {
    const [c] = pod(name).containers;
    expect(c.workingDir).toBe("/app");
    const [bin, flag, code] = c.startupProbe.exec.command;
    expect([bin, flag]).toEqual(["bun", "-e"]);
    expect(code).toContain(`127.0.0.1:${port}/health`);
    expect(code).toContain(`minsky-${name}`);
    if (name === "ops") expect(code).toContain("minsky-ops-daemon");
    // A healthy HTTP status alone once allowed the wrong service to pass.
    const exits = (service: string, host: string) => {
      const body = JSON.stringify({ service, host });
      const fake = `globalThis.fetch=async()=>Response.json(${body});\n`;
      return Bun.spawnSync([process.execPath, "-e", fake + code], { timeout: 10000 }).exitCode;
    };
    const daemon = "minsky-ops-daemon";
    expect(exits(`minsky-${name}`, daemon)).toBe(0);
    expect(exits("wrong-service", daemon)).toBe(1);
    if (name === "ops") expect(exits("minsky-ops", "wrong-host")).toBe(1);
    expect(c.livenessProbe).toEqual({
      httpGet: { path: `/minsky-${name}/live`, port },
      periodSeconds: 20,
      timeoutSeconds: 3,
    });
  });
