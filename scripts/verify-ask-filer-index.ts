#!/usr/bin/env bun
/**
 * bun scripts/verify-ask-filer-index.ts            # preview the synthetic case
 * bun scripts/verify-ask-filer-index.ts --execute --image-id sha256:<id>  # disposable PostgreSQL
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import postgres from "postgres";
import { MIGRATION_LIMITS, readMigrationTree } from "@minsky/domain/persistence/guarded-migrate";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import { directPostgresOptions } from "@minsky/domain/persistence/postgres-socket";
import { asksTable } from "@minsky/domain/storage/schemas/ask-schema";
import {
  docker,
  type Docker,
  type Handle,
  IMAGE,
  LABEL,
  OWNER_LABEL,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "ask-filer-index";
const USER = "minsky";
const COMMAND = "bun scripts/verify-ask-filer-index.ts";
const DIRECTORY = join(import.meta.dir, "../packages/domain/src/storage/migrations/pg");
const INDEX = "idx_asks_filer_state";
const DDL =
  'CREATE INDEX "idx_asks_filer_state" ON "asks" USING btree ("filed_by_agent_id","state");';
const FILER = "com.anthropic.claude-code:conv:0f2c7a52-8a55-4b0e-9c39-0d1f6f3f7a11";
const PROJECT = "3ac3d147-2b6f-4cf9-a52a-2b6e32d3c5fe";
const OTHER_PROJECT = "7be1a0c4-52b7-4a0e-8d6e-6a2f6f0f9b22";
const BACKGROUND_ROWS = 16384;

// Captured through pg-proxy from readConversationWaitingAsks in the Cockpit change.
// Keep the same placeholders, result columns and order. The database change ships first.
export const waitingSelect =
  `select "id", "short_id", "title", "question", "routing_target", "filed_by_agent_id", "project_id", "kind", "state",
  ("asks"."metadata" -> $1::text)::text, ("asks"."metadata" -> $2::text)::text, ("metadata" ->> $3::text) is not null
from "asks"
where ("asks"."filed_by_agent_id" = $4
  and "asks"."state" in ($5, $6, $7, $8)
  and "asks"."kind" <> $9
  and ("asks"."project_id" = $10 or "asks"."project_id" is null))
order by "asks"."created_at" asc, "asks"."id" asc`.replace(/\s+/g, " ");
const EXECUTE = `EXECUTE waiting('conversationWaitAtCreate', 'conversationWaitAdopted',
  'blockingWaitDigest', '${FILER}', 'detected', 'classified', 'routed', 'suspended',
  'coordination.notify', '${PROJECT}')`;

async function preview() {
  const matches = readMigrationTree(DIRECTORY).filter((file) => file.text.trim() === DDL);
  const [file] = matches;
  assert(file && matches.length === 1, "Expected exactly one journaled filer index");
  assert.match(file.tag, /^\d+_[\w-]+$/);
  const path = join(DIRECTORY, `${file.tag}.sql`);
  assert.equal(realpathSync(path), path);

  // Use the actual table, checks and other indexes. Omit only the new index and
  // the foreign key to projects, which the isolated query never joins.
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ asksTable })
  );
  assert.equal(statements.filter((s) => s.trim() === DDL).length, 1);
  const baseline = statements.filter(
    (s) =>
      s.trim() !== DDL &&
      !s.startsWith('ALTER TABLE "asks" ADD CONSTRAINT "asks_project_id_projects_id_fk"')
  );
  assert(baseline.every((s) => /^CREATE (?:TABLE "asks"|(?:UNIQUE )?INDEX .* ON "asks")/.test(s)));
  assert(baseline.some((s) => s.includes('"idx_asks_state_kind"')));
  const queryHash = new Bun.CryptoHasher("sha256").update(waitingSelect).digest("hex");
  console.log(`${file.tag} sha256=${file.hash} select=${queryHash}`);
  console.log(
    `Create one disposable database with ${BACKGROUND_ROWS} background rows and 10 cases. ` +
      "Check the ordered rows and generic plan before and after indexing. Remove the container."
  );
  return { baseline, migration: file.text };
}

function connect(port: number) {
  return postgres({
    ...directPostgresOptions(),
    host: "127.0.0.1",
    port,
    database: USER,
    username: USER,
    ssl: false,
    max: 1,
    connection: { statement_timeout: MIGRATION_LIMITS.totalMs },
  });
}

type Insert = (
  parts: TemplateStringsArray,
  ...values: (string | number | null | postgres.Parameter)[]
) => PromiseLike<unknown>;

export async function populate(sql: Insert & Pick<postgres.Sql, "json">) {
  // Multiple states and filers on the same project make both old and new paths possible.
  await sql`INSERT INTO asks
    (kind, classifier_version, state, requestor, title, question, filed_by_agent_id, project_id)
    SELECT 'direction.decide', 'fixture',
      (ARRAY['detected','classified','routed','suspended','responded','closed','cancelled','expired'])[1 + n % 8],
      'fixture', 'Background', 'Synthetic only', 'com.openai.codex:conv:other-' || (n / 128), ${PROJECT}
    FROM generate_series(1, ${BACKGROUND_ROWS}::integer) AS n`;

  // Rows 1 and 2 tie on time. Row 3 has no project or wait evidence. Row 4
  // may or may not have been adopted. Keep all four for the reader to decide.
  const cases = [
    { state: "detected", metadata: { conversationWaitAtCreate: true } },
    { state: "classified", metadata: { conversationWaitAdopted: true } },
    { state: "routed", project: null },
    {
      state: "suspended",
      metadata: { conversationWaitAtCreate: false, blockingWaitDigest: "fixture" },
    },
    { state: "closed" },
    { state: "responded" },
    { state: "suspended", kind: "coordination.notify" },
    { state: "suspended", filer: FILER.replace("com.anthropic.claude-code", "com.openai.codex") },
    { state: "suspended", filer: `${FILER.slice(0, -1)}2` },
    { state: "suspended", project: OTHER_PROJECT },
  ];
  for (const [index, row] of cases.entries()) {
    const id = index + 1;
    await sql`INSERT INTO asks
      (id, kind, classifier_version, state, requestor, title, question, routing_target,
        filed_by_agent_id, project_id, metadata, created_at)
      VALUES (${`00000000-0000-4000-8000-${String(id).padStart(12, "0")}`},
        ${row.kind ?? "direction.decide"}, 'fixture', ${row.state}, 'fixture',
        ${`Case ${id}`}, 'Synthetic only', 'operator', ${row.filer ?? FILER},
        ${row.project === undefined ? PROJECT : row.project}, ${sql.json(row.metadata ?? {})}::jsonb,
        TIMESTAMPTZ '2026-01-01 00:00:00+00' - ${Math.max(id, 2)}::integer * INTERVAL '1 minute')`;
  }
}

interface Plan {
  "Index Name"?: string;
  "Index Cond"?: string;
  Plans?: Plan[];
}

function indexCondition(plan: Plan): string | undefined {
  if (plan["Index Name"] === INDEX) return plan["Index Cond"];
  return plan.Plans?.map(indexCondition).find((condition) => condition !== undefined);
}

async function read(sql: postgres.Sql) {
  const explain = await sql.unsafe(`EXPLAIN (FORMAT JSON) ${EXECUTE}`);
  const plan: Plan | undefined = explain[0]?.["QUERY PLAN"]?.[0]?.Plan;
  assert(plan, "Expected an execution plan");
  // Two computed columns have the same default column name. Compare all values by position.
  const rows = await sql.unsafe(EXECUTE).values();
  const values = rows.map((row) => [...row]);
  assert.deepEqual(
    values.map((row) => row[2]),
    ["Case 4", "Case 3", "Case 1", "Case 2"]
  );
  assert.deepEqual(
    values.map((row) => row.slice(9)),
    [
      ["false", null, true],
      [null, null, false],
      ["true", null, false],
      [null, "true", false],
    ]
  );
  return { values, condition: indexCondition(plan) };
}

async function verify(sql: postgres.Sql, input: Awaited<ReturnType<typeof preview>>) {
  assert.equal(await whyDatabaseIsLive(sql), null);
  for (const statement of input.baseline) await sql.unsafe(statement);
  await populate(sql);
  await sql`ANALYZE asks`;
  await sql`SET plan_cache_mode = force_generic_plan`;
  await sql.unsafe(`PREPARE waiting AS ${waitingSelect}`);
  const before = await read(sql);
  assert.equal(before.condition, undefined);
  await sql.unsafe(input.migration);
  await sql`ANALYZE asks`;
  const after = await read(sql);
  assert.deepEqual(after.values, before.values);
  assert(after.condition, "PostgreSQL did not use the filer index");
  assert.match(after.condition, /filed_by_agent_id = \$4\b/);
  assert.match(after.condition, /state = ANY/);
  console.log(`Same four rows in order, ${INDEX} condition ${after.condition}`);
}

/** Validate the approved image, then create the container from that same ID. */
export async function launchPinnedPostgres(
  handle: Handle,
  imageId: string,
  start: typeof startThrowawayPostgres = startThrowawayPostgres,
  inspect: Docker = docker
) {
  checkImage(inspect, imageId);
  return start(handle, PURPOSE, USER, inspect, { image: imageId });
}

/** The locally approved tag and the container must resolve to the same image. */
export function checkImage(
  inspect: Docker,
  expected: string,
  owned?: { id: string; handle: Handle }
) {
  assert(/^sha256:[a-f0-9]{64}$/.test(expected), "Expected a full image ID");
  const result = owned
    ? inspect([
        "inspect",
        "--type",
        "container",
        "--format",
        `{{.Image}} {{.Name}} {{index .Config.Labels "${OWNER_LABEL}"}}`,
        owned.id,
      ])
    : inspect(["image", "inspect", "--format", "{{.Id}}", IMAGE]);
  const required = owned ? `${expected} /${owned.handle.name} ${owned.handle.owner}` : expected;
  assert(
    result.ok && result.stdout === required,
    "Image check failed before the fixture could run"
  );
}

/** Compare the engine's actual limits with the disposable helper's requested ones before SQL. */
export function confirmBounds(inspect: Docker, id: string, port: number) {
  assert.match(id, /^[a-f0-9]{64}$/);
  const data = "/var/lib/postgresql/data";
  const format = [
    "{{.Id}}",
    "{{.State.Running}}",
    `{{index .Config.Labels "${LABEL}"}}`,
    "{{json .HostConfig.NanoCpus}}",
    "{{json .HostConfig.Memory}}",
    "{{range $path, $options := .HostConfig.Tmpfs}}{{$path}}{{end}}",
    // Some engines include tmpfs in Mounts. Other mounts are never expected.
    `isolated{{range .Mounts}}{{if or (ne .Type "tmpfs") (ne .Destination "${data}")}}extra{{end}}{{end}}`,
    '{{range (index .NetworkSettings.Ports "5432/tcp")}}{{.HostIp}}:{{.HostPort}}{{end}}',
  ].join(" ");
  const checked = inspect(["inspect", "--type", "container", "--format", format, id]);
  const expected = `${id} true ${PURPOSE} 2000000000 1073741824 ${data} isolated 127.0.0.1:${port}`;
  assert(checked.ok && checked.stdout === expected, "Fixture bounds could not be confirmed");
}

/** Check every identifier separately, including stopped containers. An inspection error is inconclusive. */
export function confirmRemoval(inspect: Docker, handle: Handle, id: string) {
  assert.match(id, /^[a-f0-9]{64}$/);
  const filters = [`id=${id}`, `name=^/${handle.name}$`, `label=${OWNER_LABEL}=${handle.owner}`];
  for (const filter of filters) {
    const result = inspect(["ps", "--all", "--quiet", "--no-trunc", "--filter", filter]);
    assert(result.ok, "Could not confirm fixture cleanup");
    assert(!result.stdout.trim(), "The fixture container is still present");
  }
}

async function run(input: Awaited<ReturnType<typeof preview>>, imageId: string) {
  checkImage(docker, imageId);
  const handle = newHandle(PURPOSE);
  let startedId: string | undefined;
  const cleanUp = () => {
    removeThrowawayPostgres(handle);
    if (startedId) {
      confirmRemoval(docker, handle, startedId);
      console.log(
        `Removed ${handle.name} ${startedId}. No ID, name or owner matches, including stopped.`
      );
    }
  };
  const interrupt = () => {
    cleanUp();
    process.exit(1);
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const { port, id } = await launchPinnedPostgres(handle, imageId);
    startedId = id;
    checkImage(docker, imageId, { id, handle });
    confirmBounds(docker, id, port);
    console.log(`Verified image, owner and bounds for ${handle.name} ${id}`);
    const sql = connect(port);
    try {
      await verify(sql, input);
    } finally {
      await sql.end({ timeout: 5 });
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (startedId) cleanUp();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const help = `Preview with ${COMMAND}\nRun with ${COMMAND} --execute --image-id sha256:<full-id>`;
  if (args.length === 1 && args[0] === "--help") {
    console.log(help);
  } else {
    assert(
      args.length === 0 ||
        (args.length === 3 && args[0] === "--execute" && args[1] === "--image-id"),
      help
    );
    const input = await preview();
    if (args.length === 0) console.log(help);
    else {
      const imageId = args[2];
      assert(imageId, help);
      await run(input, imageId);
      console.log("PASS");
    }
  }
}
