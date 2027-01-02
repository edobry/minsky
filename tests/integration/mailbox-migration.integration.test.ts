/**
 * Run with RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 and the cached
 * pgvector image. The only connection target comes from the owned container.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { THROWAWAY_CLUSTER_NAME } from "@minsky/domain/persistence/live-database";
import { PGVECTOR_DOCKER_IMAGE } from "@minsky/domain/persistence/pgvector-preflight";
import {
  getPostgresMigrationsStatus,
  runPostgresSchemaMigrationsForBackend,
} from "@minsky/domain/persistence/postgres-migration-operations";
import {
  docker,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";

const enabled =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const purpose = "mailbox-migration";
const user = "mailbox";
const firstProject = "10000000-0000-4000-8000-000000000001";
const secondProject = "10000000-0000-4000-8000-000000000002";
const firstId = "20000000-0000-4000-8000-000000000001";
const secondId = "20000000-0000-4000-8000-000000000002";
const created = "2026-03-01T00:00:00Z";

function connect(url: string) {
  return postgres(url, { max: 1, onnotice: () => {} });
}

describe.skipIf(!enabled)("routine mailbox migration", () => {
  const handle = newHandle(purpose);
  let url: string;
  let sql: ReturnType<typeof connect>;
  let container: string;

  beforeAll(async () => {
    const { id, port } = await startThrowawayPostgres(handle, purpose, user, undefined, {
      image: process.env.GUARD_TEST_POSTGRES_IMAGE ?? PGVECTOR_DOCKER_IMAGE,
    });
    container = id;
    url = `postgresql://${user}@127.0.0.1:${port}/${user}`;
    sql = connect(url);
    const [server] = await sql`SHOW cluster_name`;
    expect(server?.cluster_name).toBe(THROWAWAY_CLUSTER_NAME);
    await runPostgresSchemaMigrationsForBackend(url);
    await sql`INSERT INTO projects (id, slug) VALUES
      (${firstProject}, 'mailbox/one'), (${secondProject}, 'mailbox/two')`;
  });

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
    } finally {
      removeThrowawayPostgres(handle);
      if (container) {
        const result = docker(["inspect", "--type", "container", "--format", "{{.Id}}", container]);
        expect(result.ok).toBe(false);
        expect(result.stderr).toMatch(/no such (object|container)/i);
      }
    }
  });

  // The stored migration answer is "adds". The key and index apply to the new,
  // empty table, so this migration changes no existing row or constraint.
  test("the migrated catalog has the pending index and no unapplied files", async () => {
    const status = await getPostgresMigrationsStatus(url);
    expect(status.pendingTags).toEqual([]);
    const [index] = await sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
      AND tablename = 'mailbox_messages' AND indexname = 'mailbox_messages_pending'`;
    expect(index?.indexdef).toContain(
      "(project_id, substr(recipient, 1, 128), created_at, message_id)"
    );
    expect(index?.indexdef).toContain("WHERE (confirmed_at IS NULL)");
  });

  test("only pending rows for one name in one project remain after reconnecting", async () => {
    await sql`INSERT INTO mailbox_messages
      (project_id, message_id, sender, recipient, body, created_at) VALUES
      (${firstProject}, ${secondId}, 'a', 'b', 'two', ${created}),
      (${firstProject}, ${firstId}, 'a', 'b', 'one', ${created}),
      (${secondProject}, ${firstId}, 'a', 'b', 'other project', ${created})`;
    const pending = () => sql`SELECT body FROM mailbox_messages
      WHERE project_id = ${firstProject} AND recipient = 'b' AND confirmed_at IS NULL
      ORDER BY created_at, message_id`;
    expect([...(await pending())]).toEqual([{ body: "one" }, { body: "two" }]);
    await expect(
      sql`INSERT INTO mailbox_messages (project_id, message_id, sender, recipient, body)
        VALUES (${firstProject}, ${firstId}, 'x', 'y', 'duplicate')`
    ).rejects.toMatchObject({ code: "23505" });
    await sql`UPDATE mailbox_messages SET confirmed_at = now()
      WHERE project_id = ${firstProject} AND message_id = ${firstId} AND recipient = 'b'`;
    await sql.end({ timeout: 5 });
    sql = connect(url);
    expect([...(await pending())]).toEqual([{ body: "two" }]);
    const rows = await sql`SELECT body, confirmed_at IS NULL AS pending FROM mailbox_messages
      WHERE message_id = ${firstId} ORDER BY project_id`;
    expect([...rows]).toEqual([
      { body: "one", pending: false },
      { body: "other project", pending: true },
    ]);
  });

  test("rejects each omitted or null required value and supplies a creation time", async () => {
    const row = {
      project_id: firstProject,
      message_id: "20000000-0000-4000-8000-000000000004",
      sender: "a",
      recipient: "creation-default",
      body: "test",
    };
    const insert = (values: Record<string, string | null>) =>
      sql`INSERT INTO mailbox_messages ${sql(values)} RETURNING created_at`;
    for (const field of Object.keys(row)) {
      const missing = Object.fromEntries(Object.entries(row).filter(([key]) => key !== field));
      const failure = { code: "23502", column_name: field };
      await expect(insert(missing)).rejects.toMatchObject(failure);
      await expect(insert({ ...row, [field]: null })).rejects.toMatchObject(failure);
    }
    await expect(insert({ ...row, created_at: null })).rejects.toMatchObject({
      code: "23502",
      column_name: "created_at",
    });
    const [saved] = await insert(row);
    expect(saved?.created_at).toBeInstanceOf(Date);
  });

  test("long multibyte names sharing an index prefix stay distinct", async () => {
    const prefix = Array.from({ length: 4096 }, (_, i) =>
      String.fromCodePoint(0x4e00 + ((i * 7919) % 20000))
    ).join("");
    const reader = `${prefix}a`;
    const other = `${prefix}b`;
    await sql`INSERT INTO mailbox_messages (project_id, message_id, sender, recipient, body)
      VALUES (${firstProject}, '20000000-0000-4000-8000-000000000005', ${other}, ${reader}, 'a'),
             (${firstProject}, '20000000-0000-4000-8000-000000000006', ${reader}, ${other}, 'b')`;
    const notes = await sql`SELECT sender, recipient, body FROM mailbox_messages
      WHERE project_id = ${firstProject} AND confirmed_at IS NULL
        AND substr(recipient, 1, 128) = substr(${reader}, 1, 128) AND recipient = ${reader}
      ORDER BY created_at, message_id`;
    expect([...notes]).toEqual([{ sender: other, recipient: reader, body: "a" }]);
  });

  test("rejects a missing project, absent data and whitespace-only names or content", async () => {
    const id = "20000000-0000-4000-8000-000000000003";
    const missing = "10000000-0000-4000-8000-000000000003";
    const insert = (project: string, sender: string, reader: string, body: string | null) =>
      sql`INSERT INTO mailbox_messages (project_id, message_id, sender, recipient, body)
        VALUES (${project}, ${id}, ${sender}, ${reader}, ${body})`;
    await expect(insert(missing, "a", "b", "c")).rejects.toMatchObject({ code: "23503" });
    await expect(insert(firstProject, "a", "b", null)).rejects.toMatchObject({ code: "23502" });
    await expect(insert(firstProject, " ", "b", "c")).rejects.toMatchObject({ code: "23514" });
    await expect(insert(firstProject, "a", "\t", "c")).rejects.toMatchObject({ code: "23514" });
    await expect(insert(firstProject, "a", "b", "\n")).rejects.toMatchObject({ code: "23514" });
  });
});
