import { expect, test } from "bun:test";
import { renderService } from "./service";
import {
  HEALTH,
  TRIAL_LABEL,
  TRIAL_SETTINGS,
  trial,
  trialJob,
  trialPod,
  trialProgram,
} from "./trial";

const COMMIT = "c".repeat(40);
const IMAGE = {
  reviewer: `ghcr.io/edobry/minsky-reviewer:main-20261222-203000-${COMMIT}`,
  ops: `ghcr.io/edobry/minsky:main-20261222-203000-${COMMIT}`,
};

const listen = (port = 0) => Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
/** A port that nothing listens on. */
function freePort() {
  const probe = listen();
  const { port } = probe;
  probe.stop(true);
  return port;
}
/** Stands in for a service: says that it started and answers on /health as given. */
const standIn = (port: number, health: object) => [
  ...[process.execPath, "-e"],
  `console.log("stand-in started");
   Bun.serve({hostname:"127.0.0.1",port:${port},fetch:()=>Response.json(${JSON.stringify(health)})})`,
];

/** Runs the Job's program as the pod would, with a stand-in for the service and the database. */
async function run(command: (port: number) => string[], database = true) {
  const db = database ? listen() : undefined;
  const port = freePort();
  const began = performance.now();
  const child = Bun.spawn(
    [process.execPath, "-e", trialProgram("minsky-reviewer", port, COMMIT, command(port), [1, 3])],
    {
      env: {
        ...process.env,
        MINSKY_PERSISTENCE_POSTGRES_URL: `postgres://u:p@127.0.0.1:${db?.port ?? freePort()}/d`,
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  db?.stop(true);
  const lines = `${out}${err}`.trim().split("\n");
  // Nothing of the stand-in may outlive the program.
  expect(() => listen(port).stop(true)).not.toThrow();
  return { code, lines, last: lines.at(-1), seconds: (performance.now() - began) / 1000 };
}

test("the trial ends well when the version answers with its name and its commit", async () => {
  const health = { service: "minsky-reviewer", commit: COMMIT, more: 1 };
  const { code, last } = await run((port) => standIn(port, health));
  expect(last).toBe(`Trial passed: minsky-reviewer answers at commit ${COMMIT}`);
  expect(code).toBe(0);
}, 20_000);

test.each([
  ["another commit", { service: "minsky-reviewer", commit: "d".repeat(40) }],
  ["another service", { service: "minsky-ops", commit: COMMIT }],
])(
  "the trial fails within its time when %s answers, and says what answered",
  async (_, health) => {
    const { code, last, seconds } = await run((port) => standIn(port, health));
    expect(last).toContain("Trial failed: /health did not name minsky-reviewer at commit");
    expect(last).toContain(`within 3 s. Last answer: ${JSON.stringify(health)}`);
    expect(code).toBe(1);
    expect(seconds).toBeLessThan(10);
  },
  20_000
);

test("the trial fails when nothing answers", async () => {
  const { code, last } = await run(() => [process.execPath, "-e", "await Bun.sleep(60000)"]);
  expect(last).toContain("within 3 s. Last answer: none");
  expect(code).toBe(1);
}, 20_000);

test("a version that ends by itself fails the trial at once", async () => {
  const crash = [process.execPath, "-e", 'console.log("no setting X");process.exit(7)'];
  const { code, lines, seconds } = await run(() => crash);
  expect(lines.slice(-2)).toEqual([
    "no setting X",
    "Trial failed: the version ended by itself with exit code 7",
  ]);
  expect(code).toBe(1);
  expect(seconds).toBeLessThan(2.5);
}, 20_000);

test("the version is not started before the database can be reached", async () => {
  const health = { service: "minsky-reviewer", commit: COMMIT };
  const { code, lines } = await run((port) => standIn(port, health), false);
  expect(lines).toEqual(["The database does not answer"]);
  expect(code).toBe(2);
}, 20_000);

test.each(["reviewer", "ops"] as const)("the printed trial of %s", (app) => {
  const manifest = renderService(app, IMAGE[app]);
  const { kind, items } = trial(app, manifest);
  expect(kind).toBe("List");
  expect(items.map((item) => [item.kind, item.metadata.name, item.metadata.namespace])).toEqual([
    ["NetworkPolicy", `${app}-trial`, "local-minsky"],
    ["NetworkPolicy", `${app}-trial-database`, "local-minsky"],
    ["Job", `${app}-trial`, "local-minsky"],
  ]);
  const job = trialJob(app, manifest);
  expect(items[2]).toEqual({ ...job, metadata: { ...job.metadata, namespace: "local-minsky" } });
  // Two tries of one minute for the rules and three for the answer, and 20 for the image.
  expect(job.spec).toMatchObject({ backoffLimit: 1, activeDeadlineSeconds: 1680 });
  const pod = trialPod(app, manifest);
  const [container] = job.spec.template.spec.containers;
  // The program's verdict ends the Job at once. Anything else gets the second try.
  expect(job.spec.podFailurePolicy.rules).toEqual([
    {
      action: "FailJob",
      onExitCodes: { containerName: container.name, operator: "In", values: [1] },
    },
  ]);
  // The pod of today's trial, and only its command is wrapped.
  expect(job.spec.template.metadata.labels).toEqual({ [TRIAL_LABEL]: app });
  expect(job.spec.template.spec).toEqual({ ...pod.spec, containers: [container] });
  expect(job.spec.template.spec.restartPolicy).toBe("Never");
  const live = manifest.spec.template.spec.containers[0];
  expect(live).toMatchObject({
    livenessProbe: { httpGet: { path: `/minsky-${app}/live`, port: HEALTH[app].port } },
    readinessProbe: {
      httpGet: { path: app === "ops" ? "/minsky-ops/ready" : "/ready", port: HEALTH[app].port },
    },
  });
  // The trial disables the scheduled jobs and skips both the probes and the Ops listener.
  expect(container).not.toHaveProperty("readinessProbe");
  expect(container).not.toHaveProperty("livenessProbe");
  expect(container).not.toHaveProperty("startupProbe");
  expect(container.env.some(({ name }) => name.startsWith("OPS_PROBE_"))).toBe(false);
  const [real] = pod.spec.containers;
  const { name, port } = HEALTH[app];
  expect(container).toEqual({
    ...real,
    command: ["bun", "-e", trialProgram(name, port, COMMIT, real.command)],
  });
  expect(container.command[2]).toContain(JSON.stringify(real.command));
  for (const [setting, value] of Object.entries(TRIAL_SETTINGS[app]))
    expect(container.env).toContainEqual({ name: setting, value });
});

test("an image whose tag names no commit has no trial", () => {
  const manifest = renderService("ops", "ghcr.io/edobry/minsky:main-1");
  expect(() => trial("ops", manifest)).toThrow("does not end with a commit");
});

test("service.ts prints the trial and the Deployment apart, the Deployment without replicas", async () => {
  const print = async (...more: string[]) => {
    const argv = ["service.ts", "--service", "ops", "--image", IMAGE.ops, ...more];
    const child = Bun.spawn([process.execPath, ...argv], { cwd: import.meta.dir, stdout: "pipe" });
    return JSON.parse(await new Response(child.stdout).text());
  };
  const [deployment, trialList] = await Promise.all([print(), print("--trial")]);
  expect(deployment.kind).toBe("Deployment");
  expect("replicas" in deployment.spec).toBe(false);
  expect(trialList).toEqual(
    JSON.parse(JSON.stringify(trial("ops", renderService("ops", IMAGE.ops))))
  );
}, 20_000);
