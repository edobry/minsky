/**
 * Pins the delivered-row retention window and its derivation (mt#4541, PR #3321 R1).
 *
 * ## Why a test for a constant
 *
 * This number is not arbitrary and it is not local. It is derived from a ceiling declared
 * in a DIFFERENT module graph — `ENTRY_MAX_AGE_MS` in `.minsky/hooks/ask-conversation-map.ts`,
 * which `packages/domain` cannot import — so nothing mechanical links the two. Before
 * mt#4541 the window was that ceiling DOUBLED, to cover the gap between a ceiling that was
 * declared and one that was enforced; mt#4541 enforced it on the read path and the doubling
 * lost its job.
 *
 * A constant whose justification lives in another module graph is exactly the kind that
 * drifts silently: changing it breaks no type, fails no test, and produces no error — it
 * just deletes rows at a different time. These assertions make a change to it fail loudly
 * and force the reason to be restated.
 *
 * ## What this file does NOT cover, and where that lives
 *
 * The sweep's BOUNDARY BEHAVIOUR — a delivered row older than the window deleted, one inside
 * it retained, both measured against `drained_at` rather than `emitted_at` — is covered by
 * `tests/integration/wake-pending-retention.testcontainer.integration.test.ts`, which derives
 * `OUTSIDE_WINDOW` / `INSIDE_WINDOW` from this very constant (`:53-54`) and asserts both
 * directions against a real Postgres (`AT1: deletes old-delivered and addressee-gone rows,
 * keeps the other two`, `:223`; and `AT3/SC5`, `:289`).
 *
 * That derivation is why it cannot substitute for this file: a test whose fixtures come from
 * the constant follows the constant wherever it goes, so it proves the sweep HONORS the
 * window and is silent about whether the window is RIGHT. The two files answer different
 * questions and neither is redundant.
 */
import { describe, expect, test } from "bun:test";

import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { TERMINAL_TASK_STATUS_VALUES } from "../tasks/workflows";
import { MAIN_GOAL_TAG_PREFIX } from "../watch/standing-goals";
import { standstillKey, STANDSTILL_KEY_PREFIX } from "../watch/standing-goals-speak";
import {
  ASKLESS_KEY_PATTERN,
  deliveredRowsPastWindow,
  endedStandstillRows,
  undeliverableRows,
  WAKE_PENDING_DELIVERED_RETENTION_MS,
} from "./wake-pending-retention";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `ENTRY_MAX_AGE_MS` from `.minsky/hooks/ask-conversation-map.ts`, restated because the
 * hooks tree is a separate module graph this package must not import. If that constant
 * changes, this test keeps passing and the derivation below silently stops being true —
 * which is the residual risk, and the reason the hooks-side docblock names this file's
 * constant in return. A future mechanical link would be a real improvement.
 */
const ATTRIBUTION_CEILING_MS = 7 * ONE_DAY_MS;

describe("WAKE_PENDING_DELIVERED_RETENTION_MS", () => {
  test("is 8 days", () => {
    expect(WAKE_PENDING_DELIVERED_RETENTION_MS).toBe(8 * ONE_DAY_MS);
  });

  test("equals the enforced attribution ceiling plus exactly one day of skew margin", () => {
    // The derivation, asserted rather than described: 7d is the window after which
    // `readAskConversationMap` stops returning an attribution, so a wake row for an ask
    // past it can no longer be re-announced. The extra day covers clock skew between the
    // hook host (which stamps `recordedAt`) and Postgres (which stamps `drained_at`).
    expect(WAKE_PENDING_DELIVERED_RETENTION_MS).toBe(ATTRIBUTION_CEILING_MS + ONE_DAY_MS);
  });

  test("is strictly greater than the attribution ceiling it is derived from", () => {
    // The load-bearing inequality. If the window ever fell to or below the ceiling, a
    // delivered row could be deleted while the hook still tracks its ask — and the
    // `wakeDeliveredAt` suppression would vanish, re-announcing an answer the agent
    // already received. That is the failure this margin exists to prevent, and it is
    // worth asserting as an ordering rather than only as an arithmetic identity: the
    // identity above pins today's value, this pins what must remain true of any value.
    expect(WAKE_PENDING_DELIVERED_RETENTION_MS).toBeGreaterThan(ATTRIBUTION_CEILING_MS);
  });

  test("is shorter than the window it replaced, so mt#4541 was a reduction", () => {
    // Guards the direction of the mt#4541 change specifically: the old value was the
    // ceiling doubled (14 days), kept only because the ceiling was unenforced. A revert
    // to it should be a deliberate act with a stated reason, not a silent regression.
    expect(WAKE_PENDING_DELIVERED_RETENTION_MS).toBeLessThan(2 * ATTRIBUTION_CEILING_MS);
  });
});

/**
 * The record that a chat was told its main goal stands still (mt#6195). These build the
 * statements and never run them: no connection is opened. That the statements do what they
 * say against a real Postgres is in
 * `tests/integration/standing-goals-told.testcontainer.integration.test.ts`.
 */
describe("the record that a chat was told its main goal stands still (mt#6195)", () => {
  const dialect = new PgDialect();
  const cutoff = new Date("2026-12-22T00:00:00Z");
  const undelivered = dialect.sqlToQuery(undeliverableRows(drizzle.mock()));
  const delivered = dialect.sqlToQuery(deliveredRowsPastWindow(cutoff));
  const ended = dialect.sqlToQuery(endedStandstillRows());

  test("it is not removed for 'its ask does not exist': no ask stands behind it", () => {
    expect(undelivered.sql).toMatch(/not \("wake_pending"\."ask_id" like \$\d+\) and not exists/);
    expect(undelivered.params).toContain(ASKLESS_KEY_PATTERN);
  });

  test("it is not removed for its age while nobody picked it up", () => {
    expect(undelivered.sql).not.toContain("emitted_at");
    expect(undelivered.params.some((param) => param instanceof Date)).toBe(false);
  });

  test("it is not removed for its age after it was picked up", () => {
    expect(delivered.sql).toMatch(
      /"wake_pending"\."drained_at" < \$\d+ and not \("wake_pending"\."ask_id" like \$\d+\)/
    );
    expect(delivered.params).toContain(ASKLESS_KEY_PATTERN);
  });

  test("it is removed when the goal is closed, unmarked or gone, or was told again later", () => {
    expect(ended.sql).toMatch(/^"wake_pending"\."ask_id" like \$\d+ and \(/);
    // The goal is the second part of the key.
    expect(ended.sql).toContain(`marked.id = split_part("wake_pending"."ask_id", ':', 2)`);
    expect(ended.sql).toMatch(/marked\.status::text not in \(\$\d+, \$\d+\)/);
    expect(ended.params).toEqual(expect.arrayContaining(["DONE", "CLOSED"]));
    // The same goals the look reads: marked, and not closed (`watch/standing-goals-readers`).
    expect(ended.params).toContain(`%"${MAIN_GOAL_TAG_PREFIX}%`);
    expect(ended.params).toEqual(expect.arrayContaining([...TERMINAL_TASK_STATUS_VALUES]));
    expect(ended.sql).toContain(`newer.ask_id <> "wake_pending"."ask_id"`);
    expect(ended.sql).toContain(`newer.emitted_at > "wake_pending"."emitted_at"`);
  });

  test("the sweep finds these rows, and the goal in them, by the key the look writes", () => {
    expect(ASKLESS_KEY_PATTERN).toBe(`${STANDSTILL_KEY_PREFIX}%`);
    // The goal is read as the second part of the key, between the first two colons.
    const key = standstillKey("mt#10", 5, "11111111-1111-4111-8111-111111111111");
    expect(key.split(":")[1]).toBe("mt#10");
  });

  test("its age plays no part in that either", () => {
    expect(ended.sql).not.toContain("drained_at");
    expect(ended.params.some((param) => param instanceof Date)).toBe(false);
  });

  test("the other undelivered rows are touched only while undelivered", () => {
    expect(undelivered.sql).toMatch(/^\(?"wake_pending"\."drained_at" is null and/);
  });
});
