/**
 * Exercise the registry SQL against the migrated asks schema in the Postgres CI job.
 * A temporary copy gets its columns from that schema and never reads or changes stored asks.
 */
import { afterAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { DISPOSER_REGISTRY } from "@minsky/domain/ask/disposer-registry";
import { panelSql } from "../../scripts/review-disposers";

const url = process.env.INTEGRATION_POSTGRES_URL;

if (process.env.RUN_INTEGRATION_TESTS === "1" && url) {
  const client = postgres(url, { max: 1, onnotice: () => {} });
  afterAll(() => client.end({ timeout: 5 }));

  describe("disposer review against Postgres", () => {
    test("every registered query plans against the migrated asks table", async () => {
      const plans = await client.unsafe(`explain ${panelSql(DISPOSER_REGISTRY)}`);
      expect(plans.length).toBeGreaterThan(0);
    });

    test("the schema check catches a bare responder reference", async () => {
      const [entry] = DISPOSER_REGISTRY;
      if (!entry) throw new Error("Expected an enrolled disposer");
      const broken = {
        ...entry,
        populationQuery: {
          ...entry.populationQuery,
          sql: `select * from (${entry.populationQuery.sql}) q
            where exists (select 1 from asks where responder = 'policy')`,
        },
      };
      await expect(client.unsafe(`explain ${panelSql([broken])}`)).rejects.toMatchObject({
        code: "42703",
      });
    });

    test("separates policy citations from diagnostic populations and unrelated closes", async () => {
      const rows = await client.begin(async (tx) => {
        await tx.unsafe(
          `create temporary table asks (like public.asks including defaults) on commit drop`
        );
        await tx.unsafe(`
          insert into asks (kind, classifier_version, state, requestor, routing_target,
                            title, question, metadata, response)
          select kind, 'test', state, 'test', target, 'test', 'test', meta::jsonb, answer::jsonb
          from (values
            ('authorization.approve', 'closed', 'policy', '{"commitMessage":"test"}',
             '{"responder":"policy","payload":{"citation":{"quote":"A"}}}'),
            ('authorization.approve', 'closed', 'policy', '{}',
             '{"responder":"policy","payload":{"citation":{"quote":"B"}}}'),
            ('authorization.approve', 'closed', 'policy', '{}',
             '{"responder":"policy","payload":{"citation":{"quote":"B"}}}'),
            ('authorization.approve', 'closed', 'policy', '{}', '{"responder":"operator"}'),
            ('authorization.approve', 'closed', 'operator', '{}', '{"responder":"policy"}'),
            ('authorization.approve', 'expired', 'policy', '{}', null),
            ('quality.review', 'expired', null, '{}', '{"responder":"system:other"}'),
            ('quality.review', 'closed', 'operator', '{}',
             '{"responder":"system:parent-task-terminal","payload":{"sweep":"stale-suspended-close"}}'),
            ('quality.review', 'closed', 'operator', '{}',
             '{"responder":"system:parent-task-terminal"}'),
            ('quality.review', 'closed', 'operator', '{}', '{"responder":"system:pr-merged"}')
          ) records(kind, state, target, meta, answer)`);
        return tx.unsafe(panelSql(DISPOSER_REGISTRY));
      });

      const forEntry = (id: string) =>
        rows.filter((row) => row.entry_no === DISPOSER_REGISTRY.findIndex((e) => e.id === id));
      expect(forEntry("policy-first-route")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ population: "machine", records: "1", distinct_citations: "1" }),
          expect.objectContaining({ population: "agent", records: "2", distinct_citations: "1" }),
        ])
      );
      expect(forEntry("advancement-expiry")).toEqual([
        expect.objectContaining({ population: "agent", records: "1", distinct_citations: null }),
      ]);
      expect(forEntry("close-as-resolved")).toEqual([
        expect.objectContaining({ population: "agent", records: "1", distinct_citations: null }),
      ]);
    });
  });
}
