import { expect, test } from "bun:test";
import { synthesize } from "./chart";
import { handoff } from "./handoff";

const target = "minsky-handoff";
const args =
  "--mode inactive --profile minsky-handoff --namespace minsky-handoff --egress cilium --db-host db.example.test --db-port 6543 --db-tls verify-full --ops-image ops:fixture --reviewer-image reviewer:fixture".split(
    " "
  );
const render = () => handoff(args);
const apps = ["ops", "reviewer"] as const;

test("handoff is deterministic, inactive and free of lab fixtures or credential contents", () => {
  const list = render();
  expect(list).toEqual(render());
  expect(list.items.map((x) => x.kind).sort()).toEqual(
    [
      "Namespace",
      "ServiceAccount",
      "NetworkPolicy",
      "CiliumNetworkPolicy",
      "CiliumNetworkPolicy",
      ...Array(3).fill("PersistentVolumeClaim"),
      "Deployment",
      "Deployment",
    ].sort()
  );
  for (const resource of list.items) {
    expect(
      resource.kind === "Namespace" ? resource.metadata.name : resource.metadata.namespace
    ).toBe(target);
    if (resource.kind === "ServiceAccount")
      expect(resource.automountServiceAccountToken).toBe(false);
  }
  expect(JSON.stringify(list)).not.toMatch(
    /hostPath|pgvector|postgres:\/\/|lab-|MINSKY_REVIEWER_OPENAI_API_KEY|refreshToken":"/
  );
});

test("neither staging target may reuse the reserved handoff name", () => {
  for (const flag of ["--namespace", "--profile"]) {
    const stage = [
      "--mode",
      "staging",
      "--loop",
      "package-lifecycle",
      "--profile",
      "minsky-lab",
      "--namespace",
      "minsky-lab",
      "--db-image",
      "db:test",
      "--ops-image",
      "ops:test",
      "--reviewer-image",
      "reviewer:test",
    ];
    stage[stage.indexOf(flag) + 1] = target;
    expect(() => synthesize(stage)).toThrow();
  }
});

test("reject implicit activation, malformed endpoints, unsupported TLS and ambiguous inputs", () => {
  for (let i = 0; i < args.length; i += 2) {
    expect(() => handoff(args.toSpliced(i, 2))).toThrow();
    expect(() => handoff([...args, ...args.slice(i, i + 2)])).toThrow();
  }
  for (const [flag, value] of [
    ["--mode", "active"],
    ["--profile", "default"],
    ["--namespace", "minsky-lab"],
    ["--egress", "calico"],
    ["--db-tls", "require"],
    ["--db-port", "0"],
    ["--db-port", "443"],
    ["--db-port", "65536"],
    ["--db-port", "6543x"],
    ["--db-host", "*.test"],
    ["--db-host", "10.1.2.3"],
    ["--db-host", "localhost"],
    ["--db-host", "foo.cluster.local"],
    ["--db-host", "db.test:5432"],
    ["--db-host", "db..test"],
    ["--db-host", "api.github.com"],
    ["--ops-image", "docker.io/library/reviewer:fixture"],
    ["--reviewer-image", "x:latest"],
    ["--db-host", "postgres://hidden@db.test"],
    ["--db-host", "db.test\n"],
  ])
    expect(() => handoff(args.with(args.indexOf(flag) + 1, value))).toThrow("Invalid handoff");
  expect(() => handoff([...args, "--replicas", "1"])).toThrow();
});

for (const app of apps)
  test(`${app} has only its own inactive workload, state, Secret keys and deadlines`, () => {
    const list = render().items;
    const workload = list.find((r) => r.kind === "Deployment" && r.metadata.name === app);
    if (!workload) throw new Error("Missing workload");
    const deploy = workload.spec;
    const pod = deploy.template.spec;
    const [container] = pod.containers;
    const reviewer = app === "reviewer";
    expect([
      deploy.replicas,
      deploy.strategy.type,
      pod.automountServiceAccountToken,
      pod.securityContext.runAsUser,
      pod.containers.length,
    ]).toEqual([0, "Recreate", false, 10001, 1]);
    expect(pod.securityContext.fsGroup).toBeUndefined();
    expect(pod.dnsConfig).toEqual({ options: [{ name: "ndots", value: "1" }] });
    expect(pod.serviceAccountName).toBe("handoff");
    expect(pod.terminationGracePeriodSeconds).toBe(reviewer ? 2100 : 120);
    expect(pod.volumes).toEqual([
      { name: "state", persistentVolumeClaim: { claimName: `${app}-state` } },
      { name: "tmp", emptyDir: {} },
      ...(reviewer
        ? [{ name: "claude", persistentVolumeClaim: { claimName: "reviewer-claude" } }]
        : []),
    ]);
    expect(container.volumeMounts).toContainEqual({ name: "state", mountPath: "/state" });
    expect(container.command.slice(0, 2)).toEqual(["/bin/sh", "-ec"]);
    expect(container.command[2]).toContain('exec "$@"');
    expect(container.command[2]).toContain("db.example.test");
    expect(container.command.slice(4, 6)).toEqual(["bun", "run"]);
    const vars = new Map<string, string>();
    const keys: string[] = [];
    const addresses = [];
    for (const entry of container.env) {
      // Only the Ops listener reads the pod IP from Kubernetes. All other references are Secrets.
      if (entry.name === "OPS_PROBE_POD_IP") {
        addresses.push(entry);
        continue;
      }
      if (entry.valueFrom) {
        // Without Claude's token the pod starts and reviews with ChatGPT. Nothing else may miss.
        const optional = entry.name === "CLAUDE_CODE_OAUTH_TOKEN" ? { optional: true } : {};
        expect(entry.valueFrom).toEqual({
          secretKeyRef: { name: `${app}-env`, key: entry.name, ...optional },
        });
        keys.push(entry.name);
      } else vars.set(entry.name, entry.value);
    }
    const address = {
      name: "OPS_PROBE_POD_IP",
      valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "status.podIP" } },
    };
    expect(addresses).toEqual(reviewer ? [] : [address]);
    const expected = ["MINSKY_PERSISTENCE_POSTGRES_URL"];
    if (reviewer) {
      expected.push(
        ...["APP_ID", "INSTALLATION_ID", "PRIVATE_KEY", "WEBHOOK_SECRET"].map(
          (k) => `MINSKY_REVIEWER_${k}`
        ),
        "CLAUDE_CODE_OAUTH_TOKEN",
        "REVIEWER_RETRIGGER_TOKEN",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID"
      );
      expect(Object.fromEntries(vars)).toMatchObject({
        REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true",
        REVIEWER_PROVIDER: "openai",
        REVIEWER_OPENAI_AUTH: "subscription",
        REVIEWER_ROUTE_BY_AUTHOR: "true",
        REVIEWER_ANTHROPIC_AUTH: "subscription",
        XDG_CONFIG_HOME: "/state",
        REVIEWER_STOP_LIMIT_SECONDS: "2080",
      });
      expect(container.command.at(-1)).toBe("services/reviewer/src/server.ts");
    } else {
      expect(Object.fromEntries(vars)).toMatchObject({
        OPS_EXCLUSIVE_STATE: "true",
        OPS_DRAIN_TIMEOUT_MS: "90000",
        PACKAGE_LIFECYCLE_EXECUTE: "false",
        PACKAGE_LIFECYCLE_ENABLED: "true",
        PACKAGE_LIFECYCLE_INTERVAL_MS: "900000",
        ADOPTION_SWEEPER_ENABLED: "false",
      });
      expect(container.command.slice(-5)).toEqual([
        "--local-daemon",
        "--port",
        "48767",
        "--state-file",
        "/state/ops/loops.json",
      ]);
    }
    expect(keys.sort()).toEqual(expected.sort());
  });

test("the container that fetches claude sees no secret and no sign-in, and cannot stop the pod", () => {
  const find = (name: string) =>
    render().items.find((r) => r.kind === "Deployment" && r.metadata.name === name)?.spec.template
      .spec;
  expect(find("ops").initContainers).toBeUndefined();
  const pod = find("reviewer");
  const [reviewer] = pod.containers;
  expect(pod.initContainers).toHaveLength(1);
  const [fetcher] = pod.initContainers;
  expect(fetcher.image).toBe(reviewer.image);
  expect(fetcher.env).toEqual([{ name: "HOME", value: "/tmp" }]);
  expect(fetcher.envFrom).toBeUndefined();
  // It waits for every service it or a review needs, its own download included.
  expect(fetcher.command.slice(-6)).toEqual([
    "/opt/claude",
    "downloads.claude.ai",
    "api.github.com",
    "api.openai.com",
    "auth.openai.com",
    "api.anthropic.com",
  ]);
  expect(fetcher.securityContext).toEqual(reviewer.securityContext);
  expect(fetcher.volumeMounts).toEqual([
    { name: "claude", mountPath: "/opt/claude" },
    { name: "tmp", mountPath: "/tmp" },
  ]);
  // The Reviewer runs the program but cannot change it.
  expect(reviewer.volumeMounts).toContainEqual({
    name: "claude",
    mountPath: "/opt/claude",
    readOnly: true,
  });
  // Ten reviews at once were seen on the live Reviewer. Each runs a claude of its own.
  expect(reviewer.resources).toEqual({
    requests: { memory: "512Mi" },
    limits: { memory: "2560Mi" },
  });
  const path = reviewer.env.find((entry: { name: string }) => entry.name === "PATH").value;
  expect(path.split(":").at(-1)).toBe("/opt/claude");
});
