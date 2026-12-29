import { describe, expect, test } from "bun:test";
import {
  currentResetDay,
  resetDayEvents,
  resetNoticeStateSchema,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import type { ResetTransportResult } from "./codex-reset-io";
import { runResetCheck, type ResetCheckIo } from "./check-codex-reset";

const POSTED = "2026-12-25T19:39:35.000Z";
const DUE = "2026-12-25T21:00:00.000Z";
const START = Date.parse(POSTED) + 10_000;
const POST = "2136547424890200433";

function feed(
  at: number,
  due = DUE,
  text = "Codex reset before 1 PM Pacific."
): ResetTransportResult {
  return {
    kind: "ok",
    payload: {
      meta: { api_version: "v1", generated_at: new Date(at).toISOString() },
      data: {
        latest_reset: null,
        scheduled_reset: {
          id: POST,
          status: "scheduled",
          reset_type: "regular",
          announced_at: POSTED,
          scheduled_for: due,
          text,
          source: {
            type: "x_post",
            author: "thsottiaux",
            url: `https://x.com/thsottiaux/status/${POST}`,
          },
        },
        active_watch: null,
        stats: {},
      },
    },
  };
}

function forecast(at: number) {
  return {
    calculatedAt: new Date(at).toISOString(),
    validUntil: new Date(at + 45 * 60_000).toISOString(),
    staleSince: null,
    publicationState: "scheduled",
    sourceHealth: [],
    answer: {
      state: "scheduled",
      deadline: DUE,
      posts: [
        {
          postId: POST,
          sourceUrl: `https://x.com/thsottiaux/status/${POST}`,
          publishedAt: POSTED,
          authorHandle: "thsottiaux",
        },
      ],
    },
  };
}

function example() {
  const calls: number[] = [];
  const writes: ResetNoticeState[] = [];
  let time = START;
  const io: ResetCheckIo = {
    now: () => time,
    read: async () => writes.at(-1) ?? null,
    beacon: async (at) => ({ kind: "ok", payload: forecast(at) }),
    fetch: async (at) => {
      calls.push(at);
      return feed(at);
    },
    write: async (state) => {
      writes.push(state);
    },
  };
  return {
    io,
    calls,
    writes,
    advance: (at: number) => {
      time = at;
    },
  };
}

describe("public reset check", () => {
  test("a newer day stays visible through a timed dispute and a restart before expiry", async () => {
    const { io, advance, writes } = example();
    // The installed record already had a dispute when the new reply was first seen.
    const older = await runResetCheck({
      ...io,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "unknown" },
      }),
    });
    expect(older.state.reason).toBe("tracker-dispute");
    const seen = Date.parse("2026-12-29T01:02:26.223Z");
    const id = "2137714741552595054";
    const tick = 60_000;
    const reader: ResetCheckIo = {
      ...io,
      read: async () => resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(writes.at(-1)))),
      fetch: async (at) => ({
        kind: "ok",
        payload: {
          meta: { api_version: "v1", generated_at: new Date(at - 1_000).toISOString() },
          data: {
            scheduled_reset: {
              id,
              status: "scheduled",
              reset_type: "regular",
              announced_at: "2026-12-29T00:58:05.000Z",
              scheduled_for: "2026-12-30T08:00:00Z",
              text: "@reader We will reset again tomorrow",
              source: {
                type: "x_post",
                author: "thsottiaux",
                url: `https://x.com/thsottiaux/status/${id}`,
              },
            },
            latest_reset: null,
          },
        },
      }),
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "unknown" },
      }),
    };
    advance(seen);
    const first = await runResetCheck(reader);
    if (!older.state.notice) throw new Error("Expected the earlier timed post");
    expect(first.state.notice?.id).toBe(older.state.notice.id);
    expect(first.state.reason).toBe("tracker-dispute");
    const day = currentResetDay(first.state, seen);
    if (!day) throw new Error("Expected a visible day despite the older dispute");
    expect(day).toMatchObject({ id, date: "2026-12-29", deadline: null });
    expect(JSON.stringify(writes)).not.toContain("@reader");
    advance(seen + 3 * tick);
    expect((await runResetCheck(reader)).checked).toBe(false);
    advance(seen + 4 * tick);
    const next = await runResetCheck(reader);
    expect(next.checked).toBe(true);
    expect(currentResetDay(next.state, seen + 5 * tick)).toEqual(day);
    expect(writes).toHaveLength(3);

    // The unattended notices tick reads this cache without any recommendation call.
    const reopen = () => resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(writes.at(-1))));
    const recovered = resetDayEvents(reopen(), seen + 5 * tick);
    expect(recovered).toEqual([
      expect.objectContaining({
        eventId: day.eventId,
        eligible: true,
        evidenceUntil: seen + 9 * tick - 1_000,
        deadline: null,
      }),
    ]);
    advance(seen + 8 * tick);
    const withdrawn = await runResetCheck({
      ...reader,
      fetch: async (at) => ({
        kind: "ok",
        payload: {
          meta: { api_version: "v1", generated_at: new Date(at).toISOString() },
          data: { scheduled_reset: null, latest_reset: null },
        },
      }),
    });
    expect(withdrawn.checked).toBe(true);
    const changes = resetDayEvents(reopen(), seen + 8 * tick);
    expect(changes).toEqual([
      expect.objectContaining({ eventId: day.eventId, eligible: false, evidenceUntil: null }),
      expect.objectContaining({
        status: "withdrawn",
        changedAt: seen + 8 * tick,
        eligible: true,
        evidenceUntil: seen + 13 * tick,
      }),
    ]);
    expect(changes[1]?.eventId).not.toBe(day.eventId);
    expect(resetDayEvents(reopen(), seen + 13 * tick).every((event) => !event.eligible)).toBe(true);
  });

  test("a restart preserves the due time and a missed check catches up once", async () => {
    const { io, calls, writes, advance } = example();
    const first = await runResetCheck(io);
    expect(first.state.notice).toMatchObject({
      id: POST,
      firstSeenAt: START,
      status: "scheduled",
      deadline: Date.parse(DUE),
    });
    advance(first.state.nextCheckAt - 1);
    expect((await runResetCheck({ ...io })).checked).toBe(false);
    expect(writes).toHaveLength(1);
    const resume = first.state.nextCheckAt + 60_000;
    advance(resume);
    const after = await runResetCheck({ ...io });
    expect(after.checked).toBe(true);
    expect(after.state.notice?.firstSeenAt).toBe(START);
    expect(after.state.lastSuccessAt).toBe(resume);
    expect((await runResetCheck(io)).checked).toBe(false);
    expect(calls).toEqual([START, resume]);
    expect(writes).toHaveLength(2);
  });

  test("an enrolled check refreshes an agreed notice before the earlier evidence expires", async () => {
    const { io, advance, calls } = example();
    // Our first installed check completed 479 ms after the minute boundary.
    // A tick immediately before the old five-minute due time had skipped it.
    const tick = 60_000;
    const startedAt = START - 479;
    const first = await runResetCheck(io);
    expect(first.state.corroboratedUntil).toBe(START + 5 * tick);
    for (const index of [1, 2, 3]) {
      advance(startedAt + index * tick);
      expect((await runResetCheck(io)).checked).toBe(false);
    }
    const next = startedAt + 4 * tick;
    advance(next);
    const refreshed = await runResetCheck(io);
    expect(refreshed.checked).toBe(true);
    expect(calls).toEqual([START, next]);
    expect(refreshed.state.corroboratedUntil).toBe(next + 5 * tick);
    expect(refreshed.state.notice?.firstSeenAt).toBe(START);
  });

  test("an early refresh respects the shared cache and the mirror's shorter validity", async () => {
    const { io, calls } = example();
    const tick = 60_000;
    const validUntil = START + 2 * tick;
    const first = await runResetCheck({
      ...io,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), validUntil: new Date(validUntil).toISOString() },
      }),
    });
    expect(first.state.corroboratedUntil).toBe(validUntil);
    expect(first.state.nextCheckAt).toBe(START + tick);
    expect(calls).toEqual([START]);
  });

  test("an unavailable source keeps its failure through backoff and then recovers", async () => {
    const { io, advance, calls } = example();
    const failed = await runResetCheck({
      ...io,
      fetch: async () => ({ kind: "error", reason: "network" }),
    });
    expect(failed.state.health).toBe("error");
    expect(failed.state.lastSuccessAt).toBeNull();
    expect(failed.state.nextCheckAt).toBeGreaterThan(START);
    const skipped = await runResetCheck(io);
    expect(skipped.checked).toBe(false);
    expect(skipped.state.health).toBe("error");
    expect(calls).toHaveLength(0);
    advance(failed.state.nextCheckAt);
    expect((await runResetCheck(io)).state.health).toBe("ok");
    expect(calls).toEqual([failed.state.nextCheckAt]);
  });

  test("preview checks both public sources without reading or overwriting stored history", async () => {
    const { io, writes, calls } = example();
    const result = await runResetCheck(
      {
        ...io,
        read: async () => {
          throw new Error("unexpected read");
        },
      },
      "preview"
    );
    expect(result.state.corroboration).toBe("agreed");
    expect(result.state.confidence).toBe("single-source");
    // Cap the mirror's longer validity to the lifetime of the primary reading.
    expect(result.state.corroboratedUntil).toBe(START + 5 * 60_000);
    expect(result.state.notice?.deadline).toBe(Date.parse(DUE));
    expect(writes).toHaveLength(0);
    expect(calls).toEqual([START]);
  });

  test.each([
    ["stale", { staleSince: POSTED }, "unavailable"],
    ["expired", { validUntil: POSTED }, "unavailable"],
    ["future", { calculatedAt: DUE }, "unavailable"],
    ["unhealthy", { sourceHealth: ["delayed"] }, "unavailable"],
    ["different announcement", { answer: { ...forecast(START).answer, posts: [] } }, "disagreed"],
    ["different time", { answer: { ...forecast(START).answer, deadline: POSTED } }, "disagreed"],
    ["withdrawal", { publicationState: "withdrawn" }, "disagreed"],
  ] as const)("drops agreement after %s on the second feed", async (_, change, expected) => {
    const { io, advance } = example();
    const first = await runResetCheck(io);
    const next = first.state.nextCheckAt;
    advance(next);
    const { state } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "ok", payload: { ...forecast(next), ...change } }),
    });
    expect(state.corroboration).toBe(expected);
    if (expected === "disagreed") {
      expect(state.health).toBe("conflict");
      expect(state.reason).toBe("tracker-dispute");
      expect(state.notice?.status).toBe("uncertain");
      expect(state.notice?.deadline).toBe(Date.parse(DUE));
    } else {
      expect(state.health).toBe("ok");
      expect(state.notice?.status).toBe("scheduled");
    }
    expect(state.corroboratedUntil).toBeUndefined();
    expect(state.notice?.firstSeenAt).toBe(START);
  });

  test("refreshes a live primary before expiry while an unrelated hint keeps agreement suspended", async () => {
    const { io, advance, calls } = example();
    const tick = 60_000;
    const hint: ResetCheckIo["beacon"] = async (at) => ({
      kind: "ok",
      payload: {
        ...forecast(at),
        publicationState: "hinted",
        answer: {
          state: "hinted",
          deadline: null,
          posts: [],
        },
      },
    });
    const check = () => runResetCheck({ ...io, beacon: hint });
    const { state } = await check();
    expect(state.health).toBe("conflict");
    expect(state.corroboratedUntil).toBeUndefined();
    expect(state.nextCheckAt).toBeGreaterThanOrEqual(START + tick);
    advance(START + 4 * tick);
    const replacement = await check();
    expect(replacement.checked).toBe(true);
    expect(replacement.state.cursor).toBe(START + 4 * tick);
    expect(replacement.state.notice?.status).toBe("uncertain");
    expect(replacement.state.corroboratedUntil).toBeUndefined();
    expect(calls).toEqual([START, START + 4 * tick]);
    advance(replacement.state.nextCheckAt);
    const retryAt = START + 40 * tick;
    const failure = await runResetCheck({
      ...io,
      beacon: hint,
      fetch: async () => ({ kind: "error", reason: "network", retryAt }),
    });
    expect(failure.state.nextCheckAt).toBeGreaterThanOrEqual(retryAt);
  });

  test("a dispute needs a fresh primary and renewed agreement even after a restart", async () => {
    const { io, advance } = example();
    const { state: disputed } = await runResetCheck({
      ...io,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "withdrawn" },
      }),
    });
    expect(disputed.notice?.status).toBe("uncertain");
    advance(disputed.nextCheckAt);
    const { state: repeated } = await runResetCheck({ ...io, fetch: async () => feed(START) });
    expect(repeated.notice?.status).toBe("uncertain");
    expect(repeated.corroboratedUntil).toBeUndefined();
    advance(repeated.nextCheckAt);
    const { state: missing } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "error", reason: "network" }),
    });
    expect(missing.notice?.status).toBe("uncertain");
    advance(missing.nextCheckAt);
    const { state: restored } = await runResetCheck(io);
    expect(restored).toMatchObject({
      health: "ok",
      reason: null,
      corroboration: "agreed",
      notice: { status: "scheduled", firstSeenAt: START, id: POST },
    });
  });

  test("an old mirror withdrawal cannot reopen a recovered dispute across restarts and outages", async () => {
    const { io, advance } = example();
    const withdrawal = { ...forecast(START), publicationState: "withdrawn" };
    const stale = async () => ({ kind: "ok" as const, payload: withdrawal });
    const { state: lost } = await runResetCheck({ ...io, beacon: stale });
    expect(lost.notice?.status).toBe("uncertain");
    advance(lost.nextCheckAt);
    const { state: agreed } = await runResetCheck(io);
    expect(agreed.corroboration).toBe("agreed");
    let saved = agreed;
    for (const beacon of [
      stale,
      async () => ({ kind: "error" as const, reason: "network" as const }),
      stale,
    ]) {
      advance(Math.max(saved.nextCheckAt, saved.beaconBackoff?.until ?? 0));
      const before = structuredClone(saved);
      const { state: replay } = await runResetCheck({ ...io, read: async () => before, beacon });
      expect(replay.notice).toEqual(agreed.notice);
      expect(replay.corroboration).toBe("unavailable");
      expect(replay.corroboratedUntil).toBeUndefined();
      saved = replay;
    }
    advance(saved.nextCheckAt);
    const { state: restored } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "ok", payload: forecast(agreed.checkedAt) }),
    });
    expect(restored.corroboration).toBe("agreed");
    advance(restored.nextCheckAt);
    const { state: later } = await runResetCheck({
      ...io,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "withdrawn" },
      }),
    });
    expect(later.notice).toMatchObject({ status: "uncertain", disputedAt: later.checkedAt });
  });

  test("an identical mirror withdrawal cannot move its own recovery boundary", async () => {
    const { io, advance } = example();
    const beacon = async () => ({
      kind: "ok" as const,
      payload: { ...forecast(START), publicationState: "withdrawn" },
    });
    const { state: first } = await runResetCheck({ ...io, beacon });
    advance(first.nextCheckAt);
    const { state: repeated } = await runResetCheck({ ...io, beacon });
    expect(repeated.notice).toEqual(first.notice);
    advance(repeated.nextCheckAt);
    const { state: renewed } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "ok", payload: forecast(START + 1) }),
    });
    expect(renewed.corroboration).toBe("agreed");
  });

  test("a cached schedule cannot extend agreement beyond primary freshness or the deadline", async () => {
    const { io, advance } = example();
    advance(Date.parse(DUE) - 2 * 60_000);
    const { state: near } = await runResetCheck(io);
    expect(near.corroboratedUntil).toBe(Date.parse(DUE));
    advance(near.nextCheckAt);
    const { state: repeated } = await runResetCheck({
      ...io,
      fetch: async () => feed(near.checkedAt),
    });
    expect(repeated.corroboration).not.toBe("agreed");
    expect(repeated.corroboratedUntil).toBeUndefined();
    expect(repeated.lastSuccessAt).toBe(near.checkedAt);
  });

  test.each(["empty", "wrong-time"])(
    "a newer corroborated schedule recovers from %s",
    async (kind) => {
      const { io, advance } = example();
      const { state: first } = await runResetCheck(io);
      advance(first.nextCheckAt);
      const { state: lost } = await runResetCheck({
        ...io,
        beacon: async () => ({ kind: "error", reason: "network" }),
        fetch: async (at) => {
          const result = feed(at);
          if (result.kind !== "ok") throw new Error("missing fixture");
          const value = result.payload as {
            data: { scheduled_reset: { scheduled_for: string } | null };
          };
          if (kind === "empty") value.data.scheduled_reset = null;
          else if (value.data.scheduled_reset)
            value.data.scheduled_reset.scheduled_for = new Date(
              Date.parse(DUE) + 60_000
            ).toISOString();
          return result;
        },
      });
      expect(lost.notice?.status).toBe("uncertain");
      let saved = lost;
      for (const calculated of [lost.checkedAt - 1, lost.checkedAt]) {
        advance(Math.max(saved.nextCheckAt, saved.beaconBackoff?.until ?? 0));
        const restored = structuredClone(saved);
        const { state: replay } = await runResetCheck({
          ...io,
          read: async () => restored,
          beacon: async () => ({ kind: "ok", payload: forecast(calculated) }),
        });
        expect(replay.corroboration).toBe("unavailable");
        expect(replay.notice).toMatchObject({ status: "uncertain", disputedAt: lost.checkedAt });
        saved = replay;
      }
      advance(saved.nextCheckAt);
      const { state } = await runResetCheck(io);
      expect(state).toMatchObject({
        health: "ok",
        corroboration: "agreed",
        notice: { status: "scheduled", deadline: Date.parse(DUE), firstSeenAt: START },
      });
    }
  );

  test("a later primary withdrawal moves the recovery boundary even while suspended", async () => {
    const { io, advance } = example();
    const { state: first } = await runResetCheck(io);
    const withoutSchedule: ResetCheckIo = {
      ...io,
      fetch: async (at) => {
        const result = feed(at);
        if (result.kind !== "ok") throw new Error("missing fixture");
        (result.payload as { data: { scheduled_reset: unknown } }).data.scheduled_reset = null;
        return result;
      },
    };
    advance(first.nextCheckAt);
    const { state: lost } = await runResetCheck(withoutSchedule);
    advance(lost.nextCheckAt);
    const { state: again } = await runResetCheck(withoutSchedule);
    advance(again.nextCheckAt);
    const { state: replayed } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "ok", payload: forecast(again.checkedAt - 1) }),
    });
    expect(replayed.notice).toMatchObject({ status: "uncertain", disputedAt: again.checkedAt });
    expect(replayed.corroboration).toBe("unavailable");
  });

  test("a stored primary suspension without a generation uses its recorded update time", async () => {
    const { io, advance } = example();
    const { state: first } = await runResetCheck(io);
    const legacy = structuredClone(first);
    if (!legacy.notice) throw new Error("missing notice");
    legacy.notice.status = "uncertain";
    legacy.notice.suspendedFor = "withdrawn";
    legacy.reason = "withdrawn";
    legacy.health = "unknown";
    delete legacy.corroboratedUntil;
    legacy.corroboration = "unavailable";
    advance(legacy.nextCheckAt);
    const { state: replay } = await runResetCheck({
      ...io,
      read: async () => legacy,
      beacon: async () => ({ kind: "ok", payload: forecast(START) }),
    });
    expect(replay.corroboration).toBe("unavailable");
    advance(replay.nextCheckAt);
    const { state: renewed } = await runResetCheck(io);
    expect(renewed.corroboration).toBe("agreed");
  });

  test("a mirror withdrawal during a primary outage still suspends the same post", async () => {
    const { io, advance } = example();
    const { state: first } = await runResetCheck(io);
    advance(first.nextCheckAt);
    const { state: lost } = await runResetCheck({
      ...io,
      fetch: async () => ({ kind: "error", reason: "network" }),
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "withdrawn" },
      }),
    });
    expect(lost.notice).toMatchObject({ status: "uncertain", disputedAt: first.nextCheckAt });
    expect(lost.failures).toBe(1);
    advance(lost.nextCheckAt);
    const { state } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "ok", payload: forecast(START) }),
    });
    expect(state.notice?.status).toBe("uncertain");
    expect(state.corroboratedUntil).toBeUndefined();
  });

  test("a revised deadline for the disputed post still needs agreement", async () => {
    const { io, advance } = example();
    const due = "2026-12-25T22:00:00.000Z";
    const revision = async (at: number) => feed(at, due, "Codex reset before 2 PM Pacific.");
    const { state: disputed } = await runResetCheck({
      ...io,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "withdrawn" },
      }),
    });
    advance(disputed.nextCheckAt);
    const { state: revised } = await runResetCheck({
      ...io,
      fetch: revision,
      beacon: async () => ({ kind: "error", reason: "network" }),
    });
    expect(revised.notice).toMatchObject({
      id: POST,
      status: "uncertain",
      deadline: Date.parse(due),
      firstSeenAt: START,
    });
    expect(revised.health).not.toBe("ok");
    advance(revised.nextCheckAt);
    const { state: restored } = await runResetCheck({
      ...io,
      fetch: revision,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), answer: { ...forecast(at).answer, deadline: due } },
      }),
    });
    expect(restored).toMatchObject({
      corroboration: "agreed",
      health: "ok",
      notice: { status: "scheduled", deadline: Date.parse(due) },
    });
  });

  test("after a restart a matching but older or equally dated mirror cannot undo a withdrawal", async () => {
    const { io, advance } = example();
    const { state: scheduled } = await runResetCheck(io);
    const withdrawal = scheduled.nextCheckAt;
    advance(withdrawal);
    const { state: disputed } = await runResetCheck({
      ...io,
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "withdrawn" },
      }),
    });
    let last = disputed;
    for (const generation of [START, withdrawal]) {
      advance(last.nextCheckAt);
      const { state } = await runResetCheck({
        ...io,
        read: async () => structuredClone(last),
        beacon: async () => ({ kind: "ok", payload: forecast(generation) }),
      });
      expect(state.notice?.status).toBe("uncertain");
      expect(state.corroboratedUntil).toBeUndefined();
      last = state;
    }
    advance(last.nextCheckAt);
    const { state } = await runResetCheck(io);
    expect(state.notice?.status).toBe("scheduled");
    expect(state.corroboration).toBe("agreed");
  });

  test("a cached primary older than or equal to a withdrawal cannot restore a disputed post", async () => {
    const minute = 60_000;
    const withdrawal = Date.parse(DUE) - 4 * minute;
    const { io, advance } = example();
    advance(withdrawal);
    const { state: disputed } = await runResetCheck({
      ...io,
      fetch: async () => feed(withdrawal - 2 * minute),
      beacon: async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), publicationState: "withdrawn" },
      }),
    });
    expect(disputed.notice).toMatchObject({ status: "uncertain", disputedAt: withdrawal });
    let prior = disputed;
    for (const generation of [withdrawal - minute, withdrawal]) {
      advance(prior.nextCheckAt);
      const { state } = await runResetCheck({
        ...io,
        read: async () => structuredClone(prior),
        fetch: async () => feed(generation),
      });
      expect(state.cursor).toBe(generation);
      expect(state.notice?.status).toBe("uncertain");
      expect(state.corroboratedUntil).toBeUndefined();
      prior = state;
    }
    advance(prior.nextCheckAt);
    const { state: restored } = await runResetCheck(io);
    expect(restored.notice?.status).toBe("scheduled");
    expect(restored.corroboration).toBe("agreed");
  });

  test("a failed secondary never removes primary evidence or leaves agreement behind", async () => {
    const { io, advance } = example();
    const first = await runResetCheck(io);
    advance(first.state.nextCheckAt);
    const { state } = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "error", reason: "network" }),
    });
    expect(state.health).toBe("ok");
    expect(state.corroboration).toBe("unavailable");
    expect(state.corroboratedUntil).toBeUndefined();
  });

  test("a rate limit from the second tracker pauses only that reader across a restart", async () => {
    const { io, advance, calls } = example();
    const retryAt = START + 10 * 60_000;
    const first = await runResetCheck({
      ...io,
      beacon: async () => ({ kind: "error", reason: "rate-limit", retryAt }),
    });
    advance(first.state.nextCheckAt);
    const skipped = await runResetCheck({
      ...io,
      beacon: async () => {
        throw new Error("too soon");
      },
    });
    expect(calls).toEqual([START, first.state.nextCheckAt]);
    expect(skipped.state.corroboration).toBe("unavailable");
    advance(retryAt);
    expect((await runResetCheck(io)).state.corroboration).toBe("agreed");
  });

  test("a repeated response from a previously failed tracker never adds quota", async () => {
    const { io, advance } = example();
    const first = await runResetCheck(io);
    advance(first.state.nextCheckAt);
    const { state } = await runResetCheck({
      ...io,
      fetch: async () => ({ kind: "error", reason: "http" }),
    });
    expect(state.health).toBe("error");
    expect(state.corroboration).toBe("unavailable");
    expect(state.corroboratedUntil).toBeUndefined();
  });

  test("a rejected cache read never initiates a public request", async () => {
    const { io, calls, writes } = example();
    const failure = new Error("unsafe cache");
    const broken = {
      ...io,
      read: async () => {
        throw failure;
      },
    };
    await expect(runResetCheck(broken)).rejects.toThrow(failure);
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  test("a clock rollback during a request cannot produce a backdated confirmation", async () => {
    const { io, writes, advance } = example();
    const check = runResetCheck({
      ...io,
      fetch: async (at) => {
        advance(at - 1);
        return feed(at);
      },
    });
    await expect(check).rejects.toThrow("clock regressed");
    expect(writes).toHaveLength(0);
  });

  test("a clock set behind a saved check never treats the future as usable evidence", async () => {
    const { io, calls, advance } = example();
    await runResetCheck(io);
    advance(START - 1);
    await expect(runResetCheck(io)).rejects.toThrow("clock regressed");
    expect(calls).toEqual([START]);
  });

  test("a failed write cannot pass as a successful update", async () => {
    const { io } = example();
    const failure = new Error("not written");
    const broken = {
      ...io,
      write: async () => {
        throw failure;
      },
    };
    await expect(runResetCheck(broken)).rejects.toThrow(failure);
  });
});
