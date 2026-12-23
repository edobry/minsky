/**
 * acquireMarker's ON CONFLICT semantics against a REAL Postgres (mt#4267).
 *
 * ## Why this file exists
 *
 * `inflight-marker.test.ts` exercises `acquireMarker` against a Map-backed fake
 * whose INSERT branch HARDCODES the conflict semantics — it decides "insert /
 * take over / deny" in TypeScript rather than by interpreting the ON CONFLICT
 * clause. That fake is fine for the module's control flow and structurally
 * incapable of answering the two questions this change actually turns on:
 *
 *   1. Does `ON CONFLICT (owner, repo, pr_number, head_sha)` INFER the table's
 *      named `uniq_pr_head` UNIQUE constraint as its arbiter?
 *   2. When `DO UPDATE ... WHERE` matches nothing, does Postgres return an empty
 *      RETURNING (which `acquireMarker` reads as `acquired: false`) rather than
 *      raising, or updating anyway?
 *
 * Both are properties of Postgres, not of our code, and a fake that models the
 * answer cannot test it. This is the same gap mt#3005 was filed for: mt#2966 /
 * mt#2967 shipped a bare `.onConflictDoNothing({ target })` against a PARTIAL
 * unique index, every one of their tests used a fake whose `onConflictDoNothing`
 * was a passthrough, and the arbiter-inference mismatch only surfaced in
 * production — every session and memory insert failing with "no unique or
 * exclusion constraint matching the ON CONFLICT specification". Question 1 above
 * is that exact failure mode, one table over.
 *
 * The DDL is read from the SHIPPED migrations rather than re-declared here, so the
 * constraint this test proves the arbiter infers is the constraint production actually has.
 *
 * The same holds for the takeover of a marker whose process has ended (mt#5912): that it
 * happens once, and only while the row is unchanged, is decided by Postgres. The processes
 * in those tests are real ones.
 *
 * ## Two-level gate
 *
 * Mirrors `tests/integration/short-id-conflict-inference.testcontainer.integration.test.ts`:
 *
 *   RUN_INTEGRATION_TESTS=1
 *   RUN_TESTCONTAINER_TESTS=1
 *
 * Run:
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --cwd services/reviewer --preload ../../tests/setup.ts --timeout=180000 \
 *       src/inflight-marker-conflict.testcontainer.integration.test.ts
 *
 * With either variable unset this file defines no tests and costs nothing, which
 * is why it can sit beside the unit tests in the reviewer's default run.
 *
 * The database is a throwaway container from `scripts/lib/throwaway-postgres.ts`.
 *
 * @see mt#4267 — this file's originating task
 * @see mt#1907 — the marker, its TTL, and the AT-4/AT-5 the deny path preserves
 * @see mt#3005 — the precedent: a fake conflict-handler hiding a real arbiter rule
 */

import { afterAll, beforeEach, describe, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the throwaway database's helper program keeps its container's name in a real file; a random name keeps two runs apart
import { tmpdir } from "node:os";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { join } from "path";
// Reads the real committed migration so the DDL under test is production's own,
// not a copy that can drift from it. Mirrors the mt#3005 file's use of the real
// migration journal — not test-state faking.
// eslint-disable-next-line custom/no-real-fs-in-tests -- reads the real committed migration DDL so the arbiter constraint under test is production's own
import { readFileSync } from "fs";
import {
  acquireMarker,
  claimHere,
  listActiveMarkersForPRs,
  markerKey,
  pruneStaleMarkers,
  refreshMarker,
  releaseMarker,
  RUNNING_HOLDER_GRACE_MS,
} from "./inflight-marker";
import { currentHolder, type MarkerHolder } from "./marker-holder";
import type { ReviewerDb } from "./db/client";

/** A separate program, because the reviewer package may not import from outside its folder. */
const THROWAWAY_POSTGRES = join(import.meta.dir, "../../../scripts/lib/throwaway-postgres.ts");

function throwawayPostgres(...args: string[]): string {
  const run = Bun.spawnSync([process.execPath, THROWAWAY_POSTGRES, ...args], {
    stdout: "pipe",
    stderr: "inherit",
    timeout: 120_000,
  });
  if (!run.success) throw new Error(`throwaway-postgres ${args[0]} exited ${run.exitCode}`);
  return run.stdout.toString().trim();
}

const OWNER = "edobry";
const REPO = "minsky";
const PR_NUMBER = 3107;
const HEAD_SHA = "sha-3107";
const FIVE_MINUTES_MS = 300_000;

if (process.env.RUN_INTEGRATION_TESTS && process.env.RUN_TESTCONTAINER_TESTS) {
  const handleFile = join(tmpdir(), `inflight-marker-${randomUUID()}.json`);
  const port = throwawayPostgres("start", handleFile, "inflight-marker", "postgres");
  const client = postgres(`postgresql://postgres@127.0.0.1:${port}/postgres`, {
    max: 4,
    onnotice: () => {},
  });

  // Apply the SHIPPED migrations' DDL. drizzle's migrator wants the whole
  // reviewer migration tree plus a journal; this table is self-contained, so
  // replaying its own statements is both sufficient and narrower.
  for (const migration of ["0002_inflight_reviews.sql", "0012_slippery_ogun.sql"]) {
    const migrationPath = join(import.meta.dir, "..", "migrations", "pg", migration);
    // eslint-disable-next-line custom/no-real-fs-in-tests -- reads the real committed migration DDL so the arbiter constraint under test is production's own; mocking it would defeat the file's entire purpose
    const migrationSql = readFileSync(migrationPath, "utf-8");
    for (const statement of migrationSql.split("--> statement-breakpoint")) {
      const trimmed = statement.trim();
      if (trimmed.length === 0) continue;
      await client.unsafe(trimmed);
    }
  }

  const db = drizzle(client) as unknown as ReviewerDb;

  afterAll(async () => {
    await client.end({ timeout: 5 });
    throwawayPostgres("stop", handleFile);
    await Bun.file(handleFile).delete();
  });

  /**
   * Force the row's expires_at into the past, simulating a killed runReview. The holder goes too,
   * as in a row whose holder cannot be checked, so that the lease alone decides.
   */
  async function expireMarker(): Promise<void> {
    await db.execute(
      sql`UPDATE reviewer_inflight_reviews
             SET expires_at = now() - interval '11 minutes', holder = NULL
           WHERE owner = ${OWNER} AND repo = ${REPO}
             AND pr_number = ${PR_NUMBER} AND head_sha = ${HEAD_SHA}`
    );
  }

  // `expires_at` is typed as a string, not a Date: drizzle's raw `execute` returns
  // the driver's own row shape with no schema-driven type mapping, so a
  // `timestamptz` arrives as its ISO text. Typing it as Date compiles fine and
  // fails at runtime on `.getTime()`, which is how this was found.
  async function markerRow(): Promise<{
    id: string;
    acquired_by: string;
    delivery_id: string;
    expires_at: string;
  }> {
    const rows = await db.execute<{
      id: string;
      acquired_by: string;
      delivery_id: string;
      expires_at: string;
    }>(
      sql`SELECT id, acquired_by, delivery_id, expires_at
            FROM reviewer_inflight_reviews
           WHERE owner = ${OWNER} AND repo = ${REPO}
             AND pr_number = ${PR_NUMBER} AND head_sha = ${HEAD_SHA}`
    );
    const row = rows[0];
    if (row === undefined) throw new Error("expected exactly one marker row");
    return row;
  }

  async function rowCount(): Promise<number> {
    const rows = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM reviewer_inflight_reviews`
    );
    return Number(rows[0]?.n ?? "-1");
  }

  describe("acquireMarker against real Postgres (mt#4267)", () => {
    test("the column-list conflict target infers the uniq_pr_head constraint", async () => {
      // If the arbiter did NOT infer, Postgres raises 42P10 "no unique or
      // exclusion constraint matching the ON CONFLICT specification" — the
      // mt#2966/mt#2967 production failure, one table over. Reaching an
      // ordinary result at all is this assertion's real content.
      const first = await acquireMarker(db, {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        headSha: HEAD_SHA,
        acquiredBy: "webhook",
        deliveryId: "del-first",
        ttlMs: FIVE_MINUTES_MS,
      });

      expect(first.acquired).toBe(true);
      expect(await rowCount()).toBe(1);
    });

    test("a LIVE marker denies — DO UPDATE's WHERE does not match, RETURNING is empty", async () => {
      const second = await acquireMarker(db, {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        headSha: HEAD_SHA,
        acquiredBy: "sweeper",
        deliveryId: "del-second",
        ttlMs: FIVE_MINUTES_MS,
      });

      expect(second.acquired).toBe(false);
      if (!second.acquired) {
        expect(second.heldBy).toBe("webhook");
      }

      // The losing acquire must not have mutated the winner's row — that is what
      // makes mt#1907's AT-4/AT-5 (two live acquirers, exactly one wins) hold.
      const row = await markerRow();
      expect(row.acquired_by).toBe("webhook");
      expect(row.delivery_id).toBe("del-first");
    });

    test("an EXPIRED marker is taken over in place, keeping its id", async () => {
      const before = await markerRow();
      await expireMarker();

      const taken = await acquireMarker(db, {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        headSha: HEAD_SHA,
        acquiredBy: "sweeper",
        deliveryId: "del-after-redeploy",
        ttlMs: FIVE_MINUTES_MS,
      });

      expect(taken.acquired).toBe(true);
      // DO UPDATE updates the existing row; RETURNING gives that row's id back.
      // A takeover that minted a new id would leave the old row for releaseMarker
      // to miss.
      if (taken.acquired) {
        expect(taken.id).toBe(before.id);
      }
      expect(await rowCount()).toBe(1);

      const after = await markerRow();
      expect(after.acquired_by).toBe("sweeper");
      expect(after.delivery_id).toBe("del-after-redeploy");
      // The takeover reset the expiry to now + ttl, so the row is live again —
      // this is what makes the NEXT caller see a held marker rather than another
      // free-for-all.
      expect(new Date(after.expires_at).getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe("refreshMarker against real Postgres (mt#4993)", () => {
    // Same argument as this file's docblock, one function over. The unit fake's
    // UPDATE branch decides "matched / did not match" in TypeScript, so it can
    // only confirm the predicate I wrote into the fake. Two properties here are
    // Postgres's, not ours:
    //   1. `now() + $1 * interval '1 millisecond'` — interval arithmetic against
    //      a BOUND parameter. A bound int multiplied by an interval is not
    //      obviously well-typed, and getting it wrong is a runtime 42883
    //      (operator does not exist), invisible to any fake.
    //   2. `RETURNING id` on an UPDATE whose WHERE matches nothing — empty
    //      result rather than an error, which is what `refreshMarker` reads as
    //      "ownership lost".

    test("the refresh extends expiry — bound-parameter interval arithmetic works", async () => {
      const before = await markerRow();
      const beforeExpiry = new Date(before.expires_at).getTime();

      const refreshed = await refreshMarker(db, {
        markerId: before.id,
        deliveryId: before.delivery_id,
        ttlMs: FIVE_MINUTES_MS * 2,
      });

      expect(refreshed).toBe(true);

      const after = await markerRow();
      // Strictly later than it was: the UPDATE ran AND the interval expression
      // evaluated. An expiry that merely stayed live would also satisfy a
      // "> now()" check while the SET did nothing.
      expect(new Date(after.expires_at).getTime()).toBeGreaterThan(beforeExpiry);
      // Nothing else moved — a refresh is not a takeover.
      expect(after.id).toBe(before.id);
      expect(after.acquired_by).toBe(before.acquired_by);
      expect(after.delivery_id).toBe(before.delivery_id);
    });

    test("a STALE delivery_id refreshes nothing — the ownership guard holds in Postgres", async () => {
      const before = await markerRow();
      const beforeExpiry = new Date(before.expires_at).getTime();

      // The row id is STABLE across a takeover (proved by the test above), so an
      // id-only predicate would match here and let a superseded holder extend a
      // marker it no longer owns.
      const refreshed = await refreshMarker(db, {
        markerId: before.id,
        deliveryId: "del-a-previous-holder",
        ttlMs: FIVE_MINUTES_MS * 10,
      });

      expect(refreshed).toBe(false);

      const after = await markerRow();
      expect(new Date(after.expires_at).getTime()).toBe(beforeExpiry);
    });

    test("a refreshed marker is NOT taken over — the mt#4993 property, end to end", async () => {
      // Expire the row, then refresh it as its rightful owner would. A second
      // acquirer must still be denied: this is precisely the case that produced
      // 19 duplicate concurrent reviews over 30 days before the heartbeat.
      await expireMarker();
      const held = await markerRow();

      expect(
        await refreshMarker(db, {
          markerId: held.id,
          deliveryId: held.delivery_id,
          ttlMs: FIVE_MINUTES_MS,
        })
      ).toBe(true);

      const contender = await acquireMarker(db, {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        headSha: HEAD_SHA,
        acquiredBy: "webhook",
        deliveryId: "del-would-have-duplicated",
        ttlMs: FIVE_MINUTES_MS,
      });

      expect(contender.acquired).toBe(false);
      expect(await rowCount()).toBe(1);

      // Negative control for the same expiry: WITHOUT the refresh, the contender
      // gets in. This is the pre-mt#4993 behaviour, observed rather than assumed.
      await expireMarker();
      const duplicate = await acquireMarker(db, {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        headSha: HEAD_SHA,
        acquiredBy: "webhook",
        deliveryId: "del-would-have-duplicated",
        ttlMs: FIVE_MINUTES_MS,
      });
      expect(duplicate.acquired).toBe(true);
    });
  });

  describe("markers of processes on this machine (mt#5912)", () => {
    const head = { owner: OWNER, repo: REPO, prNumber: PR_NUMBER, headSha: HEAD_SHA };
    const acquire = (deliveryId: string) =>
      acquireMarker(db, { ...head, acquiredBy: "webhook", deliveryId });

    /** A marker of `holder` whose lease runs out `secondsLeft` from now. */
    async function markerOf(holder: MarkerHolder, secondsLeft: number): Promise<void> {
      await db.execute(
        sql`INSERT INTO reviewer_inflight_reviews
              (owner, repo, pr_number, head_sha, acquired_by, delivery_id, expires_at, holder)
            VALUES (${OWNER}, ${REPO}, ${PR_NUMBER}, ${HEAD_SHA}, 'webhook', 'del-other',
                    now() + ${secondsLeft} * interval '1 second',
                    ${JSON.stringify(holder)}::text::jsonb)`
      );
    }

    async function endedProcess(): Promise<MarkerHolder> {
      const child = Bun.spawn(["true"]);
      await child.exited;
      return { ...currentHolder(), pid: child.pid, startedAt: null };
    }

    async function withRunningProcess(use: (holder: MarkerHolder) => Promise<void>) {
      const child = Bun.spawn(["sleep", "60"]);
      try {
        await use({ ...currentHolder(), pid: child.pid, startedAt: null });
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }

    const listed = async () =>
      (await listActiveMarkersForPRs(db, [head])).get(markerKey(OWNER, REPO, PR_NUMBER, HEAD_SHA));

    beforeEach(async () => {
      await db.execute(sql`DELETE FROM reviewer_inflight_reviews`);
    });

    test("the marker of an ended process is taken over while its lease still runs", async () => {
      await markerOf(await endedProcess(), 170);

      expect(await listed()).toBeUndefined();
      expect((await acquire("del-next")).acquired).toBe(true);

      expect((await markerRow()).delivery_id).toBe("del-next");
      expect(await listed()).toMatchObject({ deliveryId: "del-next" });
    });

    test("of many callers at once, one takes it over", async () => {
      await markerOf(await endedProcess(), 170);

      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => acquire(`del-${i}`)));

      expect(results.filter((result) => result.acquired)).toHaveLength(1);
      expect(await rowCount()).toBe(1);
    });

    test("a running process keeps its marker when a renewal is late, but not for ever", async () => {
      await withRunningProcess(async (holder) => {
        await markerOf(holder, -600);

        expect(await pruneStaleMarkers(db)).toBe(0);
        expect(await listed()).toMatchObject({ deliveryId: "del-other", heldHere: false });
        expect((await acquire("del-next")).acquired).toBe(false);

        await db.execute(sql`DELETE FROM reviewer_inflight_reviews`);
        await markerOf(holder, -RUNNING_HOLDER_GRACE_MS / 1000 - 60);
        expect((await acquire("del-next")).acquired).toBe(true);
      });
    });

    test("a review in this process keeps its marker however late a renewal is", async () => {
      const giveBack = claimHere(markerKey(OWNER, REPO, PR_NUMBER, HEAD_SHA));
      const mine = await acquire("del-mine");
      if (!mine.acquired) throw new Error("expected the marker");
      const lapse = () =>
        db.execute(
          sql`UPDATE reviewer_inflight_reviews SET expires_at = now() - interval '2 hours'`
        );
      await lapse();

      expect(await pruneStaleMarkers(db)).toBe(0);
      expect(await listed()).toMatchObject({ deliveryId: "del-mine", heldHere: true });

      // Only the delivery that holds the marker can remove it.
      await releaseMarker(db, mine.id, "del-other");
      expect(await rowCount()).toBe(1);

      // The review ended, and removing its marker had failed.
      giveBack?.();
      expect(await listed()).toBeUndefined();
      expect((await acquire("del-next")).acquired).toBe(true);
    });

    test("a review that is about to be refused does not make another process's marker ours", async () => {
      // At a start, recovery asks for every head at once while the sweep reads the markers.
      await withRunningProcess(async (holder) => {
        await markerOf(holder, 170);
        const giveBack = claimHere(markerKey(OWNER, REPO, PR_NUMBER, HEAD_SHA));
        expect(await listed()).toMatchObject({ deliveryId: "del-other", heldHere: false });
        giveBack?.();
      });
    });

    test("a marker from another place lives by its lease alone", async () => {
      const elsewhere = { ...(await endedProcess()), place: "another container" };
      await markerOf(elsewhere, 60);
      expect(await listed()).toMatchObject({ heldHere: false });
      expect((await acquire("del-next")).acquired).toBe(false);

      await db.execute(sql`DELETE FROM reviewer_inflight_reviews`);
      await markerOf(elsewhere, -1);
      expect(await listed()).toBeUndefined();
      expect((await acquire("del-next")).acquired).toBe(true);
    });

    test("a sweep removes the markers of ended processes and of lapsed leases elsewhere", async () => {
      await markerOf(await endedProcess(), 170);
      expect(await pruneStaleMarkers(db)).toBe(1);

      await markerOf({ ...currentHolder(), place: "another container" }, -1);
      expect(await pruneStaleMarkers(db)).toBe(1);
      expect(await rowCount()).toBe(0);
    });
  });
}
