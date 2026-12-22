import { expect, test } from "bun:test";
import sqlText from "./protected.sql" with { type: "text" };
import { migration } from "./migration";
const ns = "local-minsky";
const args = [
  "--profile",
  ns,
  "--namespace",
  ns,
  "--mode",
  "prepare",
  "--db-image",
  "pg:seventeen",
  "--reviewer-image",
  "reviewer:verified",
  "--ops-image",
  "ops:verified",
];
const appRule = "hostssl minsky +minsky_clients all scram-sha-256 clientcert=verify-full";
const route = ["--profile", ns, "--namespace", ns, "--mode", "route", "--gateway", "192.168.49.1"];
const render = () => migration(args).items;
function get(kind: string, name: string) {
  const item = render().find((x) => x.kind === kind && x.metadata.name === name);
  if (!item) throw Error(`Missing ${kind} ${name}`);
  return item;
}
test("preparation and publishing are disjoint strict operations", () => {
  for (const input of [args, route]) {
    for (let i = 0; i < input.length; i += 2) {
      expect(() => migration(input.toSpliced(i, 2))).toThrow();
      expect(() => migration([...input, ...input.slice(i, i + 2)])).toThrow();
    }
    for (const value of ["minsky-handoff", "default", "minsky-pg-lab"])
      expect(() => migration(input.with(1, value))).toThrow();
  }
  for (const address of [
    "127.0.0.1",
    "8.8.8.8",
    "172.32.0.1",
    "192.168.0.1/24",
    "192.168.000.1",
    "10.1.2.999",
    "10.1.2.3\n",
  ])
    expect(() => migration(route.with(-1, address))).toThrow();
  expect(() => migration(args.with(-1, "docker.io/library/pg:seventeen"))).toThrow();
  expect(() => migration(args.with(-1, "ops:latest"))).toThrow();
  expect(() => migration([...args, "--gateway", "10.1.2.3"])).toThrow();
  expect(render()).toEqual(render());
  expect(JSON.stringify(render())).not.toMatch(
    /NodePort|trialdb|CLIENT_PASSWORD|POSTGRES_PASSWORD|hostPath|hostNetwork/
  );
  for (const x of render())
    expect(x.kind === "Namespace" ? x.metadata.name : x.metadata.namespace).toBe(ns);
});
test.each([
  ["mac-route", "postgres", { name: "sql", port: 5432, targetPort: 5432, nodePort: 31497 }],
  ["reviewer-route", "reviewer", { name: "http", port: 3000, targetPort: 3000, nodePort: 31498 }],
])("%s lets only the Mac's gateway reach %s, on one node port", (name, app, ports) => {
  const items = migration(route).items.filter((x) => x.metadata.name === name);
  expect(migration(route).items).toHaveLength(4);
  expect(items).toHaveLength(2);
  expect(items.find((x) => x.kind === "NetworkPolicy")?.spec).toEqual({
    podSelector: { matchLabels: { app } },
    policyTypes: ["Ingress"],
    ingress: [
      {
        from: [{ ipBlock: { cidr: "192.168.49.1/32" } }],
        ports: [{ protocol: "TCP", port: ports.port }],
      },
    ],
  });
  expect(items.find((x) => x.kind === "Service")?.spec).toEqual({
    selector: { app },
    type: "NodePort",
    externalTrafficPolicy: "Local",
    ports: [ports],
  });
});
test("database never bootstraps an empty disk and requires verified certificates plus SCRAM", () => {
  const db = get("StatefulSet", "postgres").spec;
  expect(db.replicas).toBe(0);
  expect(db.template.spec.securityContext.runAsUser).toBe(999);
  const c = db.template.spec.containers[0];
  expect(c.command[0]).toBe("postgres");
  expect(c.args).toContain("ssl_ca_file=/tls/ca.crt");
  expect(c.args).toContain("ssl=on");
  expect(c.args).toContain("wal_level=replica");
  expect(c.readinessProbe.exec.command.join(" ")).toContain("NOT pg_is_in_recovery()");
  expect(get("PersistentVolumeClaim", "postgres-data").spec.resources.requests.storage).toBe(
    "64Gi"
  );
  expect(get("ConfigMap", "pg-config").data["pg_hba.conf"].trim().split("\n")).toEqual([
    "local all postgres peer",
    "hostssl replication minsky_backup all scram-sha-256 clientcert=verify-full",
    "hostssl postgres minsky_backup all scram-sha-256 clientcert=verify-full",
    appRule,
    "host all all all reject",
  ]);
});
test("the installed database never waits for its backup and caps what it keeps for it", () => {
  const { args: settings } = get("StatefulSet", "postgres").spec.template.spec.containers[0];

  expect(settings).toContain("max_slot_wal_keep_size=8GB");
  expect(settings).toContain("archive_timeout=300");
  expect(JSON.stringify(render())).not.toMatch(/synchronous_standby_names|gate\.sh/);
});
test("guarded pod clients get isolated TLS material and only in-cluster database endpoints", () => {
  for (const role of ["ops", "reviewer"]) {
    const obj = get("Deployment", role).spec;
    expect(obj.replicas).toBe(0);
    const pod = obj.template.spec,
      c = pod.containers[0];
    expect(c.command.join(" ")).toContain("postgres.local-minsky.svc.cluster.local");
    expect(c.env).toContainEqual({
      name: "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR",
      value: "/run/db-tls",
    });
    expect(c.volumeMounts).toContainEqual({
      name: "db-tls",
      mountPath: "/run/db-tls",
      readOnly: true,
    });
    expect(pod.volumes.find((v: { name: string }) => v.name === "db-tls").secret).toMatchObject({
      secretName: `${role}-db-tls`,
      defaultMode: 0o440,
    });
    expect(pod.securityContext).toMatchObject({
      fsGroup: 10001,
      fsGroupChangePolicy: "OnRootMismatch",
    });
    const rules = get("CiliumNetworkPolicy", `${role}-egress`).spec.egress;
    expect(rules[1]).toEqual({
      toEndpoints: [{ matchLabels: { app: "postgres" } }],
      toPorts: [{ ports: [{ port: "5432", protocol: "TCP" }] }],
    });
    expect(rules[0].toPorts[0].rules.dns[0].matchName).toBe(
      "postgres.local-minsky.svc.cluster.local"
    );
    expect(rules).toHaveLength(role === "ops" ? 2 : 6);
  }
});

test("only the local Reviewer checks migrations without DDL", () => {
  for (const role of ["ops", "reviewer"]) {
    const env = get("Deployment", role).spec.template.spec.containers[0].env;
    expect(
      env.filter((entry: { name: string }) => entry.name === "MINSKY_REVIEWER_MIGRATIONS")
    ).toEqual(role === "reviewer" ? [{ name: "MINSKY_REVIEWER_MIGRATIONS", value: "verify" }] : []);
    expect(env.some((entry: { name: string }) => entry.name === "MINSKY_AUTO_MIGRATE")).toBe(false);
  }
});

test("keep kubelet group changes off the PGDATA claim and isolate the server TLS key", () => {
  const pod = get("StatefulSet", "postgres").spec.template.spec;
  expect(pod.securityContext).not.toHaveProperty("fsGroup");
  const [init] = pod.initContainers;
  expect(init.volumeMounts).toEqual([
    { name: "input", mountPath: "/input", readOnly: true },
    { name: "tls", mountPath: "/tls" },
  ]);
  expect(init.command.join(" ")).toContain("umask 077");
  expect(init.securityContext.allowPrivilegeEscalation).toBe(false);
  expect(pod.volumes).toContainEqual({ name: "tls", emptyDir: { medium: "Memory" } });
  const mounts = pod.containers[0].volumeMounts;
  expect(mounts).toContainEqual({ name: "tls", mountPath: "/tls", readOnly: true });
  expect(mounts.some((m: { name: string }) => m.name === "input")).toBe(false);
});
for (const operation of ["link", "reconnect", "enroll", "verify", "revoke"]) {
  test(`isolated local ${operation} template cannot start a server or access app secrets`, () => {
    const cli = [
      "--profile",
      ns,
      "--namespace",
      ns,
      "--mode",
      "subscription",
      "--operation",
      operation,
      "--reviewer-image",
      "reviewer:verified",
    ];
    const items = migration(cli).items;
    expect(items.map((r) => r.kind)).toEqual(["CiliumNetworkPolicy", "PodTemplate"]);
    const [policy, template] = items;
    expect(items.map((i) => i.metadata.namespace)).toEqual([ns, ns]);
    expect(template.template.metadata.labels).toEqual({ app: `subscription-${operation}` });
    expect(policy.spec.endpointSelector.matchLabels).toEqual(template.template.metadata.labels);
    expect(
      policy.spec.egress[0].toPorts[0].rules.dns.map((r: { matchName: string }) => r.matchName)
    ).toEqual(operation === "verify" ? ["auth.openai.com", "api.openai.com"] : ["auth.openai.com"]);
    expect(template.template.spec.volumes[0].persistentVolumeClaim.claimName).toBe(
      "reviewer-state"
    );
    expect(template.template.spec.containers[0].command.at(-1)).toBe(operation);
    if (operation === "link" || operation === "reconnect") {
      const env = template.template.spec.containers[0].env.map((e: { name: string }) => e.name);
      expect(env).toHaveLength(6);
      expect(env).not.toContain("REVIEWER_EXPECTED_SUBJECT");
      expect(policy.spec.egress).toHaveLength(2);
    }
    expect(JSON.stringify(items)).not.toMatch(/secret|github|PERSISTENCE|db-tls|envFrom|API_KEY/i);
    for (const bad of [
      cli.with(7, "start"),
      cli.with(9, "pg:latest"),
      cli.with(3, "minsky-handoff"),
      [...cli, "--grant", "x"],
    ])
      expect(() => migration(bad)).toThrow();
  });
}

const guarded = [...args, "--admission", "protected"];

test("supervision starts closed with an independent expiry and fresh receiver checks", () => {
  const items = migration([...args, "--admission", "supervised"]).items;
  const gate = items.find((i) => i.metadata.name === "pg-config").data;
  const script = gate["gate.sh"];
  expect(Bun.spawnSync(["sh", "-n", "-c", script]).exitCode).toBe(0);
  expect(script).toContain("synchronous_standby_names=minsky_receiver");
  expect(script).toContain("/proc/uptime");
  expect(script).toContain('df -Pk "$D"');
  expect(script).toContain("20971520");
  expect(script).toContain("kill -QUIT");
  expect(gate["receiver.sql"]).toContain("tls.client_dn='/CN=minsky_backup'");
  expect(script).toContain('until [ "$(receiver_id "$floor")" = "$id" ]; do');
  expect(script).toContain("pg_create_restore_point('lease_$point')");
  expect(script).toContain('mkdir "$L/busy"');
  expect(script).toContain("trap ': > \"$L/stop\"' EXIT");
  expect(script).toContain(appRule);
  for (const clause of [
    "minsky_backup",
    "minsky_receiver",
    "s.active_pid=r.pid",
    "tls.client_dn",
    "r.flush_lsn",
    "r.sync_state='sync'",
    "pg_control_system()",
    "pg_postmaster_start_time()",
  ])
    expect(gate["receiver.sql"]).toContain(clause);
  expect(
    items.filter((i) => ["StatefulSet", "Deployment"].includes(i.kind)).map((i) => i.spec.replicas)
  ).toEqual([0, 0, 0]);
});

test("pod watchdog refuses stale, replayed and discontinuous renewals", () => {
  const items = migration([...args, "--admission", "supervised"]).items;
  const script: string = items.find((i) => i.metadata.name === "pg-config").data["gate.sh"];
  const functions = script.slice(0, script.lastIndexOf('case "$1" in'));
  const policy = Bun.spawnSync(["sh", "-c", `${functions}\nopen_policy`, "sh", "test"]);
  expect(policy.exitCode).toBe(0);
  expect(policy.stdout.toString().trim().split("\n")).toEqual([
    "local all postgres peer",
    "hostssl replication minsky_backup all scram-sha-256 clientcert=verify-full",
    appRule,
    "host all all all reject",
  ]);
  const check = (params: string) =>
    Bun.spawnSync(["sh", "-c", `${functions}\nvalid_lease ${params}`, "sh", "test"]).exitCode;
  // now, previous expiry, previous nonce, proposed expiry, parent nonce, proposed nonce
  expect(check("10 0 cold 22 cold first")).toBe(0);
  expect(check("12 22 first 24 first next")).toBe(0);
  // In flight since t=10. The proposed lease remains valid to t=22 but
  // neither a late initial reload nor a delayed renewal can use that tail.
  expect(check("16 0 cold 22 cold first")).toBe(0);
  expect(check("17 0 cold 22 cold first")).not.toBe(0);
  expect(check("17 19 first 22 first next")).not.toBe(0);
  expect(check("14 15 first 22 first next")).toBe(0);
  expect(check("15 15 first 22 first next")).not.toBe(0);
  for (const invalid of [
    "22 22 first 34 first next",
    "12 22 first 25 first next",
    "12 22 first 24 cold next",
    "12 22 first 24 first first",
    "12 0 cold 12 cold next",
    "12 22 first 21 first next",
  ])
    expect(check(invalid)).not.toBe(0);
});
const renderGuarded = () => migration(guarded).items;
function guardedGet(kind: string, name: string) {
  const item = renderGuarded().find((x) => x.kind === kind && x.metadata.name === name);
  if (!item) throw Error(`Missing ${kind} ${name}`);
  return item;
}

test("protected rendering is an exact opt-in and leaves every other mode unchanged", () => {
  for (const bad of [
    [...args, "--admission", "open"],
    [...args, "--admission"],
    [...guarded, "--admission", "protected"],
    [...route, "--admission", "protected"],
  ])
    expect(() => migration(bad)).toThrow();
  const plain = render().filter((x) => x.kind !== "StatefulSet" && x.metadata.name !== "pg-config");
  const strict = renderGuarded().filter(
    (x) => x.kind !== "StatefulSet" && x.metadata.name !== "pg-config"
  );
  const sync = { name: "MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT", value: "true" };
  for (const item of strict.filter((x) => x.kind === "Deployment")) {
    const env = item.spec.template.spec.containers[0].env;
    expect(env.pop()).toEqual(sync);
  }
  expect(strict.filter((x) => x.kind === "Deployment")).toHaveLength(2);
  expect(strict).toEqual(plain);
  expect(get("ConfigMap", "pg-config").data["pg_hba.conf"]).toContain("+minsky_clients");
});

test("protected server starts only through the gate with volatile closed HBA", () => {
  const map = guardedGet("ConfigMap", "pg-config").data;
  expect(Object.keys(map).sort()).toEqual(["gate.sh", "guard-check.sql"]);
  const pod = guardedGet("StatefulSet", "postgres").spec.template.spec;
  const c = pod.containers[0];
  expect(c.command).toEqual(["/bin/sh", "/config/gate.sh", "start"]);
  expect(c.args).toBeUndefined();
  expect(c.readinessProbe.exec.command).toEqual(["/bin/sh", "/config/gate.sh", "ready"]);
  expect(pod.volumes).toContainEqual({ name: "gate", emptyDir: { medium: "Memory" } });
  expect(c.volumeMounts).toContainEqual({ name: "gate", mountPath: "/gate" });
  const script: string = map["gate.sh"];
  expect(script).toContain("-c 'hba_file=/gate/private/pg_hba.conf'");
  expect(script).not.toContain("/config/pg_hba.conf");
  expect(script).not.toMatch(/initdb/);
  expect(script.indexOf("rm -f")).toBeLessThan(script.indexOf("exec postgres"));
  for (const refusal of [
    "not a private directory",
    "data directory mode",
    "not PostgreSQL 17",
    "missing TLS input",
    "recovery or standby state",
    "unsafe",
  ])
    expect(script).toContain(refusal);
  expect(Bun.spawnSync(["sh", "-n", "-c", script]).exitCode).toBe(0);
});

test("gate closed HBA keeps only maintenance and authenticated backup access", () => {
  const script: string = guardedGet("ConfigMap", "pg-config").data["gate.sh"];
  const closed = script.slice(script.indexOf("hba() {"), script.indexOf("sane"));
  expect(closed).toContain("'local all postgres peer'");
  expect(closed).toContain(
    "'hostssl replication minsky_backup all scram-sha-256 clientcert=verify-full'"
  );
  expect(script).not.toContain("minsky_clients");
  expect(script).not.toContain("admit");
  expect(closed).toContain("'host all all all reject'");
  expect(script).not.toContain("trust");
});

test("login guard SQL, pinned body and readiness check agree and detect drift", () => {
  const body = /\$guard\$([\s\S]*?)\$guard\$/.exec(sqlText)?.[1] ?? "";
  expect(body).toContain("current_setting('synchronous_commit') <> 'on'");
  expect(body).toContain("session_user <> 'postgres'");
  expect(sqlText).toContain("ENABLE ALWAYS");
  expect(sqlText).toContain("SET search_path = pg_catalog, pg_temp");
  expect(sqlText).toContain("REVOKE ALL ON SCHEMA minsky_guard FROM PUBLIC");
  expect(sqlText).toContain("ALTER DATABASE minsky SET synchronous_commit = on");
  const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const check: string = guardedGet("ConfigMap", "pg-config").data["guard-check.sql"];
  expect(check).toContain(`encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='${hash}'`);
  for (const clause of [
    "e.evtenabled='A'",
    "NOT p.prosecdef",
    "current_setting('event_triggers')='on'",
    "'search_path=pg_catalog, pg_temp'",
    "n.nspowner=e.evtowner",
    "p.proowner=e.evtowner",
    "rolname='minsky_clients' AND NOT rolcanlogin",
    "pg_db_role_setting",
    "pg_hba_file_rules WHERE error IS NOT NULL",
    "hba_file')='/gate/private/pg_hba.conf'",
  ])
    expect(check).toContain(clause);
});

test("protected startup pins the checked directory and refuses either signal symlink", () => {
  const script: string = guardedGet("ConfigMap", "pg-config").data["gate.sh"];
  expect(script).toContain('exec postgres -D "$D" -c "data_directory=$D"');
  for (const signal of ["recovery", "standby"]) {
    expect(script).toContain(`[ -L "$D/${signal}.signal" ]`);
  }
});

test("closed readiness compares the exact generated policy before checking SQL", () => {
  const script: string = guardedGet("ConfigMap", "pg-config").data["gate.sh"];
  const ready = script.slice(script.indexOf("ready() {"));
  expect(ready).toContain('hba | cmp -s - "$H" || refuse');
  expect(ready.indexOf("cmp -s")).toBeLessThan(ready.indexOf("psqlx"));
});
