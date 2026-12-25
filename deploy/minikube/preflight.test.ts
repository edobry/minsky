import { expect, test } from "bun:test";
import { handoff } from "./handoff";
import { admit, guardedCommand, validatorProgram, waitProgram } from "./preflight";

const db = "db.example.test";
const dsn = "postgres://synthetic:fake@db.example.test:6543/example?sslmode=verify-full";
const started = "2026-01-01T00:00:00.000Z";
const settled = { lastStartedAt: started, lastRunAt: started, lastErrorAt: null, startedByPid: 1 };
const schedule = (record: unknown) => ({ "package-lifecycle": record });
const grant = {
  scope: "chatgpt.tokens.use.direct",
  expiresAtMs: 1800000000000,
  accessToken: "synthetic",
  hostId: "fixture",
  refreshToken: "synthetic",
  clientId: "fixture",
};
function valid(data: unknown, app: "reviewer" | "ops" = "ops", url = dsn) {
  return admit(app, db, 6543, url, data);
}

test("only a single completed transferred schedule may boot", () => {
  expect(valid(schedule(settled))).toBe(true);
  for (const record of [
    null,
    {},
    [],
    { ...settled, lastRunAt: null },
    { ...settled, lastStartedAt: null },
    { ...settled, lastRunAt: "invalid" },
    { ...settled, lastRunAt: "2025-12-31T00:00:00.000Z" },
    { ...settled, lastErrorAt: started },
  ])
    expect(valid(schedule(record))).toBe(false);
  for (const data of [null, [], {}, { ...schedule(settled), native: settled }])
    expect(valid(data)).toBe(false);
});
test("Reviewer needs a refreshable grant and cannot accept the Ops record", () => {
  expect(valid(grant, "reviewer")).toBe(true);
  for (const data of [
    null,
    {},
    schedule(settled),
    { ...grant, refreshToken: "" },
    { ...grant, clientId: null },
    { ...grant, clientId: "dynamic_agent_client" },
    { ...grant, accessToken: undefined },
    { ...grant, scope: "wrong" },
    { ...grant, expiresAtMs: null },
  ])
    expect(valid(data, "reviewer")).toBe(false);
});
test("reject mismatched URL, multiple hosts, TLS downgrades and extra options", () => {
  for (const url of [
    "",
    dsn.replace(db, "db2.example.test"),
    dsn.replace("6543", "5432"),
    dsn.replace(db, `host.test,${db}`),
    dsn.replace("verify-full", "prefer"),
    `${dsn}&sslmode=disable`,
    `${dsn}&host=x`,
    dsn.replace("postgres:", "http:"),
    dsn.replace("synthetic:fake@", ""),
  ]) {
    expect(valid(schedule(settled), "ops", url)).toBe(false);
    expect(valid(grant, "reviewer", url)).toBe(false);
  }
});

function emitted(role: "reviewer" | "ops"): string[] {
  const args =
    "--mode inactive --profile minsky-handoff --namespace minsky-handoff --egress cilium --db-host db.example.test --db-port 6543 --db-tls verify-full --ops-image ops:fixture --reviewer-image reviewer:fixture".split(
      " "
    );
  const deployment = handoff(args).items.find(
    (i) => i.kind === "Deployment" && i.metadata.name === role
  );
  if (!deployment) throw new Error("Missing deployment");
  return deployment.spec.template.spec.containers[0].command;
}

// The first transfer is done. Ops now runs two jobs, and its file holds a record for each.
test("the Ops command checks the address, waits for the database, and execs on any schedule", () => {
  const command = emitted("ops");
  expect(guardedCommand("ops", { host: db, port: 6543 }, command.slice(4))).toEqual(command);
  expect(command[3]).toStartWith(`\n import {connect} from "node:net";${waitProgram()}`);
  expect(command[2]).not.toContain("OPS_REQUIRED_STATE_SHA256");
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const script = command[2]?.replace(`${db} 6543`, `127.0.0.1 ${listener.port}`) ?? "";
  const payload = 'process.exit(Bun.argv.at(-1)==="last argument"?42:9)';
  const shell = [...command.slice(0, 2), script, command[3] ?? ""];
  // The stand-in database only has to accept, which it does while this call blocks.
  const start = (url: string) =>
    Bun.spawnSync({
      cmd: [...shell, process.execPath, "-e", payload, "last argument"],
      env: { PATH: process.env.PATH, MINSKY_PERSISTENCE_POSTGRES_URL: url },
      timeout: 10000,
    }).exitCode;
  const local = dsn.replace(db, "127.0.0.1").replace("6543", String(listener.port));
  expect(start(local)).toBe(42);
  for (const url of ["", local.replace("verify-full", "disable"), dsn]) expect(start(url)).toBe(1);
  listener.stop(true);
});

// Exercise the emitted shell, serialized Bun validator and exec.
// Inject only the two file reads in the child. No test touches a grant or PVC.
for (const role of ["reviewer"] as const)
  test(`the emitted ${role} command only execs for a valid private snapshot and DSN`, () => {
    const command = emitted(role);
    const raw = `${JSON.stringify(grant)}\n`;
    const fixture = `
   const readFileSync=()=>process.env.FIXTURE;
   const lstatSync=path=>{
    const fault=process.env.FAULT;
    const directory=!path.endsWith(".json");
    if(!directory&&fault==="missing")throw Error("missing");
    return {isDirectory:()=>directory&&fault!=="linked-parent",isFile:()=>!directory&&fault!=="symlink",
      uid:fault==="owner"?0:10001,nlink:1,mode:fault==="mode"?0o777:directory?0o700:0o600};
   };
  `;
    const database = { host: db, port: 6543 };
    const launch = command.slice(4);
    expect(guardedCommand(role, database, launch)).toEqual(command);
    const body = validatorProgram();
    expect(command[3]).toBe(
      `\n import {connect} from "node:net";\n import {lstatSync,readFileSync} from "node:fs";${waitProgram()}${body}`
    );
    const program = `${fixture}${body}`;
    expect(program).not.toBe(command[3]);
    const payload = 'process.exit(Bun.argv.at(-1)==="last argument"?42:9)';
    for (const fault of [
      "none",
      "missing",
      "mode",
      "symlink",
      "linked-parent",
      "owner",
      "dsn",
      "empty",
    ]) {
      const run = Bun.spawnSync({
        cmd: [...command.slice(0, 3), program, process.execPath, "-e", payload, "last argument"],
        env: {
          PATH: process.env.PATH,
          FAULT: fault,
          FIXTURE: fault === "empty" ? "{}" : raw,
          MINSKY_PERSISTENCE_POSTGRES_URL:
            fault === "dsn" ? dsn.replace("verify-full", "disable") : dsn,
        },
        timeout: 10000,
      });
      expect(run.exitCode).toBe(fault === "none" ? 42 : 1);
    }
  });

test("a pod waits for its database, and gives up when it never comes", async () => {
  const program = (seconds: number) => `import {connect} from "node:net";${waitProgram(seconds)}`;
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  const start = (seconds: number) =>
    Bun.spawn([process.execPath, "-e", program(seconds), "127.0.0.1", String(port)], {
      stderr: "pipe",
    });

  const early = start(60);
  await Bun.sleep(700);
  expect(early.exitCode).toBeNull();
  const database = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
  expect(await early.exited).toBe(0);
  database.stop(true);

  const never = start(0);
  expect(await never.exited).toBe(1);
  expect(await new Response(never.stderr).text()).toContain("The database does not answer");
});
