/**
 * `scripts/classify-empty-half-postgres-urls.ts` against a real Postgres (mt#5945).
 *
 * One made-up password stands in every place that `scripts/stored-chat-places.ts`
 * lists: count, clean, count again. A place added to that list is covered here
 * without a change to this file.
 *
 * Gate: RUN_INTEGRATION_TESTS=1 and RUN_TESTCONTAINER_TESTS=1 (it starts Docker
 * containers). CI runs it in the nightly Docker job. GUARD_TEST_POSTGRES_IMAGE names
 * another image.
 *
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --preload ./tests/setup.ts --timeout=120000 \
 *       tests/integration/stored-chat-passwords.testcontainer.integration.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { PGVECTOR_DOCKER_IMAGE } from "../../packages/domain/src/persistence/pgvector-preflight";
import {
  resolvePgMigrationsFolder,
  runPostgresSchemaMigrations,
} from "../../packages/domain/src/persistence/postgres-migration-operations";
import {
  docker,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";
import {
  auditPlaces,
  CHAT_TABLES,
  STORED_COLUMNS_QUERY,
  type StoredColumn,
} from "../../scripts/stored-chat-places";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const IMAGE = process.env.GUARD_TEST_POSTGRES_IMAGE ?? PGVECTOR_DOCKER_IMAGE;
const USER = "chats";
const CHAT = "chat-1";
const REPO = resolve(import.meta.dir, "../..");
const TURNS = "agent_transcript_turns";
/** Tables that a freshly migrated database lacks, although live ones have them. */
const LEFT_OUT = ["0038_principal_corpus_embeddings.sql", "0039_agent_transcript_attachments.sql"];

/** Every covered place with its own made-up password. */
const PLACES = Object.entries(CHAT_TABLES).flatMap(([table, { clean }]) =>
  Object.entries(clean?.columns ?? {}).map(([column, type]) => ({ table, column, type }))
);
const passwordOf = (table: string, column: string): string => {
  const index = PLACES.findIndex((place) => place.table === table && place.column === column);
  return `aB3xK9mQ7pL2vN${String(index).padStart(2, "0")}`;
};
const PASSWORDS = PLACES.map(({ table, column }) => passwordOf(table, column));

/** No path after the port: the address ends where the JSON string ends. */
const address = (password: string) => `postgresql://minsky:${password}@127.0.0.1:55432`;
const NUMBER = "12345678901234567890.10";

function content(table: string, column: string, type: string): string {
  const url = address(passwordOf(table, column));
  if (type === "text") return `before ${url} after`;
  return `{"list": [{"text": "before ${url}", "next": "kept"}], "${url}": 1, "number": ${NUMBER}}`;
}

/** `startThrowawayPostgres` never downloads an image, and a CI runner starts without it. */
async function fetchImage(): Promise<void> {
  if (docker(["image", "inspect", IMAGE]).ok) return;
  const pull = Bun.spawn(["docker", "pull", "--quiet", IMAGE], {
    stdout: "ignore",
    stderr: "inherit",
    timeout: 150_000,
  });
  if ((await pull.exited) !== 0) throw new Error(`Could not pull ${IMAGE}`);
}

function useServer(purpose: string, marked: boolean) {
  const handle = newHandle(purpose);
  let sql: ReturnType<typeof postgres>;
  let url: string;

  beforeAll(async () => {
    await fetchImage();
    const { port } = await startThrowawayPostgres(handle, purpose, USER, undefined, {
      image: IMAGE,
      marked,
    });
    url = `postgresql://${USER}@127.0.0.1:${port}/${USER}`;
    sql = postgres(url, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    removeThrowawayPostgres(handle);
  });

  return {
    query: (text: string, values: string[] = []) => sql.unsafe(text, values),
    url: () => url,
    /** The database address is always this throwaway one. Without it the script uses the live one. */
    async run(...args: string[]) {
      const script = Bun.spawn(
        [process.execPath, join(REPO, "scripts/classify-empty-half-postgres-urls.ts"), ...args],
        {
          cwd: REPO,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            MINSKY_PERSISTENCE_POSTGRES_URL: url,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 90_000,
        }
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(script.stdout).text(),
        new Response(script.stderr).text(),
        script.exited,
      ]);
      const output = stdout + stderr;
      expect(PASSWORDS.filter((password) => output.includes(password))).toEqual([]);
      return { output, exitCode };
    },
  };
}

describe.skipIf(!GATED)("passwords in stored chats", () => {
  describe("in a freshly migrated database", () => {
    const server = useServer("chat-passwords", true);

    beforeAll(async () => {
      await runPostgresSchemaMigrations(server.url(), { dryRun: false });
      for (const file of LEFT_OUT) {
        await server.query(await Bun.file(join(resolvePgMigrationsFolder(), file)).text());
      }
    });

    /** One row per table, with a password in each covered column. */
    beforeEach(async () => {
      const covered = [...new Set(PLACES.map(({ table }) => table))];
      await server.query(`TRUNCATE ${covered.join(", ")} CASCADE`);
      const required = await server.query(`
        SELECT c.relname AS "table", a.attname AS "column",
               CASE
                 WHEN y.typtype = 'e' THEN format('(enum_range(NULL::%s))[1]', y.typname)
                 WHEN y.typname IN ('text', 'varchar') THEN quote_literal('${CHAT}')
                 WHEN y.typname = 'timestamptz' THEN 'now()'
                 ELSE '0'
               END AS "value"
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid AND c.relnamespace = 'public'::regnamespace
        JOIN pg_type y ON y.oid = a.atttypid
        WHERE a.attnum > 0 AND a.attnotnull AND NOT a.atthasdef AND NOT a.attisdropped`);
      for (const table of covered) {
        const columns = PLACES.filter((place) => place.table === table);
        const names = columns.map(({ column }) => column);
        const rest = required.filter((r) => r.table === table && !names.includes(r.column));
        await server.query(
          `INSERT INTO ${table} (${[...names, ...rest.map((r) => r.column)].join(", ")})
           VALUES (${[
             ...columns.map(
               ({ type }, i) => `$${i + 1}::text::${type === "json" ? "jsonb" : type}`
             ),
             ...rest.map((r) => r.value),
           ].join(", ")})`,
          columns.map(({ column, type }) => content(table, column, type))
        );
      }
      await server.query(
        `UPDATE ${TURNS} SET embedding = array_fill(0.5::real, ARRAY[1536])::vector`
      );
    });

    const stillThere = async () => {
      const found: string[] = [];
      for (const { table, column } of PLACES) {
        const [row] = await server.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE ${column}::text LIKE $1`,
          [`%${passwordOf(table, column)}%`]
        );
        if (row?.n > 0) found.push(`${table}.${column}`);
      }
      return found;
    };

    test("the list names every column that can hold words", async () => {
      const stored = [...(await server.query(STORED_COLUMNS_QUERY))] as unknown as StoredColumn[];
      expect(auditPlaces(stored)).toEqual({ unknown: [], absent: [] });
    });

    test("without --execute it counts every place and changes nothing", async () => {
      const everything = async () => {
        const rows: string[] = [];
        for (const table of new Set(PLACES.map((place) => place.table))) {
          const found = await server.query(`SELECT t::text AS row FROM ${table} t`);
          rows.push(...found.map(({ row }) => String(row)));
        }
        return rows;
      };
      const before = await everything();
      const { output, exitCode } = await server.run();
      expect(exitCode).toBe(0);
      expect(await everything()).toEqual(before);
      for (const { table, column, type } of PLACES) {
        const count = type === "json" ? 2 : 1;
        expect(output).toMatch(new RegExp(`${table}\\.${column} +1 +${count} +0 +${count} +0`));
      }
    });

    test("--execute cleans every place, and a second run finds nothing", async () => {
      expect(await stillThere()).toHaveLength(PLACES.length);
      expect((await server.run("--execute")).exitCode).toBe(0);
      expect(await stillThere()).toEqual([]);
      const { output } = await server.run();
      expect(output).toContain("VERDICT: CLEAN");
      expect(output).toContain("DISTINCT after dedup by session+content: 0 ");
    });

    test("--execute changes the address and nothing around it", async () => {
      await server.run("--execute");
      const [turn] = await server.query(`
        SELECT user_text, tool_calls #>> '{list,0,next}' AS next, tool_calls ->> 'number' AS number
        FROM ${TURNS}`);
      expect(turn?.user_text).toMatch(/^before \[REDACTED:[^\]]+\] after$/);
      expect(turn).toMatchObject({ next: "kept", number: NUMBER });
    });

    test("the search text follows by itself, and the embedding stays as it was", async () => {
      const read = async () => {
        const [row] = await server.query(
          `SELECT fts_text::text AS search, embedding::text AS embedding FROM ${TURNS}`
        );
        return row;
      };
      const password = passwordOf(TURNS, "user_text").toLowerCase();
      const before = await read();
      expect(before?.search).toContain(password);
      await server.run("--execute");
      const after = await read();
      expect(after?.search).not.toContain(password);
      expect(after?.search).toContain("redact");
      expect(after?.embedding).toBe(before?.embedding);
    });

    test("finds a password behind thousands of other rows", async () => {
      await server.query(`
        INSERT INTO ${TURNS} (agent_session_id, turn_index, user_text)
        SELECT '${CHAT}', n, CASE WHEN n % 10 = 0 THEN 'about postgres' ELSE 'about cats' END
        FROM generate_series(1, 4999) n`);
      await server.query(`UPDATE ${TURNS} SET turn_index = 5000 WHERE turn_index = 0`);
      await server.run("--execute");
      expect(await stillThere()).toEqual([]);
    });

    test("finds and cleans what the scrubber left of a second address", async () => {
      const leftover = address(passwordOf(TURNS, "user_text")).replace(
        "postgresql:",
        "[REDACTED:postgres-url-credentials:postgres…]"
      );
      await server.query(`UPDATE ${TURNS} SET user_text = $1`, [leftover]);
      expect((await server.run()).output).toMatch(/agent_transcript_turns\.user_text +1 +1 +0 +1/);
      await server.run("--execute");
      expect(await stillThere()).toEqual([]);
    });

    test("a failing statement ends the run without a word of the row", async () => {
      await server.query(`
        CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'cannot store %', OLD USING DETAIL = OLD::text; END $$`);
      await server.query(
        `CREATE TRIGGER refuse BEFORE UPDATE ON ${TURNS} FOR EACH ROW EXECUTE FUNCTION refuse()`
      );
      try {
        const { output, exitCode } = await server.run("--execute");
        expect(exitCode).toBe(1);
        expect(output).toContain(`FAIL while cleaning ${TURNS}: PostgresError P0001`);
        expect(output).not.toContain("cannot store");
      } finally {
        await server.query("DROP FUNCTION refuse CASCADE");
      }
    });
  });

  describe("on a server that nothing marks as a throwaway", () => {
    const server = useServer("chat-passwords-live", false);
    const place = { table: "entity_thread_turns", column: "content" };
    const url = address(passwordOf(place.table, place.column));

    beforeAll(async () => {
      await server.query(
        `CREATE TABLE ${place.table}
           (id text PRIMARY KEY, local_id text, content text, created_at timestamptz)`
      );
    });
    // Tests run in random order and one of them cleans the row, so each one gets it anew.
    beforeEach(async () => {
      await server.query(`TRUNCATE ${place.table}`);
      await server.query(`INSERT INTO ${place.table} VALUES ('t1', 'l1', $1)`, [url]);
    });
    const stored = async () => (await server.query(`SELECT content FROM ${place.table}`))[0];
    const name = () => new URL(server.url()).host + new URL(server.url()).pathname;

    test("counts without being told that the database is live", async () => {
      expect((await server.run()).exitCode).toBe(0);
    });

    test("refuses --execute alone, and with the name of another database", async () => {
      for (const flags of [[], ["--live-database", "127.0.0.1:1/other"]]) {
        const { exitCode, output } = await server.run("--execute", ...flags);
        expect(exitCode).toBe(2);
        expect(output).toContain("REFUSED");
        expect(await stored()).toMatchObject({ content: url });
      }
    });

    test("cleans it when a second flag names it", async () => {
      expect((await server.run("--execute", "--live-database", name())).exitCode).toBe(0);
      expect((await stored())?.content).not.toContain("aB3x");
    });
  });
});
