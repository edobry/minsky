import { ApiObject, App, Chart } from "cdk8s";
import { guardedCommand, type Database } from "./preflight";
import { parseInputs, type Inputs } from "./inputs";
import { reviewerEnvironment } from "./reviewer-settings";

type Workload = keyof Inputs["images"];
const account = "lab";
const dbPort = 5432;
const reviewerPort = 3000;
const opsPort = 48767;
const state = "/state";
const data = "/var/lib/postgresql/data";
const tmp = "/tmp";
/** Where the init container puts the claude program, and where the Reviewer looks for it. */
const programs = "/opt/claude";
const searchPath = `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${programs}`;
const postgresUser = "POSTGRES_USER";
const postgresDb = "POSTGRES_DB";
const postgresUrl = "MINSKY_PERSISTENCE_POSTGRES_URL";
const networkApi = "networking.k8s.io/v1";
const cadenceMs = 900_000;
/** The jobs that Ops runs here, and how. Every other job is off. */
const opsJobs = { "package-lifecycle": "dry-run", "table-writes": "live" };

function secret(app: Workload, name: string, key = name, optional?: true) {
  return { name, valueFrom: { secretKeyRef: { name: `${app}-env`, key, optional } } };
}

function network(chart: Chart) {
  const clients = {
    matchExpressions: [{ key: "app", operator: "In", values: ["reviewer", "ops"] }],
  };
  const db = { matchLabels: { app: "db" } };
  const ports = [{ port: dbPort, protocol: "TCP" }];
  function policy(name: string, spec: object) {
    new ApiObject(chart, name, {
      apiVersion: networkApi,
      kind: "NetworkPolicy",
      metadata: { name },
      spec,
    });
  }
  policy("deny", { podSelector: {}, policyTypes: ["Ingress", "Egress"] });
  policy("db-in", {
    podSelector: db,
    policyTypes: ["Ingress"],
    ingress: [{ from: [{ podSelector: clients }], ports }],
  });
  policy("db-out", {
    podSelector: clients,
    policyTypes: ["Egress"],
    egress: [{ to: [{ podSelector: db }], ports }],
  });
  // Local Ops listens on loopback only. It has no Service.
  for (const [app, port] of Object.entries({ db: dbPort, reviewer: reviewerPort })) {
    new ApiObject(chart, `${app}-service`, {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: app },
      spec: {
        type: "ClusterIP",
        selector: { app },
        ports: [{ port, targetPort: port, protocol: "TCP" }],
      },
    });
  }
}

function database() {
  return {
    ports: [{ containerPort: dbPort }],
    env: [
      { name: "PGDATA", value: `${data}/pgdata` },
      secret("db", postgresUser),
      secret("db", postgresDb),
      secret("db", "POSTGRES_PASSWORD"),
      secret("db", "PGUSER", postgresUser),
      secret("db", "PGDATABASE", postgresDb),
    ],
    readinessProbe: {
      exec: { command: ["pg_isready", "-h", "127.0.0.1"] },
      periodSeconds: 3,
      timeoutSeconds: 2,
    },
  };
}

// Exec keeps probes inside the pod and allows checking identity even on a 200.
// A failed readiness check must not cause a restart in the middle of a tick.
function health(app: "reviewer" | "ops", checkSchedule = false) {
  const port = app === "ops" ? opsPort : reviewerPort;
  const code = [
    `const r=await fetch("http://127.0.0.1:${port}/health",{redirect:"error"});`,
    `const h=await r.json(); if(!r.ok || h.service!=="minsky-${app}") process.exit(1);`,
    app === "ops" ? 'if(h.host!=="minsky-ops-daemon") process.exit(1);' : "",
    checkSchedule
      ? `const want=${JSON.stringify(opsJobs)};const active=h.loops.filter(l=>l.enabled);
      if(active.length!==${Object.keys(opsJobs).length} ||
         !Object.entries(want).every(([name,mode])=>active.some(l=>l.name===name &&
           l.mode===mode && l.scheduled &&
           (name!=="package-lifecycle" || l.intervalMs===${cadenceMs})))) process.exit(1);`
      : "",
  ].join("\n");
  return { exec: { command: ["bun", "-e", code] }, timeoutSeconds: 3 };
}

/**
 * Before the Reviewer is stopped: USR2 makes it start nothing new and only record what is
 * asked for. The next pod starts that. Its Service still sends it requests while this runs,
 * and no longer once the program has begun to stop. It ends when the last review has.
 */
const HOLD = `kill -USR2 1
while bun -e '
  const h = await (await fetch("http://127.0.0.1:${reviewerPort}/health")).json();
  process.exit(h.onHold && h.inflightCount > 0 ? 0 : 1)' 2>/dev/null
do sleep 5; done`;

function application(app: "reviewer" | "ops", target?: Database) {
  const common = {
    HOME: tmp,
    NODE_ENV: "production",
    MINSKY_LOG_MODE: "STRUCTURED",
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    ADOPTION_SWEEPER_ENABLED: "false",
  };
  const reviewer = app === "reviewer";
  // reviewer-settings.ts says for every setting of the Reviewer what the pod does about it.
  const own = reviewerEnvironment(Boolean(target));
  const settings = reviewer
    ? {
        PORT: String(reviewerPort),
        XDG_CONFIG_HOME: state,
        ...own.values,
        REVIEWER_DRAIN_TIMEOUT_MS: "280000",
        // From the signal to the end. One review may take 30 minutes, and the drain is the last
        // part. The pod's grace period below must be longer than this.
        REVIEWER_STOP_LIMIT_SECONDS: "2080",
        ...(target ? { REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true", PATH: searchPath } : {}),
      }
    : {
        OPS_DRAIN_TIMEOUT_MS: "90000",
        OPS_EXCLUSIVE_STATE: "true",
        ADOPTION_SWEEPER_EXECUTE: "false",
        TOIL_MINER_ENABLED: "false",
        REMAINDER_EXPIRY_ENABLED: "false",
        REMAINDER_EXPIRY_EXECUTE: "false",
        TABLE_WRITES_ENABLED: "true",
        TABLE_WRITES_EXECUTE: "true",
        // The image has no git remote, so a task filed here would belong to no project.
        MINSKY_PROJECT: "edobry/minsky",
        // The chat files are on the Mac, not in the cluster.
        TRANSCRIPT_CHECK_ENABLED: "false",
        PACKAGE_LIFECYCLE_ENABLED: "true",
        PACKAGE_LIFECYCLE_EXECUTE: "false",
        PACKAGE_LIFECYCLE_INTERVAL_MS: String(cadenceMs),
      };
  // Explicit non-default state file excludes local Conductor enrollment.
  const args = reviewer
    ? ["services/reviewer/src/server.ts"]
    : [
        "dist/minsky.js",
        "ops",
        "start",
        "--local-daemon",
        "--port",
        String(opsPort),
        "--state-file",
        `${state}/ops/loops.json`,
      ];
  const command = ["bun", "run", ...args];
  return {
    workingDir: "/app",
    command: target ? guardedCommand(app, target, command) : command,
    ...(reviewer ? { ports: [{ containerPort: reviewerPort }] } : {}),
    env: [
      ...Object.entries({ ...common, ...settings }).map(([name, value]) => ({ name, value })),
      ...(reviewer
        ? own.secrets.map(({ name, optional }) => secret(app, name, name, optional))
        : [secret(app, postgresUrl)]),
    ],
    startupProbe: { ...health(app), periodSeconds: 5, failureThreshold: 30 },
    readinessProbe: reviewer
      ? { httpGet: { path: "/ready", port: reviewerPort }, periodSeconds: 5, timeoutSeconds: 2 }
      : { ...health(app, true), periodSeconds: 5 },
    livenessProbe: { ...health(app), periodSeconds: 20 },
    ...(reviewer ? { lifecycle: { preStop: { exec: { command: ["sh", "-c", HOLD] } } } } : {}),
  };
}

const confined = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"] },
};
const migrateTls = "migrate-db-tls";
const tlsVolume = (name: string, secretName: string) => ({
  name,
  secret: {
    secretName,
    defaultMode: 0o440,
    items: ["ca.crt", "tls.crt", "tls.key"].map((key) => ({ key, path: key })),
  },
});

/**
 * Applies the Reviewer's own pending migrations before a new version starts. Only this
 * container has the login that may change tables. The Reviewer itself only compares.
 */
function migrate(image: string) {
  const mountPath = "/run/migrate-tls";
  return {
    name: "migrate",
    image,
    imagePullPolicy: "Never",
    workingDir: "/app",
    command: ["bun", "run", "services/reviewer/scripts/migrate.ts"],
    env: [
      { name: "HOME", value: tmp },
      { name: "NODE_ENV", value: "production" },
      { name: "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR", value: mountPath },
      { name: postgresUrl, valueFrom: { secretKeyRef: { name: "migrate-env", key: postgresUrl } } },
    ],
    volumeMounts: [
      { name: "tmp", mountPath: tmp },
      { name: migrateTls, mountPath, readOnly: true },
    ],
    securityContext: confined,
    resources: { limits: { memory: "512Mi" } },
  };
}

/**
 * Waits for the network and fetches the claude program (pod-start.ts). It has no secret and
 * not the sign-in's claim, and it always ends well.
 */
function prepare(image: string) {
  return {
    name: "prepare",
    image,
    imagePullPolicy: "Never",
    workingDir: "/app",
    command: [
      ...["bun", "run", "services/reviewer/src/pod-start.ts", programs],
      ...["downloads.claude.ai", "api.github.com"],
      ...["api.openai.com", "auth.openai.com", "api.anthropic.com"],
    ],
    env: [{ name: "HOME", value: tmp }],
    volumeMounts: [
      { name: "claude", mountPath: programs },
      { name: "tmp", mountPath: tmp },
    ],
    securityContext: confined,
    resources: { limits: { memory: "256Mi" } },
  };
}

export function workload(
  chart: Chart,
  app: Workload,
  image: string,
  target?: Database,
  clientTls = false
) {
  const db = app === "db";
  const uid = db ? 999 : 10001;
  const claimName = `${app}-state`;
  const labels = { app };
  const scratch = [{ name: "tmp", mountPath: tmp }];
  if (db) scratch.push({ name: "run", mountPath: "/var/run/postgresql" });
  new ApiObject(chart, claimName, {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: claimName },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: "standard",
      resources: { requests: { storage: db ? "1Gi" : "64Mi" } },
    },
  });
  // Kept apart from the sign-in on the other claim, which only the Reviewer may write.
  const claude = app === "reviewer" && target ? "reviewer-claude" : undefined;
  if (claude)
    new ApiObject(chart, claude, {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: claude },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: "standard",
        resources: { requests: { storage: "1Gi" } },
      },
    });
  // The schema first: when it cannot be applied, nothing else has to be fetched.
  const initContainers = [
    ...(clientTls && app === "reviewer" ? [migrate(image)] : []),
    ...(claude ? [prepare(image)] : []),
  ];
  const grace = { db: 30, reviewer: 2100, ops: 120 };
  const tls = "db-tls";
  const tlsPath = "/run/db-tls";
  const container = db ? database() : application(app, target);
  const env = clientTls
    ? [
        ...container.env,
        { name: "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR", value: tlsPath },
        ...(app === "reviewer" ? [{ name: "MINSKY_REVIEWER_MIGRATIONS", value: "verify" }] : []),
      ]
    : container.env;
  const pod = {
    serviceAccountName: target ? "handoff" : account,
    ...(target ? { dnsConfig: { options: [{ name: "ndots", value: "1" }] } } : {}),
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    terminationGracePeriodSeconds: grace[app],
    securityContext: {
      runAsUser: uid,
      runAsGroup: uid,
      runAsNonRoot: true,
      ...(clientTls
        ? { fsGroup: uid, fsGroupChangePolicy: "OnRootMismatch" }
        : target
          ? {}
          : { fsGroup: uid }),
      seccompProfile: { type: "RuntimeDefault" },
    },
    volumes: [
      { name: "state", persistentVolumeClaim: { claimName } },
      ...(clientTls ? [tlsVolume(tls, `${app}-${tls}`)] : []),
      ...(clientTls && app === "reviewer" ? [tlsVolume(migrateTls, migrateTls)] : []),
      ...scratch.map(({ name }) => ({ name, emptyDir: {} })),
      ...(claude ? [{ name: "claude", persistentVolumeClaim: { claimName: claude } }] : []),
    ],
    ...(initContainers.length ? { initContainers } : {}),
    containers: [
      {
        name: app,
        image,
        imagePullPolicy: "Never",
        volumeMounts: [
          { name: "state", mountPath: db ? data : state },
          ...scratch,
          ...(clientTls ? [{ name: tls, mountPath: tlsPath, readOnly: true }] : []),
          ...(claude ? [{ name: "claude", mountPath: programs, readOnly: true }] : []),
        ],
        securityContext: confined,
        // About 150 MB for the Reviewer and 180 MB for each review by Claude, with its helper.
        // Reviews do not queue, and ten at once were seen. The request keeps the cluster from
        // setting the whole limit aside.
        resources: claude
          ? { requests: { memory: "512Mi" }, limits: { memory: "2560Mi" } }
          : { limits: { memory: app === "ops" ? "1Gi" : "512Mi" } },
        ...container,
        env,
      },
    ],
  };
  new ApiObject(chart, app, {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: app, labels },
    spec: {
      replicas: target ? 0 : 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: pod },
    },
  });
}

export function synthesize(args: readonly string[]) {
  const { profile, namespace, images } = parseInputs(args);
  const app = new App();
  const scope = new Chart(app, "scope");
  new ApiObject(scope, "namespace", {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: namespace, labels: { "minsky.dev/profile": profile } },
  });
  const chart = new Chart(app, "staging", { namespace });
  network(chart);
  new ApiObject(chart, account, {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: { name: account },
    automountServiceAccountToken: false,
  });
  for (const name of ["db", "reviewer", "ops"] as const) workload(chart, name, images[name]);
  return { apiVersion: "v1", kind: "List", items: [...scope.toJson(), ...chart.toJson()] };
}
