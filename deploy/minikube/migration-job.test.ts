import { expect, test } from "bun:test";
import { MIGRATION_LABEL, migrationJob, migrationStep } from "./migration-job";
import { renderService } from "./service";
import { trial } from "./trial";

const COMMIT = "0123456789ab".padEnd(40, "c");
const IMAGE = {
  reviewer: `ghcr.io/edobry/minsky-reviewer:main-20261224-053325-${COMMIT}`,
  ops: `ghcr.io/edobry/minsky:main-20261224-053325-${COMMIT}`,
};
const jobOf = (app: "reviewer" | "ops", image = IMAGE[app]) =>
  migrationJob(app, renderService(app, image));

test.each([
  ["reviewer", ["bun", "run", "services/reviewer/scripts/migrate.ts"]],
  ["ops", ["bun", "run", "dist/minsky.js", "persistence", "migrate", "--execute"]],
] as const)("the printed step of %s runs its image's migrate command", (app, command) => {
  const { items } = migrationStep(app, renderService(app, IMAGE[app]));
  expect(items.map(({ kind, metadata }) => ({ kind, ...metadata }))).toMatchObject([
    { kind: "NetworkPolicy", name: `${app}-migrate`, namespace: "local-minsky" },
    { kind: "NetworkPolicy", name: `${app}-migrate-database`, namespace: "local-minsky" },
    { kind: "Job", name: `${app}-migrate-0123456789ab`, namespace: "local-minsky" },
  ]);
  const [container] = jobOf(app).spec.template.spec.containers;
  expect(container.image).toBe(IMAGE[app]);
  expect(container.imagePullPolicy).toBe("IfNotPresent");
  expect(container.command.slice(-command.length)).toEqual([...command]);
});

test.each(["reviewer", "ops"] as const)("the Job of %s has one login and no way out", (app) => {
  const { metadata, spec } = jobOf(app).spec.template;
  // Without the service's own label, which would give it webhooks and the internet.
  expect(metadata.labels).toEqual({ [MIGRATION_LABEL]: app });
  const text = JSON.stringify(spec);
  expect(text.match(/"secretKeyRef":\{"name":"[^"]+"/g)).toEqual([
    '"secretKeyRef":{"name":"migrate-env"',
  ]);
  expect(text.match(/"secretName":"[^"]+"/g)).toEqual(['"secretName":"migrate-db-tls"']);
  expect(text).not.toMatch(/persistentVolumeClaim|initContainers/);
  expect(text).toContain('"automountServiceAccountToken":false');
  const [service] = renderService(app, IMAGE[app]).spec.template.spec.containers;
  expect(spec.containers[0].securityContext).toEqual(
    service.securityContext as (typeof spec.containers)[0]["securityContext"]
  );
});

test("its network rules open the database to its own pods only", () => {
  const manifest = renderService("ops", IMAGE.ops);
  const rules = (list: { items: object[] }) => JSON.stringify(list.items.slice(0, 2));
  expect(rules(migrationStep("ops", manifest))).toBe(
    rules(trial("ops", manifest))
      .replaceAll("minsky.dev/trial", MIGRATION_LABEL)
      .replaceAll("ops-trial", "ops-migrate")
  );
});

test("the command's own verdict is final, anything else gets a second try", () => {
  const { backoffLimit, podFailurePolicy } = jobOf("reviewer").spec;
  expect(backoffLimit).toBe(1);
  expect(podFailurePolicy.rules).toEqual([
    {
      action: "FailJob",
      onExitCodes: { containerName: "migrate", operator: "In", values: [1] },
    },
  ]);
});

test.each([
  ["minsky-reviewer:e47d03265d2d", "reviewer-migrate-e47d03265d2d"],
  ["minsky-reviewer:next_1.", "reviewer-migrate-next-1"],
  [`minsky-reviewer:${"x".repeat(120)}`, `reviewer-migrate-${"x".repeat(40)}`],
])("an image without a commit in its tag, %s, still names its Job", (image, name) => {
  expect(jobOf("reviewer", image).metadata.name).toBe(name);
  expect(name).toMatch(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/);
});

/** Runs the Job's shell line as the pod would, with a stand-in for the migrate command. */
async function run(database: boolean, exit: number) {
  const db = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = db;
  if (!database) db.stop(true);
  const [shell, flags, line, wait] = jobOf("ops").spec.template.spec.containers[0].command;
  const quick = wait.replace("Date.now()+60000", "Date.now()+1000");
  expect(quick).not.toBe(wait);
  const child = Bun.spawn([shell, flags, line, quick, "sh", "-c", `echo migrated; exit ${exit}`], {
    env: { ...process.env, MINSKY_PERSISTENCE_POSTGRES_URL: `postgres://u:p@127.0.0.1:${port}/d` },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (database) db.stop(true);
  return { out: out.trim(), code };
}

test("the migrate command starts once the database answers, and its exit code is the Job's", async () => {
  expect(await run(true, 0)).toEqual({ out: "migrated", code: 0 });
  expect(await run(true, 1)).toEqual({ out: "migrated", code: 1 });
}, 20_000);

test("without a database the migrate command does not start", async () => {
  expect(await run(false, 0)).toEqual({ out: "", code: 2 });
}, 20_000);
