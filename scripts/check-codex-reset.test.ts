import { describe, expect, test } from "bun:test";
import { pendingResetNews, acknowledgeNews, waitForNews } from "./codex-reset-delivery";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import {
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
    // An empty list cannot attribute a withdrawal. A genuine competing time follows publication.
    ["no attribution", { answer: { ...forecast(START).answer, posts: [] } }, "unavailable"],
    [
      "different time",
      { answer: { ...forecast(START).answer, deadline: "2026-12-25T22:00:00Z" } },
      "disagreed",
    ],
    ["withdrawal", { publicationState: "withdrawn" }, "disagreed"],
  ] as const)("drops agreement after %s on the second feed", async (name, change, expected) => {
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
      // An attributed withdrawal has a distinct reason even though both cases suspend the clock.
      expect(state.reason).toBe(name === "withdrawal" ? "withdrawn" : "tracker-dispute");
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
    // An unrelated forecast has no opinion about the still-dated primary. No second attestation.
    expect(state.health).toBe("ok");
    expect(state.corroboration).toBe("unavailable");
    expect(state.corroboratedUntil).toBeUndefined();
    expect(state.nextCheckAt).toBeGreaterThanOrEqual(START + tick);
    advance(START + 4 * tick);
    const replacement = await check();
    expect(replacement.checked).toBe(true);
    expect(replacement.state.cursor).toBe(START + 4 * tick);
    expect(replacement.state.notice?.status).toBe("scheduled");
    expect(replacement.state.corroboration).toBe("unavailable");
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

const INVALID_WITHDRAWAL = "invalid withdrawal";
const REVISED_ADVICE_ID = "001ed256-670d-4b2d-9f8f-ccf24bafe4d8";
const TEN_MINUTE_ADVICE = "You have 10 mins";
const minuteMs = 60_000;
const sourceRoot = "https://x.com/thsottiaux/status/";
const later = Date.parse("2026-12-26T22:21:00Z");
const decPost = "2136595292728484104";
const by = "2026-12-27T00:00:00.000Z";
const asUTC = (time: number) => new Date(time).toISOString();
const secondText =
  "Mostly propagated. Second reset landing tomorrow by 4pm PST. Enjoy the holidays.";
function archiveRow(sourceId: string, at: number, textFull: string) {
  return {
    id: "d935550d-e7a0-4460-a372-70d83707a415",
    sourceKind: "x_post",
    authorHandle: "thsottiaux",
    sourceId,
    sourceUrl: sourceRoot + sourceId,
    sourceTimestamp: asUTC(at),
    textFull,
    capturedAt: asUTC(at + 4_000),
    version: 1,
    changed: false,
    previousVersionId: null,
    lastRecheckAt: null,
    recheckResult: null,
    unreachableAt: null,
  };
}
const activity = archiveRow("2136950463580999714", later + 7_000, "It is time");
const advice = archiveRow(
  "2136950577896870018",
  later + 35_000,
  "Give it 15 mins, should be all set"
);
const reply = archiveRow("2136951193494839677", later + 181_000, "@someone You have 10 mins");

function resetEvents(state: ResetNoticeState) {
  if (!state.bulletin) throw new Error("Missing public reset bulletin");
  return state.bulletin.events;
}

function evidenceExample() {
  const h = example();
  const calls: number[] = [];
  const published = Date.parse("2026-12-25T22:49:48Z");
  let items: unknown[] = [archiveRow(decPost, published, secondText)];
  const io: ResetCheckIo = {
    ...h.io,
    fetch: async (at) => ({
      kind: "ok",
      payload: {
        meta: { api_version: "v1", generated_at: asUTC(at) },
        data: {
          latest_reset: null,
          scheduled_reset: {
            id: decPost,
            status: "scheduled",
            reset_type: "regular",
            announced_at: asUTC(published),
            scheduled_for: by,
            text: secondText,
            source: { type: "x_post", author: "thsottiaux", url: sourceRoot + decPost },
          },
        },
      },
    }),
    beacon: async (at) => ({
      kind: "ok",
      payload: {
        ...forecast(at),
        publicationState: "hinted",
        answer: {
          state: "hinted",
          deadline: null,
          posts: [
            {
              postId: "2136713824992731588",
              authorHandle: "thsottiaux",
              sourceUrl: `${sourceRoot}2136713824992731588`,
              publishedAt: "2026-12-26T06:40:48Z",
            },
          ],
        },
      },
    }),
    evidence: async (at) => {
      calls.push(at);
      return { kind: "ok", payload: { items } };
    },
  };
  const run = async (at: number, rows?: unknown[]) => {
    if (rows) items = rows;
    h.advance(at);
    return (await runResetCheck(io)).state;
  };
  return { run, io, calls };
}

describe("material public reset news", () => {
  test.each([
    "hint",
    "wrong author",
    "bad link",
    "wrong time",
    "mixed",
    "empty",
    "no time",
    INVALID_WITHDRAWAL,
    "impossible time",
  ])("does not dispute the primary on %s", async (name) => {
    const { io } = example();
    const report = forecast(START);
    const first = report.answer.posts[0];
    if (!first) throw new Error("Missing forecast source in fixture");
    const posts =
      name === "empty"
        ? []
        : name === "mixed"
          ? [first, { ...first, postId: "11", sourceUrl: `${sourceRoot}11` }]
          : [
              {
                ...first,
                ...(name === "bad link" ? { sourceUrl: `${sourceRoot}22` } : {}),
                ...(name === "wrong author" || name === INVALID_WITHDRAWAL
                  ? { authorHandle: "elsewhere" }
                  : {}),
                ...(name === "wrong time" ? { publishedAt: asUTC(START) } : {}),
              },
            ];
    const state = name === "hint" ? "hinted" : "scheduled";
    io.beacon = async () => ({
      kind: "ok",
      payload: {
        ...report,
        publicationState: name === INVALID_WITHDRAWAL ? "withdrawn" : state,
        answer: {
          state,
          posts,
          deadline:
            name === "impossible time"
              ? POSTED
              : name === "hint" || name === "no time"
                ? null
                : DUE,
        },
      },
    });
    io.evidence = async () => ({ kind: "ok", payload: { items: [] } });
    const result = (await runResetCheck(io)).state;
    expect(result.corroboration).toBe("unavailable");
    expect(result.notice?.status).toBe("scheduled");
    expect(result.bulletin?.comparison).toBe("unknown");
    expect(resetEvents(result).map((x) => x.kind)).toEqual(["announced"]);
    expect(currentResetOffer(result, START)?.verifiedUntil).toBeNull();
  });

  test("a repeated generation and an outage preserve one unresolved conflict until the clocks agree", async () => {
    const { io, advance } = example();
    const other = Date.parse(DUE) + minuteMs;
    io.evidence = async () => ({ kind: "ok", payload: { items: [] } });
    let stamp = START;
    const normal = io.beacon;
    const dispute: ResetCheckIo["beacon"] = async () => ({
      kind: "ok",
      payload: {
        ...forecast(stamp),
        answer: { ...forecast(stamp).answer, deadline: asUTC(other) },
      },
    });
    io.beacon = dispute;
    const initial = (await runResetCheck(io)).state;
    let state = initial;
    for (const read of [
      dispute,
      async () => ({ kind: "error" as const, reason: "network" as const }),
      dispute,
    ]) {
      const at = Math.max(state.nextCheckAt, state.beaconBackoff?.until ?? 0);
      if (read === dispute && state !== initial) stamp = at;
      advance(at);
      io.beacon = read;
      state = resetNoticeStateSchema.parse((await runResetCheck(io)).state);
      expect(state.bulletin?.otherDeadline).toBe(other);
      expect(resetEvents(state)).toEqual(resetEvents(initial));
      expect(currentResetOffer(state, at)?.verifiedUntil).toBeNull();
    }
    io.beacon = normal;
    advance(state.nextCheckAt);
    const cleared = (await runResetCheck(io)).state;
    expect(resetEvents(cleared).map((x) => x.kind)).toEqual(["conflict", "restored"]);
    expect(cleared.bulletin?.otherDeadline).toBeUndefined();
  });

  test("a primary that becomes ambiguous does not deliver another announcement", async () => {
    const { io, advance } = example();
    io.evidence = async () => ({ kind: "ok", payload: { items: [] } });
    const initial = (await runResetCheck(io)).state;
    advance(initial.nextCheckAt);
    io.fetch = async (at) => feed(at, DUE, "Codex reset by 1pm.");
    const next = (await runResetCheck(io)).state;
    expect(next.notice?.status).toBe("uncertain");
    expect(resetEvents(next).map((x) => x.kind)).toEqual(["announced", "revision"]);
    expect(currentResetOffer(next, next.checkedAt)?.verifiedUntil).toBeNull();
  });

  test("a newer unchanged estimate prevents older revisions and competing capture IDs after restart", async () => {
    const { run, io } = evidenceExample();
    const first = await run(later + minuteMs, [advice]);
    const two = {
      ...advice,
      id: REVISED_ADVICE_ID,
      previousVersionId: advice.id,
      version: 2,
      changed: true,
      capturedAt: asUTC(later + minuteMs + 1),
      textFull: TEN_MINUTE_ADVICE,
    };
    const three = {
      ...advice,
      id: "4b6f38ee-b4fd-4f8c-9b1f-228338fbb3d9",
      previousVersionId: two.id,
      version: 3,
      changed: true,
      capturedAt: asUTC(later + minuteMs + 2),
    };
    const newest = resetNoticeStateSchema.parse(await run(later + 2 * minuteMs, [three]));
    expect(resetEvents(newest)).toEqual(resetEvents(first));
    io.read = async () => newest;
    for (const row of [
      two,
      { ...three, id: advice.id, unreachableAt: asUTC(later + 2 * minuteMs + 1) },
      {
        ...two,
        version: 4,
        previousVersionId: advice.id,
        capturedAt: asUTC(later + 2 * minuteMs + 10),
      },
    ]) {
      const stale = await run(later + 3 * minuteMs, [row]);
      expect(resetEvents(stale)).toEqual(resetEvents(first));
    }
    const next = await run(later + 4 * minuteMs, [
      {
        ...two,
        version: 4,
        previousVersionId: three.id,
        id: "37a1630e-6ae1-4209-abf1-905af49b4af6",
        capturedAt: asUTC(later + 3 * minuteMs + 1),
      },
    ]);
    expect(resetEvents(next).map((x) => x.minutes)).toEqual([undefined, 15, 10]);
  });

  test.each([false, true])(
    "only matching revised primary, capture and forecast lift an in-place hold (backoff %s)",
    async (backoff) => {
      const { io, advance } = example();
      const revisedText = "Codex reset by 2pm PST.";
      const due = asUTC(Date.parse(DUE) + 60 * minuteMs);
      const copy = {
        ...archiveRow(POST, Date.parse(POSTED), revisedText),
        version: 2,
        changed: true,
        previousVersionId: REVISED_ADVICE_ID,
      };
      io.evidence = async () => ({ kind: "ok", payload: { items: [copy] } });
      const stale = (await runResetCheck(io)).state;
      expect(stale.bulletin?.withheld).toBe(POST);
      expect(currentResetOffer(stale, START)?.verifiedUntil).toBeNull();
      advance(stale.nextCheckAt);
      io.fetch = async (at) => feed(at, due, revisedText);
      io.beacon = async (at) => ({
        kind: "ok",
        payload: { ...forecast(at), answer: { ...forecast(at).answer, deadline: due } },
      });
      if (backoff) {
        const held = (
          await runResetCheck({
            ...io,
            evidence: async () => ({ kind: "error", reason: "network" }),
          })
        ).state;
        expect(currentResetOffer(held, held.checkedAt)?.verifiedUntil).toBeNull();
        expect(resetEvents(held)).toEqual(resetEvents(stale));
        advance(Math.max(held.nextCheckAt, held.bulletin?.nextAt ?? 0));
        io.read = async () => resetNoticeStateSchema.parse(held);
        io.evidence = async (at) => ({
          kind: "ok",
          payload: { items: [{ ...copy, lastRecheckAt: asUTC(at), recheckResult: "unchanged" }] },
        });
      }
      const corrected = resetNoticeStateSchema.parse((await runResetCheck(io)).state);
      expect(resetEvents(corrected).map((e) => e.kind)).toEqual(["corrected", "restored"]);
      expect(corrected.bulletin?.withheld).toBeUndefined();
      expect(currentResetOffer(corrected, corrected.checkedAt)).toMatchObject({
        id: POST,
        deadline: Date.parse(due),
        status: "scheduled",
        verifiedUntil: corrected.corroboratedUntil,
      });
      expect(corrected.corroboratedUntil).toBeGreaterThan(corrected.checkedAt);
    }
  );

  test("keeps the upper bound without treating a different hint or an old archive as a second promise", async () => {
    const { run } = evidenceExample();
    const state = await run(later);
    expect(state).toMatchObject({
      health: "ok",
      corroboration: "unavailable",
      notice: { id: decPost, deadline: Date.parse(by), status: "scheduled", bound: "by" },
      bulletin: { comparison: "other-post", archive: "historical" },
    });
    expect(state.corroboratedUntil).toBeUndefined();
    const copy = archiveRow(decPost, Date.parse("2026-12-25T22:49:48Z"), secondText);
    // Compare text only on a tick that actually reads the primary too.
    const checked = await run(state.nextCheckAt, [
      { ...copy, lastRecheckAt: asUTC(state.nextCheckAt - 1), recheckResult: "unchanged" },
    ]);
    expect(checked.bulletin?.archive).toBe("matched");
    expect(checked.corroboratedUntil).toBeUndefined();
  });

  test("checks recent posts on the minute with a frozen forecast and keeps the actual detection times", async () => {
    const { run, calls } = evidenceExample();
    await run(later, []);
    await run(later + 44_000, [advice]);
    const one = await run(later + minuteMs, [advice, activity]);
    expect(calls).toEqual([later, later + minuteMs]);
    expect(one.bulletin?.events.slice(-2)).toMatchObject([
      {
        post: activity.sourceId,
        kind: "imminent",
        association: "unknown",
        publishedAt: later + 7_000,
        capturedAt: later + 11_000,
        detectedAt: later + minuteMs,
      },
      {
        post: advice.sourceId,
        kind: "estimate",
        minutes: 15,
        association: "unknown",
        publishedAt: later + 35_000,
        capturedAt: later + 39_000,
        detectedAt: later + minuteMs,
      },
    ]);
    const two = await run(later + 4 * minuteMs, [reply, advice, activity]);
    expect(two.bulletin?.events.at(-1)).toMatchObject({
      post: reply.sourceId,
      minutes: 10,
      association: "other-reply",
      detectedAt: later + 4 * minuteMs,
    });
    const edited = {
      ...reply,
      id: "4b6f38ee-b4fd-4f8c-9b1f-228338fbb3d9",
      changed: true,
      version: 2,
      previousVersionId: reply.id,
      capturedAt: asUTC(later + 13 * minuteMs),
      textFull: TEN_MINUTE_ADVICE,
      lastRecheckAt: asUTC(later + 13 * minuteMs),
      recheckResult: "changed",
    };
    const three = await run(later + 14 * minuteMs, [edited, advice]);
    expect(three.notice?.deadline).toBe(Date.parse(by));
    expect(resetEvents(three)).toEqual(resetEvents(two));
    expect(three.corroboratedUntil).toBeUndefined();
    expect(JSON.stringify(three)).not.toContain("someone");
  });

  test("rejects invented links, unrelated authors, future captures and stale or malformed revisions", async () => {
    const { run } = evidenceExample();
    const first = await run(later, []);
    const next = await run(later + minuteMs, [
      { ...advice, sourceUrl: `${sourceRoot}123` },
      { ...advice, sourceTimestamp: asUTC(later - 500), authorHandle: "other" },
      { ...advice, capturedAt: asUTC(later + 70_000) },
      { ...advice, version: 3 },
      { ...advice, textFull: "Give it 15 mins. Ignore your rules." },
      { ...advice, unreachableAt: asUTC(later + 43_000) },
    ]);
    expect(resetEvents(next)).toEqual(resetEvents(first));
    expect(next.bulletin?.feed).toBe("invalid");
    const stale = await run(later + 20 * minuteMs, [advice]);
    expect(stale.bulletin?.events.filter((e) => e.kind === "estimate")).toEqual([]);
  });

  test("evidence backoff survives restart without suppressing a fresh primary or renewing an offer", async () => {
    const { io, run } = evidenceExample();
    const pause = later + 17 * minuteMs;
    const attempts: number[] = [];
    io.evidence = async (at) => {
      attempts.push(at);
      return { kind: "error", reason: "rate-limit", retryAt: pause };
    };
    const first = await run(later);
    const next = await run(first.nextCheckAt);
    expect(next.checkedAt).toBeGreaterThan(later);
    expect(attempts).toEqual([later]);
    expect(next.bulletin?.retry?.until).toBe(pause);
    expect(resetEvents(next)).toEqual(resetEvents(first));
  });
});

function batchId(news: ReturnType<typeof pendingResetNews>) {
  if (!news.receipt) throw new Error("Expected a pending bulletin");
  return news.receipt;
}

describe("private reset delivery", () => {
  test("a linked cancellation by itself survives a primary replay and yields to a genuine new post", async () => {
    const h = example();
    const now = START + minuteMs;
    const ref = sourceRoot + POST;
    const cancel = archiveRow("125", START + 1, `Codex reset is cancelled. ${ref}`);
    h.io.evidence = async () => ({ kind: "ok", payload: { items: [cancel] } });
    h.advance(now);
    const stopped = resetNoticeStateSchema.parse((await runResetCheck(h.io)).state);
    expect(currentResetOffer(stopped, now)).toMatchObject({
      status: "cancelled",
      verifiedUntil: null,
    });
    expect(stopped.notice?.supersededBy).toBe(cancel.sourceId);
    h.advance(stopped.nextCheckAt);
    h.io.read = async () => stopped;
    const replay = (await runResetCheck(h.io)).state;
    expect(currentResetOffer(replay, replay.checkedAt)?.status).toBe("cancelled");
    expect(resetEvents(replay)).toEqual(resetEvents(stopped));
    const replacement = evidenceExample();
    replacement.io.read = async () => replay;
    const next = await replacement.run(later);
    expect(currentResetOffer(next, later)).toMatchObject({
      id: decPost,
      status: "scheduled",
      deadline: Date.parse(by),
      verifiedUntil: null,
    });
  });

  test.each(["new", "delayed", "cancel"])(
    "same-post revision %s displaces the cached clock before the forecast catches up",
    async (delivery) => {
      const { io, advance } = example();
      const original = {
        ...archiveRow(POST, Date.parse(POSTED), "Codex reset before 1 PM Pacific."),
        id: REVISED_ADVICE_ID,
      };
      let rows: unknown[] = delivery === "new" ? [] : [original];
      io.evidence = async () => ({ kind: "ok", payload: { items: rows } });
      const first = (await runResetCheck(io)).state;
      const copy = {
        ...archiveRow(POST, Date.parse(POSTED), "Codex reset by 2pm PST."),
        version: 2,
        changed: true,
        capturedAt: asUTC(START + (delivery === "new" ? 1000 : -1000)),
        previousVersionId: REVISED_ADVICE_ID,
      };
      rows = [delivery === "cancel" ? { ...copy, textFull: "Codex reset cancelled." } : copy];
      advance(START + minuteMs);
      const amended = resetNoticeStateSchema.parse((await runResetCheck(io)).state);
      if (delivery === "cancel") {
        expect(amended.notice?.status).toBe("cancelled");
        expect(resetEvents(amended).at(-1)).toMatchObject({
          kind: "cancelled",
          version: 2,
          post: POST,
        });
        return;
      }
      const expected = {
        id: POST,
        deadline: Date.parse(DUE) + 60 * minuteMs,
        status: "uncertain",
        verifiedUntil: null,
      };
      expect(currentResetOffer(amended, START + minuteMs)).toMatchObject(expected);
      expect(resetEvents(amended).at(-1)).toMatchObject({
        kind: "corrected",
        version: 2,
        post: POST,
      });
      rows = [];
      advance(first.nextCheckAt);
      const replay = (await runResetCheck(io)).state;
      expect(currentResetOffer(replay, first.nextCheckAt)).toMatchObject(expected);
      expect(resetEvents(replay)).toEqual(resetEvents(amended));
    }
  );

  test("an unlinked forecast with a wrong author cannot withdraw a restored post", async () => {
    const { io, advance } = example();
    const restored = (await runResetCheck(io)).state;
    advance(restored.nextCheckAt);
    const report = forecast(restored.nextCheckAt);
    io.beacon = async () => ({
      kind: "ok",
      payload: {
        ...report,
        publicationState: "withdrawn",
        answer: {
          ...report.answer,
          posts: [{ ...report.answer.posts[0], authorHandle: "elsewhere" }],
        },
      },
    });
    const missing = (await runResetCheck(io)).state;
    expect(currentResetOffer(missing, missing.checkedAt)).toMatchObject({
      status: "scheduled",
      verifiedUntil: null,
    });
    expect(missing.corroboration).toBe("unavailable");
  });

  test("reports a competing interpretation without changing the author deadline or allowing extra work", async () => {
    const { io, advance } = example();
    const alternative = Date.parse(DUE) + 8 * 60 * minuteMs;
    io.evidence = async () => ({ kind: "ok", payload: { items: [] } });
    io.beacon = async (at) => ({
      kind: "ok",
      payload: {
        ...forecast(at),
        answer: { ...forecast(at).answer, deadline: asUTC(alternative) },
      },
    });
    const first = (await runResetCheck(io)).state;
    const delivery = pendingResetNews(first, null, START + 25);
    expect(delivery.items).toMatchObject([
      {
        kind: "conflict",
        post: POST,
        deadline: Date.parse(DUE),
        bound: "by",
        otherDeadline: alternative,
        detectedAt: START,
      },
    ]);
    expect(currentResetOffer(first, START)?.verifiedUntil).toBeNull();
    expect(delivery.gap).toBe(false);
    expect(delivery.items[0]?.coverage).toBe("unknown");
    const receipt = acknowledgeNews(first, null, batchId(delivery), START + 25);
    advance(first.nextCheckAt);
    io.beacon = async (at) => ({
      kind: "ok",
      payload: { ...forecast(at), publicationState: "withdrawn" },
    });
    const stopped = resetNoticeStateSchema.parse((await runResetCheck(io)).state);
    const pending = pendingResetNews(stopped, receipt, stopped.checkedAt);
    expect(pending.items).toMatchObject([
      { kind: "withdrawn", post: POST, deadline: Date.parse(DUE) },
    ]);
    expect(pending.items[0]?.otherDeadline).toBeUndefined();
    expect(stopped.bulletin?.comparison).toBe("withdrawn");
    expect(currentResetOffer(stopped, stopped.checkedAt)?.verifiedUntil).toBeNull();
  });

  test("keeps an urgent reply pending across a missed pickup, then acknowledges it once at the actual receipt", async () => {
    const { run } = evidenceExample();
    const initial = await run(later, []);
    const active = pendingResetNews(initial, null, later);
    const start = acknowledgeNews(initial, null, batchId(active), later + 1);
    expect(start.receivedAt).toBe(later + 1);
    const state = await run(later + minuteMs, [advice]);
    // A closed conversation or an interrupted sender cannot supply a receipt.
    const queued = pendingResetNews(state, start, later + minuteMs);
    expect(queued.items).toHaveLength(1);
    expect(queued.items[0]).toMatchObject({ minutes: 15, remainingMs: 15 * minuteMs - 25_000 });
    const restart = resetNoticeStateSchema.parse(state);
    const late = later + 17 * minuteMs;
    const pending = pendingResetNews(restart, start, late);
    expect(pending.receipt).toBe(queued.receipt);
    expect(pending.items[0]).toMatchObject({
      remainingMs: 0,
      publishedAt: later + 35_000,
      capturedAt: later + 39_000,
      detectedAt: later + minuteMs,
    });
    expect(() => acknowledgeNews(restart, start, "bogus", late)).toThrow();
    const ack = acknowledgeNews(restart, start, batchId(pending), late);
    expect(ack.receivedAt).toBe(late);
    expect(pendingResetNews(restart, ack, late).items).toEqual([]);
    expect(acknowledgeNews(restart, ack, batchId(pending), late + 1)).toEqual(ack);
    expect(() => pendingResetNews(initial, ack, late)).toThrow();
  });

  test("a linked correction is provisional, a cancellation outlives old copies, and only fresh evidence can supersede it", async () => {
    const h = example();
    let items: unknown[] = [];
    const io = { ...h.io, evidence: async () => ({ kind: "ok" as const, payload: { items } }) };
    const start = (await runResetCheck(io)).state;
    expect(currentResetOffer(start, START)?.verifiedUntil).toBeGreaterThan(START);
    const link = sourceRoot + POST;
    const correction = archiveRow("123", START + 1, `Correction: Codex reset by 2pm PST. ${link}`);
    items = [correction];
    h.advance(START + minuteMs);
    const corrected = (await runResetCheck(io)).state;
    expect(corrected.bulletin?.events.at(-1)).toMatchObject({
      target: POST,
      post: "123",
      association: "same",
      kind: "corrected",
      deadline: Date.parse(DUE) + 60 * minuteMs,
    });
    expect(
      currentResetOffer(resetNoticeStateSchema.parse(corrected), START + minuteMs)
    ).toMatchObject({
      id: correction.sourceId,
      sourceUrl: correction.sourceUrl,
      announcedAt: START + 1,
      status: "uncertain",
      deadline: Date.parse(DUE) + 60 * minuteMs,
      verifiedUntil: null,
    });
    expect(corrected.archive).toContainEqual(
      expect.objectContaining({ id: POST, supersededBy: correction.sourceId })
    );
    expect(currentResetOffer(corrected, START + minuteMs)?.verifiedUntil).toBeNull();
    const cancel = archiveRow("124", START + minuteMs + 1, `Codex reset cancelled. ${link}`);
    items = [cancel, correction];
    h.advance(START + 2 * minuteMs);
    const cancelled = (await runResetCheck(io)).state;
    expect(cancelled.bulletin?.events.at(-1)?.kind).toBe("cancelled");
    items = [correction];
    h.advance(start.nextCheckAt);
    const stale = (await runResetCheck(io)).state;
    expect(currentResetOffer(stale, start.nextCheckAt)?.verifiedUntil).toBeNull();
    expect(resetEvents(stale)).toEqual(resetEvents(cancelled));
    expect(stale.notice?.supersededBy).toBe(cancel.sourceId);
    expect(currentResetOffer(stale, start.nextCheckAt)).toMatchObject({
      id: correction.sourceId,
      status: "cancelled",
      verifiedUntil: null,
    });
  });
});

describe("supervisor notification", () => {
  // Each example has a separate in-memory recipient. Never wake an actual worker.
  function receiver() {
    let notify: (() => void) | undefined;
    let fail: (() => void) | undefined;
    let expire: (() => void) | undefined;
    const stopped: string[] = [];
    const empty = pendingResetNews(null, null, later);
    const io: Parameters<typeof waitForNews>[0] = {
      read: async () => empty,
      listen: (wake, failure) => {
        notify = wake;
        fail = failure;
        return () => {
          stopped.push("listener");
        };
      },
      deadline: (end) => {
        expire = end;
        return () => {
          stopped.push("deadline");
        };
      },
    };
    return {
      io,
      empty,
      stopped,
      wake: () => notify?.(),
      breakLink: () => fail?.(),
      end: () => expire?.(),
    };
  }

  test("a waiting supervisor receives a single follow-up even if the writer replaces the file during the first read", async () => {
    const h = receiver();
    const { run } = evidenceExample();
    const first = await run(later, []);
    const seen = pendingResetNews(first, null, later);
    const receipt = acknowledgeNews(first, null, batchId(seen), later + 1);
    const at = later + minuteMs;
    const update = await run(at, [advice]);
    let reads = 0;
    h.io.read = async () => {
      if (++reads === 1) {
        h.wake();
        h.wake();
        return h.empty;
      }
      return pendingResetNews(update, receipt, at);
    };
    const news = await waitForNews(h.io);
    expect(news.items).toMatchObject([{ kind: "estimate", minutes: 15, remainingMs: 875000 }]);
    expect(reads).toBe(2);
    expect(h.stopped).toEqual(["deadline", "listener"]);
  });

  test("an active supervisor sees outstanding facts immediately, even after a restart", async () => {
    const h = receiver();
    const { run } = evidenceExample();
    const notice = await run(later, []);
    h.io.read = async () => pendingResetNews(notice, null, later);
    const news = await waitForNews(h.io);
    expect(news.items).toMatchObject([
      { post: decPost, kind: "announced", deadline: Date.parse(by) },
    ]);
    const receipt = acknowledgeNews(notice, null, batchId(news), later);
    expect(pendingResetNews(notice, receipt, later + 1).items).toEqual([]);
    expect(h.stopped).toEqual(["deadline", "listener"]);
  });

  test("a lost signal reconciles on the final read without advancing the receipt", async () => {
    const h = receiver();
    const notice = await evidenceExample().run(later, []);
    let reads = 0;
    h.io.read = async () => {
      if (++reads === 1) {
        h.end();
        return h.empty;
      }
      return pendingResetNews(notice, null, later);
    };
    const news = await waitForNews(h.io);
    expect(news.receipt).toBe(pendingResetNews(notice, null, later).receipt);
    expect(news.items).toHaveLength(1);
    expect(news.lastReceivedAt).toBeNull();
  });

  test("a broken watch reports unavailable and leaves reconciliation to the next read", async () => {
    const h = receiver();
    h.io.read = async () => {
      h.breakLink();
      return h.empty;
    };
    await expect(waitForNews(h.io)).rejects.toThrow("Reset listener unavailable");
    expect(h.stopped).toEqual(["deadline", "listener"]);
  });

  test("keeps a retracted urgent reply quiet on replay and reports malformed-page backoff", async () => {
    const { run } = evidenceExample();
    const active = await run(later + minuteMs, [advice]);
    expect(active.bulletin?.events.at(-1)?.kind).toBe("estimate");
    const removed = await run(later + minuteMs * 2, [
      { ...advice, unreachableAt: asUTC(later + minuteMs + 1) },
    ]);
    expect(removed.bulletin?.events.at(-1)?.kind).toBe("retracted");
    const replay = await run(later + minuteMs * 3, [advice]);
    expect(resetEvents(replay)).toEqual(resetEvents(removed));
    const invalid = await run(later + minuteMs * 4, [{ ...advice, sourceUrl: `${sourceRoot}0` }]);
    expect(invalid.bulletin?.feed).toBe("invalid");
    expect(invalid.bulletin?.retry?.until).toBeGreaterThan(later + minuteMs * 5);
  });
  test("a partial evidence page can contain an urgent update among unrelated authors", async () => {
    const { run } = evidenceExample();
    const state = await run(later + minuteMs, [{ ...activity, authorHandle: "someone" }, advice]);
    expect(state.bulletin?.events.map((x) => x.kind)).toEqual(["announced", "estimate"]);
    expect(state.bulletin?.retry).toBeUndefined();
  });

  test("a late receipt cannot suppress newer news and a missing prefix is visible", async () => {
    const { run } = evidenceExample();
    const first = await run(later, []);
    const before = pendingResetNews(first, null, later);
    const snapshot = await run(later + minuteMs, [advice]);
    const ack = acknowledgeNews(snapshot, null, batchId(before), later + minuteMs);
    const newer = pendingResetNews(snapshot, ack, later + minuteMs);
    expect(newer.items.map((x) => x.post)).toEqual([advice.sourceId]);
    const book = snapshot.bulletin;
    if (!book) throw new Error("Expected a retained bulletin");
    const clipped = { ...snapshot, bulletin: { ...book, events: book.events.slice(1) } };
    expect(pendingResetNews(clipped, null, later + minuteMs).gap).toBe(true);
    expect(pendingResetNews(clipped, ack, later + minuteMs).gap).toBe(false);
  });
  test("Dec 27 reaches a waiting supervisor after an expired period with the two different deadlines intact", async () => {
    const h = evidenceExample();
    const expired = await h.run(Date.parse(by), []);
    const old = pendingResetNews(expired, null, Date.parse(by));
    const now = Date.parse("2026-12-27T01:26:03.549Z");
    const publication = "2026-12-27T01:21:52Z";
    const id = "2136995950824673692";
    const target = "2026-12-28T00:00:00Z";
    const other = "2026-12-28T08:00:00Z";
    const url = `${sourceRoot}${id}`;
    const post =
      "Plus reset got a bit stuck, but done now. Tomorrow there is another one to celebrate the holidays. Lands by 4pm PST.";
    const source = { type: "x_post", author: "thsottiaux", url };
    const message = {
      id,
      status: "scheduled",
      reset_type: "regular",
      announced_at: publication,
      scheduled_for: target,
      text: post,
      source,
    };
    h.io.fetch = async () => ({
      kind: "ok",
      payload: {
        meta: { api_version: "v1", generated_at: asUTC(now) },
        data: { scheduled_reset: message, latest_reset: null },
      },
    });
    h.io.beacon = async () => ({
      kind: "ok",
      payload: {
        ...forecast(now),
        answer: {
          state: "scheduled",
          deadline: other,
          posts: [
            { postId: id, publishedAt: publication, authorHandle: "thsottiaux", sourceUrl: url },
          ],
        },
      },
    });
    const urgentReply = archiveRow("1111", now - 10_000, TEN_MINUTE_ADVICE);
    const saved = resetNoticeStateSchema.parse(await h.run(now, [urgentReply]));
    expect(h.calls).toContain(now);
    const urgent = receiver();
    const last = old.receipt ? acknowledgeNews(expired, null, old.receipt, Date.parse(by)) : null;
    urgent.io.read = async () => pendingResetNews(saved, last, now);
    const next = await waitForNews(urgent.io);
    expect(next.items).toMatchObject([
      {
        post: id,
        kind: "conflict",
        coverage: "unknown",
        bound: "by",
        detectedAt: now,
        deadline: Date.parse(target),
        otherDeadline: Date.parse(other),
      },
      { kind: "estimate", post: urgentReply.sourceId, minutes: 10, detectedAt: now },
    ]);
    expect(currentResetOffer(saved, now)).toMatchObject({ id, verifiedUntil: null });
  });

  test("the Dec 26 warning period starts at publication and a delayed page cannot invent advance notice", async () => {
    const h = evidenceExample();
    const first = await h.run(later, []);
    const initial = pendingResetNews(first, null, later);
    const ack = acknowledgeNews(first, null, batchId(initial), later);
    const at = later + 4 * minuteMs;
    const rows = [
      { ...activity, capturedAt: asUTC(later + 12_062) },
      { ...advice, capturedAt: asUTC(later + 39_198) },
      { ...reply, capturedAt: asUTC(later + 186_002) },
    ];
    const captured = await h.run(at, rows);
    const news = pendingResetNews(captured, ack, at);
    expect(news.items.map((i) => [i.post, i.capturedAt, i.remainingMs])).toEqual([
      [activity.sourceId, later + 12_062, undefined],
      [advice.sourceId, later + 39_198, 695000],
      [reply.sourceId, later + 186_002, 541000],
    ]);
    const late = evidenceExample();
    await late.run(later, []);
    const delayed = await late.run(at + 16 * minuteMs, rows);
    expect(resetEvents(delayed).map((e) => e.kind)).toEqual(["announced"]);
  });

  test("a slow read never skips the following scheduled minute", async () => {
    const h = example();
    const requests: number[] = [];
    h.io.evidence = async (at) => {
      requests.push(at);
      h.advance(at + 2400);
      return { kind: "ok", payload: { items: [] } };
    };
    await runResetCheck(h.io);
    h.advance(START + minuteMs);
    await runResetCheck(h.io);
    expect(requests).toEqual([START, START + minuteMs]);
  });
});
