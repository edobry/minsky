import { describe, expect, test } from "bun:test";
import {
  RESET_NEWS_LIMIT,
  RESET_NOTICE_MAX_BACKOFF_MS,
  resetNoticeStateSchema,
  updateResetNotice,
  type ResetNoticeState,
} from "./codex-reset-notice";
import { currentResetOffer } from "./reset-trigger";
import { readBulletin } from "./reset-bulletins";

const MINUTE = 60_000;
const CADENCE = 5 * MINUTE;
const CANCELLED_TEXT = "Codex reset cancelled.";
const POSTED = Date.parse("2026-12-25T19:39:35Z");
const DEADLINE = Date.parse("2026-12-25T21:00:00Z");
const SECOND_POST = Date.parse("2026-12-25T22:49:48Z");
const SECOND_DEADLINE = Date.parse("2026-12-27T00:00:00Z");
const URL_PREFIX = "https://x.com/thsottiaux/status/";
const iso = (ms: number) => new Date(ms).toISOString();

function post(id: string, at: number, text: string) {
  return {
    id,
    text,
    announced_at: iso(at),
    reset_type: "regular",
    source: { type: "x_post", author: "thsottiaux", url: `${URL_PREFIX}${id}` },
  };
}

const first = post("101", POSTED, "Codex reset before 1 PM Pacific.");
const second = post("102", SECOND_POST, "Reset completed. Another reset tomorrow by 4pm PST.");
const schedule = (item: typeof first, deadline: number | null) => ({
  ...item,
  status: "scheduled",
  scheduled_for: deadline === null ? null : iso(deadline),
});
const initial = schedule(first, DEADLINE);
const followUp = schedule(second, SECOND_DEADLINE);

function ok(at: number, scheduled: unknown, latest: unknown = null, watch: unknown = null) {
  return {
    kind: "ok" as const,
    payload: {
      meta: { api_version: "v1", generated_at: iso(at) },
      data: { latest_reset: latest, scheduled_reset: scheduled, active_watch: watch },
    },
  };
}

const start = (at = POSTED) => updateResetNotice(null, ok(at, initial), at);

describe("changes between schedule checks", () => {
  const checked = POSTED + 15 * MINUTE;
  const seen = checked + MINUTE;
  const original = {
    sourceKind: "x_post",
    sourceId: first.id,
    sourceTimestamp: iso(POSTED),
    sourceUrl: first.source.url,
    authorHandle: first.source.author,
    textFull: first.text,
    id: "c040c6c1-ff13-4032-a02c-3f487e2377ee",
    version: 1,
    changed: false,
    previousVersionId: null,
    capturedAt: iso(checked),
    lastRecheckAt: null,
    recheckResult: null,
    unreachableAt: null,
  };
  const revision = {
    ...original,
    version: 2,
    id: "9e6fd1b7-5208-4139-9d26-b2ee29017a89",
    previousVersionId: original.id,
    changed: true,
    capturedAt: iso(seen),
  };
  const page = (capture: unknown) => ({ kind: "ok" as const, payload: { items: [capture] } });

  const agreed = (capture: unknown) => matchPage([capture], null, checked);

  function matchPage(items: unknown[], previous: ResetNoticeState | null, at: number) {
    const state: ResetNoticeState = {
      ...start(at),
      corroboration: "agreed",
      corroboratedUntil: at + CADENCE,
      beaconCursor: at,
    };
    const input = { kind: "ok" as const, payload: { items } };
    const match = { comparison: "same-post" as const };
    state.bulletin = readBulletin(state, previous, ok(at, initial), input, match, at, at);
    return resetNoticeStateSchema.parse(state);
  }

  function events(state: ResetNoticeState) {
    if (!state.bulletin) throw new Error("Missing bulletin after evidence check");
    return state.bulletin.events;
  }

  type State = ResetNoticeState;
  function evidenceOnly(previous: State, capture: unknown, at = seen, expectedAt = checked) {
    const state = resetNoticeStateSchema.parse(previous);
    const input = Array.isArray(capture)
      ? { kind: "ok" as const, payload: { items: capture } }
      : page(capture);
    state.bulletin = readBulletin(state, previous, null, input, null, at, at);
    expect(state.checkedAt).toBe(expectedAt);
    expect(state.nextCheckAt).toBe(previous.nextCheckAt);
    expect(state.cursor).toBe(previous.cursor);
    expect(state.beaconCursor).toBe(expectedAt);
    return resetNoticeStateSchema.parse(state);
  }

  test.each([
    ["removed", { ...original, unreachableAt: iso(seen) }],
    ["unclear deadline", { ...revision, textFull: "Reset timing is changing." }],
  ] as const)("reports one hold at discovery when the post has changed (%s)", (_, changed) => {
    const before = agreed(original);
    expect(before.bulletin?.archive).toBe("matched");
    const held = evidenceOnly(before, changed);
    expect(held.bulletin?.withheld).toBe(first.id);
    expect(held.bulletin?.events.map((event) => event.kind)).toEqual(["announced", "revision"]);
    expect(held.bulletin?.events.at(-1)).toMatchObject({
      post: first.id,
      target: first.id,
      detectedAt: seen,
      capturedAt: Date.parse(changed.capturedAt),
    });
    expect(events(evidenceOnly(held, changed, seen + MINUTE))).toEqual(events(held));
  });

  const rechecked = (at: number) => ({ lastRecheckAt: iso(at), recheckResult: "unchanged" });
  const historical = { ...revision, capturedAt: iso(POSTED + MINUTE) };

  test("a fresh recheck cannot substitute a cancellation for the saved body", () => {
    const old = { ...historical, textFull: "No further schedule update." };
    const wire = JSON.stringify(agreed(old));
    expect(wire).not.toContain(old.textFull);
    const before = resetNoticeStateSchema.parse(JSON.parse(wire));
    const forged = { ...old, ...rechecked(seen), textFull: CANCELLED_TEXT };
    const held = evidenceOnly(before, forged);
    expect(held.notice).toEqual(before.notice);
    expect(held.bulletin).toMatchObject({ archive: "inconsistent", withheld: first.id });
    expect(events(held).map((e) => e.kind)).toEqual(["announced", "revision"]);
    const replay = evidenceOnly(held, forged, seen + MINUTE);
    expect(replay.notice).toEqual(before.notice);
    expect(events(replay)).toEqual(events(held));
  });

  const conflictingText = "An unrelated update.";
  const restart = (state: State) => resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(state)));

  function checkBoth(
    previous: ResetNoticeState,
    verifiedAt: number,
    now: number,
    capture: typeof original | typeof revision = original,
    companion?: { row: unknown; first: boolean }
  ) {
    const match = { ...capture, ...rechecked(verifiedAt) };
    const items: unknown[] = [match];
    if (companion?.first) items.unshift(companion.row);
    else if (companion) items.push(companion.row);
    return restart(matchPage(items, previous, now));
  }

  function cancellation(kind: "original" | "reply") {
    return kind === "original"
      ? { ...historical, textFull: CANCELLED_TEXT }
      : {
          ...original,
          sourceId: second.id,
          sourceUrl: second.source.url,
          sourceTimestamp: historical.capturedAt,
          capturedAt: historical.capturedAt,
          id: revision.id,
          textFull: `${CANCELLED_TEXT} ${original.sourceUrl}`,
        };
  }

  const noSavedCapture = "no saved capture";
  test.each(["original first", "other first", noSavedCapture])(
    "conflicting copies on one page withhold the live offer across restart (%s)",
    (order) => {
      const before = agreed(original);
      if (order === noSavedCapture) delete before.bulletin?.versions;
      expect(currentResetOffer(before, seen)?.verifiedUntil).toBe(checked + CADENCE);
      const other = { ...original, textFull: conflictingText };
      const items = order === "other first" ? [other, original] : [original, other];

      const held = restart(evidenceOnly(before, items));
      expect(currentResetOffer(held, seen)?.verifiedUntil).toBeNull();
      expect(held.bulletin).toMatchObject({
        feed: "invalid",
        archive: "inconsistent",
        withheld: first.id,
      });
      expect(events(held).at(-1)).toMatchObject({
        kind: "revision",
        post: first.id,
        withheld: true,
        detectedAt: seen,
      });
      expect(JSON.stringify(held)).not.toContain(conflictingText);

      const replay = restart(evidenceOnly(held, [...items].reverse(), seen + 2 * MINUTE));
      expect(events(replay)).toEqual(events(held));
      const stale = checkBoth(replay, seen, seen + 3 * MINUTE);
      expect(currentResetOffer(stale, seen + 3 * MINUTE)?.verifiedUntil).toBeNull();
      const fresh = checkBoth(stale, seen + MINUTE, seen + 4 * MINUTE);
      expect(currentResetOffer(fresh, seen + 4 * MINUTE)?.verifiedUntil).toBe(seen + 9 * MINUTE);
      expect(events(fresh).at(-1)?.kind).toBe("restored");
    }
  );

  const otherCopy = { ...original, textFull: conflictingText };
  const disputedPage = [original, otherCopy];
  const thirdCopy = { ...original, textFull: "Another archived edit." };
  test.each([
    { name: "same page", initialPage: disputedPage, cached: disputedPage },
    {
      name: "reverse and repeat",
      initialPage: disputedPage,
      cached: [otherCopy, otherCopy, original],
    },
    { name: noSavedCapture, initialPage: disputedPage, cached: disputedPage, unsaved: true },
    { name: "single copy", initialPage: [otherCopy], cached: [otherCopy] },
    {
      name: "a dated contradiction rejoins a fresh matching recheck",
      initialPage: [{ ...otherCopy, ...rechecked(seen) }],
      cached: [
        { ...otherCopy, ...rechecked(seen) },
        { ...original, ...rechecked(seen + 3 * MINUTE) },
      ],
    },
    { name: "only the contradiction", initialPage: disputedPage, cached: [otherCopy] },
    {
      name: "conflict before the first save",
      initialPage: disputedPage,
      cached: [otherCopy],
      unsaved: true,
    },
    {
      name: "only the duplicate contradictions",
      initialPage: disputedPage,
      cached: [otherCopy, otherCopy],
    },
    { name: "the saved copy rejoins", initialPage: [otherCopy], cached: disputedPage },
    {
      name: "two cached rows from a larger page",
      initialPage: [...disputedPage, thirdCopy],
      cached: [thirdCopy, otherCopy],
    },
    {
      name: "normalized single copy",
      initialPage: disputedPage,
      cached: [{ ...otherCopy, textFull: "  An  unrelated update. " }],
    },
  ])(
    "resolved conflicts stay resolved after restart until new evidence appears ($name)",
    ({ initialPage, cached, unsaved }) => {
      const before = agreed(original);
      if (unsaved) delete before.bulletin?.versions;
      const held = restart(evidenceOnly(before, initialPage));
      expect(held.bulletin?.withheld).toBe(first.id);
      const recoveredAt = seen + 2 * MINUTE;
      const fresh = checkBoth(held, seen + MINUTE, recoveredAt);
      expect(events(fresh).at(-1)?.kind).toBe("restored");
      const until = recoveredAt + CADENCE;
      const replayAt = seen + 3 * MINUTE;
      expect(currentResetOffer(fresh, replayAt)?.verifiedUntil).toBe(until);
      const replayed = restart(evidenceOnly(restart(fresh), cached, replayAt, recoveredAt));
      expect(currentResetOffer(replayed, replayAt)?.verifiedUntil).toBe(until);
      expect(events(replayed)).toEqual(events(fresh));
      expect(JSON.stringify(replayed)).not.toContain(conflictingText);

      const later = seen + 4 * MINUTE;
      const changed = { ...otherCopy, ...rechecked(later) };
      const newItems = cached.length === 1 ? [changed] : [original, changed];
      const again = restart(evidenceOnly(replayed, newItems, later, recoveredAt));
      expect(currentResetOffer(again, later)?.verifiedUntil).toBeNull();
      expect(events(again)).toEqual([
        ...events(fresh),
        expect.objectContaining({ kind: "revision", detectedAt: later, withheld: true }),
      ]);
      const repeated = restart(evidenceOnly(again, cached, later + MINUTE, recoveredAt));
      expect(events(repeated)).toEqual(events(again));
      expect(repeated.bulletin?.withheld).toBe(first.id);
      const stale = checkBoth(repeated, later, later + 2 * MINUTE);
      expect(stale.bulletin?.withheld).toBe(first.id);
      const recovery = checkBoth(stale, later + 1, later + 3 * MINUTE);
      expect(events(recovery).at(-1)?.kind).toBe("restored");
    }
  );

  test.each(["first", "last", "repeated"])(
    "a resolved copy (%s) cannot discredit a newer matching recheck after restart",
    (position) => {
      const held = restart(evidenceOnly(agreed(original), disputedPage));
      const recoveredAt = seen + 2 * MINUTE;
      const restored = checkBoth(held, seen + MINUTE, recoveredAt);
      const later = recoveredAt + MINUTE;
      const matching = { ...original, ...rechecked(later) };
      const items =
        position === "first"
          ? [otherCopy, matching]
          : position === "last"
            ? [matching, otherCopy]
            : [...disputedPage, matching, otherCopy];

      const mixed = restart(evidenceOnly(restored, items, later, recoveredAt));
      const alone = restart(evidenceOnly(restored, matching, later, recoveredAt));

      // An evidence-only read has no primary schedule to compare with the capture.
      if (!alone.bulletin?.versions?.length) throw new Error("Missing reference capture");
      expect(alone.bulletin.archive).toBe("unknown");
      expect(mixed.bulletin?.archive).toBe(alone.bulletin.archive);
      expect(mixed.bulletin?.versions).toEqual(alone.bulletin.versions);
      expect(mixed.bulletin?.pageConflicts).toBeUndefined();
      expect(events(mixed)).toEqual(events(restored));
      expect(currentResetOffer(mixed, later)?.verifiedUntil).toBe(recoveredAt + CADENCE);
      expect(checkBoth(mixed, later, later + MINUTE).bulletin?.withheld).toBeUndefined();
    }
  );

  test("resolved copies cannot hide a new disagreement at the same instant", () => {
    const held = restart(evidenceOnly(agreed(original), disputedPage));
    const recoveredAt = seen + 2 * MINUTE;
    const restored = checkBoth(held, seen + MINUTE, recoveredAt);
    const later = recoveredAt + MINUTE;
    const matching = { ...original, ...rechecked(later) };
    const conflicting = { ...otherCopy, ...rechecked(later) };

    for (const page of [
      [otherCopy, matching, conflicting, original],
      [conflicting, original, matching, otherCopy],
    ]) {
      const mixed = restart(evidenceOnly(restored, page, later, recoveredAt));

      expect(mixed.bulletin?.withheld).toBe(first.id);
      expect(mixed.bulletin?.pageConflicts).toHaveLength(2);
      expect(currentResetOffer(mixed, later)?.verifiedUntil).toBeNull();
      const tied = restart(checkBoth(mixed, later, later + MINUTE));
      expect(tied.bulletin?.withheld).toBe(first.id);
      const fresh = checkBoth(tied, later + 1, later + 2 * MINUTE);
      expect(fresh.bulletin?.withheld).toBeUndefined();
      expect(events(fresh).at(-1)?.kind).toBe("restored");
    }
  });

  test("a new undated contradiction still suspends an offer alongside resolved copies", () => {
    const held = restart(evidenceOnly(agreed(original), disputedPage));
    const recoveredAt = seen + 2 * MINUTE;
    const restored = checkBoth(held, seen + MINUTE, recoveredAt);
    const later = recoveredAt + MINUTE;

    const mixed = restart(evidenceOnly(restored, [...disputedPage, thirdCopy], later, recoveredAt));

    expect(mixed.bulletin?.withheld).toBe(first.id);
    expect(events(mixed)).toEqual([
      ...events(restored),
      expect.objectContaining({ kind: "revision", withheld: true, detectedAt: later }),
    ]);
    expect(checkBoth(mixed, later, later + MINUTE).bulletin?.withheld).toBe(first.id);
    expect(checkBoth(mixed, later + 1, later + 2 * MINUTE).bulletin?.withheld).toBeUndefined();
  });

  // mt#6727: a copy's capture time can predate the first sighting of its changed text.
  test.each([
    { name: "a dated contradiction", evidence: { ...otherCopy, ...rechecked(seen) } },
    { name: "a disputed page", evidence: disputedPage },
    { name: noSavedCapture, evidence: disputedPage },
  ])("an intervening match cannot clear a new undated conflict ($name)", ({ name, evidence }) => {
    const before = agreed(original);
    if (name === noSavedCapture) delete before.bulletin?.versions;
    const held = restart(evidenceOnly(before, evidence));
    const discovered = seen + 2 * MINUTE;
    const next = restart(evidenceOnly(held, thirdCopy, discovered));
    const repeat = { ...thirdCopy, textFull: "Another  archived\nedit." };
    const replay = restart(evidenceOnly(next, repeat, discovered + MINUTE));

    const poll = discovered + 2 * MINUTE;
    const stale = checkBoth(replay, seen + MINUTE, poll);
    expect(currentResetOffer(stale, poll)?.verifiedUntil).toBeNull();
    expect(events(stale)).toEqual(events(held));
    const tied = checkBoth(stale, discovered, poll + MINUTE);
    expect(tied.bulletin?.withheld).toBe(first.id);

    // The replay must not move the cutoff past a genuinely later check.
    const fresh = checkBoth(tied, discovered + 1, poll + 2 * MINUTE);
    expect(fresh.bulletin?.withheld).toBeUndefined();
    expect(events(fresh).at(-1)?.kind).toBe("restored");
    const cached = restart(evidenceOnly(fresh, thirdCopy, poll + 3 * MINUTE, poll + 2 * MINUTE));
    expect(events(cached)).toEqual(events(fresh));
    expect(cached.bulletin?.withheld).toBeUndefined();
  });

  test("a disputed page returning as one undated copy keeps its original cutoff", () => {
    const held = restart(evidenceOnly(agreed(original), disputedPage));
    const cached = restart(evidenceOnly(held, otherCopy, seen + 2 * MINUTE));
    const fresh = checkBoth(cached, seen + MINUTE, seen + 3 * MINUTE);
    expect(fresh.bulletin?.withheld).toBeUndefined();
    expect(events(fresh).at(-1)?.kind).toBe("restored");
  });

  test("an undated edit to a disputed reply blocks only a stale cancellation", () => {
    const saved = cancellation("reply");
    const firstEdit = { ...saved, ...rechecked(seen), textFull: conflictingText };
    const held = restart(evidenceOnly(agreed(saved), firstEdit));
    const discovered = seen + 2 * MINUTE;
    const edit = { ...saved, textFull: thirdCopy.textFull };
    const next = restart(evidenceOnly(held, edit, discovered));
    expect(next.bulletin?.withheld).toBeUndefined();
    const stale = { ...saved, ...rechecked(seen + MINUTE) };
    const cached = restart(evidenceOnly(next, stale, discovered + MINUTE));
    expect(cached.notice?.status).toBe("scheduled");
    const fresh = { ...saved, ...rechecked(discovered + 1) };
    expect(evidenceOnly(cached, fresh, discovered + 2 * MINUTE).notice?.status).toBe("cancelled");
  });

  // mt#6727: the capture and its recheck can both predate a later removal.
  test.each(["old capture", "old recheck", noSavedCapture])(
    "a removal during a dispute survives a restart and an intervening match (%s)",
    (kind) => {
      const before = agreed(original);
      if (kind === noSavedCapture) delete before.bulletin?.versions;
      const held = restart(evidenceOnly(before, disputedPage));
      const removedAt = seen + 2 * MINUTE;
      const removed = {
        ...original,
        ...(kind === "old capture" ? {} : rechecked(seen - 1)),
        unreachableAt: iso(removedAt),
      };
      const gone = restart(evidenceOnly(held, removed, removedAt + MINUTE));
      const poll = removedAt + 2 * MINUTE;
      const stale = checkBoth(gone, seen + MINUTE, poll);
      expect(currentResetOffer(stale, poll)?.verifiedUntil).toBeNull();
      expect(events(stale)).toEqual(events(held));
      expect(stale.bulletin?.versions?.find((v) => v.post === first.id)?.removed).toBe(true);
      expect(checkBoth(stale, removedAt, poll + MINUTE).bulletin?.withheld).toBe(first.id);
      const later = checkBoth(stale, removedAt + 1, poll + 2 * MINUTE);
      expect(later.bulletin?.withheld).toBeUndefined();
      expect(events(later).at(-1)?.kind).toBe("restored");
    }
  );

  test.each(["alone", "first", "last"])(
    "an earlier removal on the same capture cannot undo a newer verification (%s)",
    (order) => {
      const removed = { ...original, unreachableAt: iso(seen) };
      const checkedAt = seen + MINUTE;
      const matching = { ...original, ...rechecked(checkedAt) };
      const verified = checkBoth(agreed(original), checkedAt, checkedAt);
      const page =
        order === "alone" ? removed : order === "first" ? [removed, matching] : [matching, removed];
      const next = restart(evidenceOnly(verified, page, checkedAt + MINUTE, checkedAt));
      expect(next.bulletin?.withheld).toBeUndefined();
      if (!verified.bulletin?.versions?.length) throw new Error("Missing verified capture");
      expect(next.bulletin?.versions).toEqual(verified.bulletin.versions);
      expect(events(next)).toEqual(events(verified));
      const later = { ...removed, unreachableAt: iso(checkedAt + 1) };
      const held = restart(evidenceOnly(next, later, checkedAt + 2 * MINUTE, checkedAt));
      expect(held.bulletin?.withheld).toBe(first.id);
      expect(checkBoth(held, checkedAt + 1, checkedAt + 3 * MINUTE).bulletin?.withheld).toBe(
        first.id
      );
    }
  );

  test("an intervening changed recheck still binds after a removal and restart", () => {
    const removed = { ...original, unreachableAt: iso(seen) };
    const held = restart(evidenceOnly(agreed(original), removed));
    const after = seen + 2 * MINUTE;
    const changed = { ...original, ...rechecked(after), recheckResult: "changed" };
    const pending = restart(evidenceOnly(held, changed, after));
    const tied = checkBoth(pending, after, after + MINUTE);
    expect(tied.bulletin?.withheld).toBe(first.id);
    const fresh = checkBoth(tied, after + 1, after + 2 * MINUTE);
    expect(fresh.bulletin?.withheld).toBeUndefined();
    expect(events(fresh).at(-1)?.kind).toBe("restored");
  });

  test("a missing cutoff or a different body cannot restore a removed capture", () => {
    const held = restart(evidenceOnly(agreed(original), { ...original, unreachableAt: iso(seen) }));
    const legacy = restart(held);
    delete legacy.bulletin?.pageConflicts;
    const at = seen + MINUTE;
    expect(checkBoth(restart(legacy), at, at).bulletin?.withheld).toBe(first.id);
    const changed = restart(evidenceOnly(held, { ...otherCopy, ...rechecked(at) }, at));
    expect(checkBoth(changed, at, at + MINUTE).bulletin?.withheld).toBe(first.id);
    const restored = checkBoth(changed, at + 1, at + 2 * MINUTE);
    expect(restored.bulletin?.withheld).toBeUndefined();
    expect(events(restored).at(-1)?.kind).toBe("restored");
  });

  test.each([true, false])(
    "the first later proof can arrive beside a cached removal (first %s)",
    (firstRow) => {
      const removed = { ...original, unreachableAt: iso(seen) };
      const held = restart(evidenceOnly(agreed(original), removed));
      const companion = { row: removed, first: firstRow };
      const poll = seen + MINUTE;
      const tied = checkBoth(held, seen, poll, original, companion);
      expect(tied.bulletin?.withheld).toBe(first.id);
      const conflict = { row: { ...removed, textFull: conflictingText }, first: firstRow };
      expect(checkBoth(held, seen + 1, poll, original, conflict).bulletin?.withheld).toBe(first.id);
      const restored = checkBoth(held, seen + 1, poll, original, companion);
      expect(restored.bulletin?.withheld).toBeUndefined();
      expect(events(restored).at(-1)?.kind).toBe("restored");
      const replay = checkBoth(restored, seen + 1, poll + MINUTE, original, companion);
      expect(events(replay)).toEqual(events(restored));
    }
  );

  test.each(["saved", "first", "last"])(
    "a delayed revision conflicts with a newer check (%s)",
    (order) => {
      const known = { ...original, ...rechecked(seen + 1) };
      const before = agreed(original);
      const saved = order === "saved" ? restart(evidenceOnly(before, known, seen + 2)) : before;
      const edit = { ...revision, textFull: "Codex reset before 2 PM Pacific." };
      const at = seen + MINUTE;
      const rows = order === "saved" ? [edit] : order === "first" ? [known, edit] : [edit, known];
      const held = restart(evidenceOnly(saved, rows, at));
      expect(held.notice?.deadline).toBe(DEADLINE);
      expect(currentResetOffer(held, at)?.verifiedUntil).toBeNull();
      const tied = checkBoth(held, at, at + 1);
      expect(tied.bulletin?.withheld).toBe(first.id);
      const restored = checkBoth(tied, at + 2, at + MINUTE);
      expect(restored.bulletin?.withheld).toBeUndefined();
      expect(events(restored).at(-1)?.kind).toBe("restored");
    }
  );

  test.each([-1, 0, 1])("a cached edit respects its saved verification (offset %i)", (offset) => {
    const at = seen + 5;
    const saved = checkBoth(agreed(original), at, at + 1, revision);
    const old = { ...original, ...rechecked(at + offset) };
    for (const pair of [[old, revision], [revision, old], [old]]) {
      const read = evidenceOnly(restart(saved), pair, at + MINUTE, at + 1);
      if (offset < 0) {
        expect(read.bulletin?.withheld).toBeUndefined();
        expect(events(read)).toEqual(events(saved));
      } else expect(read.bulletin?.withheld).toBe(first.id);
    }
  });

  function disputedReply() {
    const saved = cancellation("reply");
    const copies = [saved, { ...saved, textFull: conflictingText }];
    const held = restart(evidenceOnly(agreed(saved), copies));
    const removedAt = seen + 2 * MINUTE;
    const removed = { ...saved, unreachableAt: iso(removedAt) };
    const replacement = {
      ...saved,
      id: original.id,
      previousVersionId: saved.id,
      version: 2,
      changed: true,
      capturedAt: iso(seen + MINUTE),
    };
    return { saved, held, removedAt, removed, replacement };
  }

  test.each(["same version", "new version"])(
    "a removal blocks an earlier cancellation but permits a later revision (%s)",
    (kind) => {
      const { saved, held, removedAt, removed, replacement } = disputedReply();
      const gone = restart(evidenceOnly(held, removed, removedAt + MINUTE));
      const old = kind === "same version" ? { ...saved, ...rechecked(seen + MINUTE) } : replacement;
      const stale = restart(evidenceOnly(gone, old, removedAt + 2 * MINUTE));
      expect(stale.notice?.status).toBe("scheduled");
      expect(stale.bulletin?.withheld).toBeUndefined();
      const tied = { ...replacement, ...rechecked(removedAt) };
      const waiting = restart(evidenceOnly(stale, tied, removedAt + 3 * MINUTE));
      expect(waiting.notice?.status).toBe("scheduled");
      // Use the removal time, even when its first delivery was late.
      const later = { ...replacement, ...rechecked(removedAt + 1) };
      expect(evidenceOnly(waiting, later, removedAt + 4 * MINUTE).notice?.status).toBe("cancelled");
    }
  );

  test.each(["removal first", "removal last"])(
    "a newer removal outranks a stale reply revision on the same page (%s)",
    (order) => {
      const { held, removedAt, removed, replacement } = disputedReply();
      const mixed = order === "removal first" ? [removed, replacement] : [replacement, removed];
      const arrived = removedAt + MINUTE;
      const stale = restart(evidenceOnly(held, mixed, arrived));
      expect(stale.notice?.status).toBe("scheduled");
      expect(stale.bulletin?.withheld).toBeUndefined();
      const tied = { ...replacement, ...rechecked(removedAt) };
      const waiting = restart(evidenceOnly(stale, tied, arrived + MINUTE));
      expect(waiting.notice?.status).toBe("scheduled");
      // A cached removal must not suppress a genuinely later verification.
      const fresh = { ...replacement, ...rechecked(removedAt + 1) };
      const latest = evidenceOnly(waiting, [removed, replacement, fresh], arrived + 2 * MINUTE);
      expect(latest.notice?.status).toBe("cancelled");
    }
  );

  test("a later removal on an earlier capture holds the saved revision without replacing it", () => {
    const current = { ...revision, capturedAt: iso(checked) };
    const prior = { ...original, capturedAt: iso(checked - MINUTE) };
    const held = restart(
      evidenceOnly(agreed(current), [current, { ...current, textFull: conflictingText }])
    );
    const removedAt = seen + 2 * MINUTE;
    const removed = { ...prior, unreachableAt: iso(removedAt) };
    const gone = restart(evidenceOnly(held, removed, removedAt + MINUTE));
    expect(gone.bulletin?.versions?.find((v) => v.post === first.id)).toMatchObject({
      version: current.version,
      captureId: current.id,
    });
    const poll = removedAt + 2 * MINUTE;
    const stale = checkBoth(gone, seen + MINUTE, poll, current);
    expect(currentResetOffer(stale, poll)?.verifiedUntil).toBeNull();
    const tied = checkBoth(stale, removedAt, poll + MINUTE, current);
    expect(tied.bulletin?.withheld).toBe(first.id);
    const fresh = checkBoth(tied, removedAt + 1, poll + 2 * MINUTE, current);
    expect(fresh.bulletin?.withheld).toBeUndefined();
    // A different, older report must not undo a later trusted verification.
    const old = { ...prior, unreachableAt: iso(removedAt - 1) };
    const replay = evidenceOnly(fresh, old, poll + 3 * MINUTE, poll + 2 * MINUTE);
    expect(replay.bulletin?.withheld).toBeUndefined();
  });

  test.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("a recheck applies only to its own revision (reverse %s, saved %s)", (reverse, stored) => {
    const { saved, removedAt, replacement } = disputedReply();
    const prior = { ...saved, textFull: "Updated soon." };
    const removed = { ...prior, unreachableAt: iso(removedAt) };
    const older = { ...prior, ...rechecked(removedAt + 1) };
    const rows = [removed, older, replacement];
    const start = agreed(original);
    const before = stored ? restart(evidenceOnly(start, older, removedAt + 2)) : start;
    const held = restart(evidenceOnly(before, reverse ? rows.reverse() : rows, removedAt + MINUTE));
    expect(held.notice?.status).toBe("scheduled");
    const stale = evidenceOnly(held, replacement, removedAt + 2 * MINUTE);
    expect(stale.notice?.status).toBe("scheduled");
    const proven = { ...replacement, ...rechecked(removedAt + 2) };
    const restored = evidenceOnly(restart(stale), [older, removed, proven], removedAt + 3 * MINUTE);
    expect(restored.notice?.status).toBe("cancelled");
  });

  test.each(["alone", "beside the saved version"])(
    "a removal reported %s on an earlier version blocks a stale cancellation",
    (order) => {
      const { removedAt, removed, replacement } = disputedReply();
      const current = { ...replacement, capturedAt: iso(POSTED + MINUTE + 1) };
      const held = restart(
        evidenceOnly(agreed(current), [current, { ...current, textFull: conflictingText }])
      );
      expect(held.notice?.status).toBe("scheduled");
      const earlier = { ...current, ...rechecked(seen + MINUTE) };
      const page = order === "alone" ? removed : [earlier, removed];
      const gone = restart(evidenceOnly(held, page, removedAt + MINUTE));
      const stale = restart(evidenceOnly(gone, earlier, removedAt + 2 * MINUTE));
      expect(stale.notice?.status).toBe("scheduled");
      expect(stale.bulletin?.withheld).toBeUndefined();
      const later = { ...current, ...rechecked(removedAt + 1) };
      expect(evidenceOnly(stale, later, removedAt + 3 * MINUTE).notice?.status).toBe("cancelled");
    }
  );

  test("a disputed linked reply holds only its own cancellation pending verification", () => {
    const saved = cancellation("reply");
    const before = agreed(saved);
    const held = restart(evidenceOnly(before, [saved, { ...saved, textFull: conflictingText }]));
    expect(currentResetOffer(held, seen)?.verifiedUntil).toBe(checked + CADENCE);
    const cached = evidenceOnly(held, { ...saved, ...rechecked(seen - 1) }, seen + MINUTE);
    expect(cached.notice?.status).toBe("scheduled");
    const proof = { ...saved, ...rechecked(seen + MINUTE) };
    expect(evidenceOnly(restart(cached), proof, seen + 2 * MINUTE).notice?.status).toBe(
      "cancelled"
    );
  });

  test("a later version cannot hide two incompatible copies of a preceding capture", () => {
    const other = { ...original, textFull: conflictingText };
    const before = agreed(original);
    const result = restart(evidenceOnly(before, [original, revision, other]));
    expect(result.bulletin?.feed).toBe("invalid");
    expect(result.bulletin?.withheld).toBe(first.id);
    expect(events(result).at(-1)?.kind).toBe("revision");
    const tie = checkBoth(result, seen, seen + MINUTE);
    expect(tie.bulletin?.withheld).toBe(first.id);
    const verified = checkBoth(tie, seen + 1, seen + 2 * MINUTE);
    expect(verified.bulletin?.archive).toBe("matched");
    expect(verified.bulletin?.withheld).toBeUndefined();
  });

  test("a second disputed page moves the cutoff, but replaying the first cannot move it again", () => {
    const other = { ...original, textFull: conflictingText };
    const held = evidenceOnly(agreed(original), [other, original]);
    const changed = { ...other, textFull: "A new conflicting update." };
    const later = seen + MINUTE;
    const next = evidenceOnly(held, [original, changed], later);
    const replay = restart(evidenceOnly(next, [original, other, other], later + MINUTE));
    expect(events(replay)).toEqual(events(held));
    const tied = checkBoth(replay, later, later + 2 * MINUTE);
    expect(tied.bulletin?.withheld).toBe(first.id);
    const fresh = checkBoth(tied, later + 1, later + 3 * MINUTE);
    expect(fresh.bulletin?.withheld).toBeUndefined();
  });

  function unrelatedPost(index: number) {
    const sourceId = String(300 + index);
    return {
      ...original,
      sourceId,
      sourceUrl: URL_PREFIX + sourceId,
      id: `c040c6c1-ff13-4032-a02c-${sourceId.padStart(12, "0")}`,
      sourceTimestamp: iso(POSTED + 2 * MINUTE + index),
      textFull: conflictingText,
    };
  }

  function unrelatedPages(before: ResetNoticeState) {
    let state = before;
    for (const offset of [0, 19]) {
      const items = Array.from({ length: 19 }, (_, i) => unrelatedPost(offset + i));
      const at = seen + offset + 1;
      const next = restart(state);
      const report = { kind: "ok" as const, payload: { items } };
      next.bulletin = readBulletin(next, state, null, report, null, at, at);
      expect(next.bulletin.feed).toBe("ok");
      state = restart(next);
    }
    expect(state.bulletin?.versions).toHaveLength(RESET_NEWS_LIMIT);
    return state;
  }

  test.each(["original", "reply"] as const)(
    "unrelated posts cannot displace the %s cancellation conflict before a restart",
    (kind) => {
      const saved = cancellation(kind);
      const conflict = { ...saved, textFull: conflictingText };
      const held = evidenceOnly(agreed(saved), conflict);
      const rotated = unrelatedPages(held);
      const stale = { ...saved, ...rechecked(seen - 1) };
      const replay = evidenceOnly(rotated, stale, seen + MINUTE);
      expect(replay.notice).toEqual(held.notice);
      expect(events(replay)).toEqual(events(held));
      const repeated = evidenceOnly(restart(replay), conflict, seen + 2 * MINUTE);
      const fresh = { ...saved, ...rechecked(seen + MINUTE) };
      expect(evidenceOnly(restart(repeated), fresh, seen + 3 * MINUTE).notice?.status).toBe(
        "cancelled"
      );
    }
  );

  test("a correction keeps its own binding when every older follow-up is disputed", () => {
    let state = agreed(original);
    for (let i = 0; i < RESET_NEWS_LIMIT - 1; i++) {
      const saved = unrelatedPost(i);
      const conflict = { ...saved, textFull: "A different update." };
      state = evidenceOnly(evidenceOnly(state, saved), conflict);
    }

    const corrected = {
      ...cancellation("reply"),
      capturedAt: iso(seen + MINUTE),
      textFull: `Correction: Codex reset by 2pm PST. ${original.sourceUrl}`,
    };
    const next = restart(evidenceOnly(state, corrected, seen + MINUTE));

    expect(next.notice?.id).toBe(second.id);
    expect(next.bulletin?.versions?.find((item) => item.post === second.id)?.captureId).toBe(
      corrected.id
    );
  });

  test("replaying an undated conflict after restart preserves the original verification cutoff", () => {
    const conflict = { ...original, textFull: conflictingText };
    const held = restart(evidenceOnly(agreed(original), conflict));
    const replay = restart(evidenceOnly(held, conflict, seen + 2 * MINUTE));
    expect(replay.bulletin?.withheld).toBe(first.id);
    expect(events(replay)).toEqual(events(held));
    expect(JSON.stringify(replay)).not.toContain(conflictingText);

    const tied = checkBoth(replay, seen, seen + 3 * MINUTE);
    expect(tied.bulletin?.withheld).toBe(first.id);
    const restored = checkBoth(tied, seen + MINUTE, seen + 4 * MINUTE);
    expect(restored.bulletin?.archive).toBe("matched");
    expect(restored.bulletin?.withheld).toBeUndefined();
  });

  test.each(["alone", "before another edit"] as const)(
    "a linked conflict saved %s keeps its cutoff when the active post fills the history",
    (arrival) => {
      const saved = cancellation("reply");
      let state = evidenceOnly(agreed(original), saved);
      const edit = (n: number) => ({ ...original, textFull: `Active post change ${n}` });
      for (let i = 0; i < RESET_NEWS_LIMIT; i++) {
        state = evidenceOnly(state, edit(i), seen + i);
      }
      expect(state.bulletin?.undatedConflicts).toHaveLength(RESET_NEWS_LIMIT);
      const conflict = { ...saved, textFull: conflictingText };
      state = restart(evidenceOnly(state, conflict, seen + MINUTE));
      if (arrival === "before another edit") {
        state = restart(evidenceOnly(state, edit(RESET_NEWS_LIMIT), seen + MINUTE + 1));
      }

      const replay = restart(evidenceOnly(state, conflict, seen + 3 * MINUTE));
      const tied = evidenceOnly(
        replay,
        { ...saved, ...rechecked(seen + MINUTE) },
        seen + 4 * MINUTE
      );
      expect(tied.notice?.status).not.toBe("cancelled");
      const proof = { ...saved, ...rechecked(seen + 2 * MINUTE) };
      const verified = evidenceOnly(restart(tied), proof, seen + 5 * MINUTE);
      expect(verified.notice?.status).toBe("cancelled");
      expect(verified.bulletin?.undatedConflicts).toHaveLength(RESET_NEWS_LIMIT - 1);
    }
  );

  test("the conflict history is bounded and a verified capture clears its earlier conflicts", () => {
    let state = agreed(original);
    const changed = (n: number) => ({ ...original, textFull: `Several changes ${n}` });
    for (let i = 0; i <= RESET_NEWS_LIMIT; i++) {
      state = restart(evidenceOnly(state, changed(i), seen + i));
    }
    const pending = state.bulletin?.undatedConflicts;
    expect(pending).toHaveLength(RESET_NEWS_LIMIT);
    expect(pending?.[0]?.at).toBe(seen + 1);
    expect(pending?.at(-1)?.at).toBe(seen + RESET_NEWS_LIMIT);

    const replay = evidenceOnly(state, changed(0), seen + MINUTE);
    const held = checkBoth(restart(replay), seen + MINUTE, seen + 2 * MINUTE);
    expect(held.bulletin?.withheld).toBe(first.id);
    const resolved = checkBoth(held, seen + 2 * MINUTE, seen + 3 * MINUTE);
    expect(resolved.bulletin?.archive).toBe("matched");
    expect(resolved.bulletin?.withheld).toBeUndefined();
    expect(resolved.bulletin?.undatedConflicts).toBeUndefined();
    const cached = evidenceOnly(
      restart(resolved),
      changed(0),
      seen + 4 * MINUTE,
      seen + 3 * MINUTE
    );
    expect(events(cached)).toEqual(events(resolved));
    // The oldest conflict was evicted when the last distinct copy arrived.
    const evicted = evidenceOnly(cached, changed(1), seen + 4 * MINUTE + 1, seen + 3 * MINUTE);
    expect(evicted.bulletin?.withheld).toBe(first.id);
  });

  test.each(["original", "reply"] as const)(
    "a matching %s cancellation verified between two copies of an undated conflict still applies",
    (kind) => {
      const saved = cancellation(kind);
      const conflict = { ...saved, textFull: conflictingText };
      const held = restart(evidenceOnly(agreed(saved), conflict));
      const copy = { ...conflict, textFull: "An  unrelated\nupdate." };
      const replay = restart(evidenceOnly(held, copy, seen + 2 * MINUTE));
      expect(replay.notice?.status).not.toBe("cancelled");

      const proof = { ...saved, ...rechecked(seen + MINUTE) };
      const current = evidenceOnly(replay, proof, seen + 3 * MINUTE);
      expect(current.notice?.status).toBe("cancelled");
    }
  );

  test.each(["different text", "later check", "changed recheck"])(
    "a new conflict advances the cutoff but a replay does not (%s)",
    (evidence) => {
      const conflict = { ...original, textFull: conflictingText };
      const held = restart(evidenceOnly(agreed(original), conflict));
      const later = seen + MINUTE;
      const next =
        evidence === "different text"
          ? { ...original, textFull: "A second unrelated update." }
          : evidence === "later check"
            ? { ...conflict, ...rechecked(later) }
            : { ...original, lastRecheckAt: iso(later), recheckResult: "changed" };
      const updated = restart(evidenceOnly(held, next, later));
      const replay = restart(evidenceOnly(updated, conflict, later + MINUTE));

      const stale = checkBoth(replay, later, later + 2 * MINUTE);
      expect(stale.bulletin?.withheld).toBe(first.id);
      const verified = checkBoth(stale, later + 1, later + 3 * MINUTE);
      expect(verified.bulletin?.withheld).toBeUndefined();
      expect(verified.bulletin?.archive).toBe("matched");
    }
  );

  test.each(["dated", "undated", "undated after a recheck"])(
    "after restart both clocks must wait for verification newer than the %s text conflict",
    (timing) => {
      const prior = agreed(original);
      const before =
        timing === "undated after a recheck"
          ? restart(evidenceOnly(prior, { ...original, ...rechecked(seen - 2) }, seen - 2))
          : prior;
      const conflict = {
        ...original,
        ...(timing === "dated" ? rechecked(seen) : {}),
        textFull: conflictingText,
      };
      const held = restart(evidenceOnly(before, conflict));
      expect(held.bulletin?.withheld).toBe(first.id);

      const older = checkBoth(held, seen - 1, seen + MINUTE);
      expect(older.bulletin?.withheld).toBe(first.id);
      const tied = checkBoth(older, seen, seen + 2 * MINUTE);
      expect(tied.bulletin?.withheld).toBe(first.id);
      const later = seen + 3 * MINUTE;
      const restored = checkBoth(tied, later, later);
      expect(restored.bulletin?.archive).toBe("matched");
      expect(restored.bulletin?.withheld).toBeUndefined();
    }
  );

  test.each([
    ["original", "dated"],
    ["original", "undated"],
    ["reply", "dated"],
    ["reply", "undated"],
  ] as const)(
    "a cached %s cancellation needs newer proof after conflicting text (%s) and restart",
    (kind, timing) => {
      const saved = cancellation(kind);
      const before = agreed(saved);
      expect(before.notice?.status).not.toBe("cancelled");
      const conflict = {
        ...saved,
        ...(timing === "dated" ? rechecked(seen) : {}),
        textFull: conflictingText,
      };
      const held = restart(evidenceOnly(before, conflict));
      const older = evidenceOnly(held, { ...saved, ...rechecked(seen - 1) }, seen + MINUTE);
      expect(older.notice).toEqual(before.notice);
      const tied = evidenceOnly(
        restart(older),
        { ...saved, ...rechecked(seen) },
        seen + 2 * MINUTE
      );
      expect(tied.notice).toEqual(before.notice);
      const at = seen + 3 * MINUTE;
      const current = evidenceOnly(restart(tied), { ...saved, ...rechecked(at) }, at);
      expect(current.notice?.status).toBe("cancelled");
    }
  );

  test("a cached version without a body fingerprint cannot validate a cancellation", () => {
    const old = { ...historical, textFull: CANCELLED_TEXT };
    const legacy = JSON.stringify(agreed(old), (key, value) =>
      key === "bodyHash" ? undefined : value
    );
    const before = resetNoticeStateSchema.parse(JSON.parse(legacy));
    const held = evidenceOnly(before, { ...old, ...rechecked(seen) });
    expect(held.notice).toEqual(before.notice);
    expect(held.bulletin?.withheld).toBe(first.id);
  });

  const spaced = "Codex  reset\n cancelled.";
  test.each([
    [spaced, CANCELLED_TEXT],
    [CANCELLED_TEXT, spaced],
  ])("a verified capture survives whitespace changes from %j to %j", (saved, checkedText) => {
    const old = { ...historical, textFull: saved };
    const before = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(agreed(old))));
    const verified = evidenceOnly(before, { ...old, ...rechecked(seen), textFull: checkedText });
    expect(verified.notice?.status).toBe("cancelled");
  });

  test("a linked reply cannot turn into a cancellation under the same capture ID", () => {
    const old = {
      ...original,
      id: revision.id,
      sourceId: second.id,
      sourceUrl: second.source.url,
      sourceTimestamp: iso(POSTED + MINUTE),
      capturedAt: iso(POSTED + MINUTE),
      textFull: "More information later.",
    };
    const before = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(agreed(old))));
    const forged = {
      ...old,
      ...rechecked(seen),
      textFull: `${CANCELLED_TEXT} ${original.sourceUrl}`,
    };
    const pending = evidenceOnly(before, forged);
    expect(pending.notice).toEqual(before.notice);
    expect(events(pending)).toEqual(events(before));
  });

  test("a changed recheck cannot confirm the old cancellation after restart", () => {
    const old = {
      ...revision,
      textFull: CANCELLED_TEXT,
      capturedAt: iso(POSTED + MINUTE),
    };
    const before = agreed(old);
    expect(before.bulletin?.archive).toBe("historical");
    const changed = { ...old, lastRecheckAt: iso(seen), recheckResult: "changed" };
    const held = evidenceOnly(before, changed);
    expect(held.notice).toEqual(before.notice);
    expect(held.bulletin).toMatchObject({ archive: "inconsistent", withheld: first.id });
    expect(events(held).map((e) => e.kind)).toEqual(["announced", "revision"]);

    const older = { ...old, ...rechecked(seen - 1) };
    const replay = evidenceOnly(held, older, seen + MINUTE);
    expect(replay.notice).toEqual(before.notice);
    expect(events(replay)).toEqual(events(held));
    const later = seen + 2 * MINUTE;
    const current = evidenceOnly(replay, { ...older, lastRecheckAt: iso(later) }, later);
    expect(current.notice?.status).toBe("cancelled");
  });

  test("an invalidated linked reply must be verified before it cancels a schedule", () => {
    const before = agreed(original);
    const reply = {
      ...original,
      sourceId: second.id,
      sourceUrl: second.source.url,
      sourceTimestamp: iso(seen),
      capturedAt: iso(seen),
      id: revision.id,
      textFull: `${CANCELLED_TEXT} ${original.sourceUrl}`,
      lastRecheckAt: iso(seen),
      recheckResult: "changed",
    };
    const pending = evidenceOnly(before, reply);
    expect(pending.notice).toEqual(before.notice);
    expect(events(pending)).toEqual(events(before));
    const later = seen + MINUTE;
    const verified = { ...reply, ...rechecked(later) };
    expect(evidenceOnly(pending, verified, later).notice?.status).toBe("cancelled");
  });

  test("losing the original during a clock dispute independently signals one hold", () => {
    const state = start(checked);
    if (!state.notice) throw new Error("Expected a scheduled post");
    state.notice.status = "uncertain";
    state.notice.suspendedFor = "tracker-dispute";
    state.corroboration = "disagreed";
    state.beaconCursor = checked;
    state.health = "conflict";
    state.reason = "tracker-dispute";
    const otherDeadline = DEADLINE + MINUTE;
    state.bulletin = readBulletin(
      state,
      null,
      ok(checked, initial),
      page(original),
      { comparison: "conflict", otherDeadline },
      checked,
      checked
    );
    expect(events(state).map((event) => event.kind)).toEqual(["conflict"]);
    const removed = { ...original, unreachableAt: iso(seen) };
    const held = evidenceOnly(state, removed);
    expect(held.notice).toEqual(state.notice);
    expect(held.bulletin).toMatchObject({
      withheld: first.id,
      otherDeadline,
      comparison: "conflict",
    });
    expect(events(held).map((event) => event.kind)).toEqual(["conflict", "revision"]);
    expect(events(held).at(-1)).toMatchObject({
      post: first.id,
      deadline: DEADLINE,
      otherDeadline,
      withheld: true,
      detectedAt: seen,
    });
    expect(events(evidenceOnly(held, removed, seen + MINUTE))).toEqual(events(held));
  });

  test.each([
    [CANCELLED_TEXT, "cancelled", "cancelled"],
    ["Codex reset by 2pm PST.", "corrected", "uncertain"],
  ] as const)(
    "applies a rechecked historical revision once after restart: %s",
    (textFull, kind, status) => {
      const old = { ...revision, capturedAt: iso(POSTED + MINUTE), textFull };
      const before = agreed(old);
      expect(before.bulletin?.archive).toBe("historical");
      expect(before.notice?.status).toBe("scheduled");
      const fresh = { ...old, ...rechecked(seen) };
      const applied = evidenceOnly(before, fresh);
      expect(applied.notice?.status).toBe(status);
      expect(applied.bulletin?.events.map((event) => event.kind)).toEqual(["announced", kind]);
      expect(applied.bulletin?.events.at(-1)).toMatchObject({ detectedAt: seen, version: 2 });
      const repeat = evidenceOnly(applied, fresh, seen + MINUTE);
      expect(repeat.notice).toEqual(applied.notice);
      expect(events(repeat)).toEqual(events(applied));
    }
  );
});

describe("public Codex announcements", () => {
  test("keeps the next reset's Pacific upper bound distinct from a completed Plus reset", () => {
    const published = Date.parse("2026-12-27T01:21:52Z");
    const target = Date.parse("2026-12-28T00:00:00Z");
    const id = "2136995950824673692";
    const text =
      "Plus reset got a bit stuck, but done now. Tomorrow there is another one to celebrate the holidays. Lands by 4pm PST. https://t.co/kNRVie2zPr";
    const current = schedule(post(id, published, text), target);
    const prior = updateResetNotice(null, ok(SECOND_POST, followUp), SECOND_POST);
    const expired = updateResetNotice(prior, ok(SECOND_DEADLINE, followUp), SECOND_DEADLINE);
    const now = published + MINUTE;
    const next = updateResetNotice(expired, ok(now, current, current), now);

    expect(next.notice).toMatchObject({
      id,
      status: "scheduled",
      deadline: target,
      bound: "by",
      firstSeenAt: now,
      announcedAt: published,
    });
    expect(next.archive.some((row) => row.id === id && row.status === "confirmed")).toBe(false);
    expect(resetNoticeStateSchema.parse(next)).toEqual(next);
    expect(start().notice?.bound).toBe("by");
    expect(
      updateResetNotice(null, ok(POSTED, { ...initial, text: "Reset at 1pm PST." }), POSTED).notice
        ?.bound
    ).toBe("at");

    for (const invalid of [
      text.replace("got a bit stuck", "hit an outage"),
      text.replace("another one", "another sale"),
      text.replace("another one", "maybe another one"),
      text.replace("Lands", "Cancelled. Lands"),
      text.replace("4pm PST", "4pm"),
      text.replace("4pm PST", "4pm PST or 5pm PST"),
      text.replace("Lands by 4pm PST.", "Runs 10pm PST until 2am PST."),
      text.replace("Lands", "Maintenance ends"),
    ]) {
      const rejected = updateResetNotice(null, ok(now, { ...current, text: invalid }), now);
      expect(rejected.notice).toBeNull();
    }
  });

  test("resolves a deadline in the post's local day, and records the next post's two roles", () => {
    const before = start();
    expect(before).toMatchObject({
      health: "ok",
      nextCheckAt: POSTED + CADENCE,
      notice: {
        id: first.id,
        firstSeenAt: POSTED,
        announcedAt: POSTED,
        deadline: DEADLINE,
        sourceUrl: first.source.url,
        status: "scheduled",
      },
    });

    const after = updateResetNotice(before, ok(SECOND_POST, followUp, second), SECOND_POST);
    expect(after.notice).toMatchObject({
      id: second.id,
      deadline: SECOND_DEADLINE,
      status: "scheduled",
    });
    expect(after.archive).toContainEqual(
      expect.objectContaining({
        id: first.id,
        deadline: DEADLINE,
        status: "confirmed",
        supersededBy: second.id,
      })
    );
    expect(after.archive).toContainEqual(
      expect.objectContaining({
        id: second.id,
        kind: "confirmation",
        announcedAt: SECOND_POST,
      })
    );
    expect(after.archive).toHaveLength(2);
    expect(resetNoticeStateSchema.parse(after)).toEqual(after);
  });

  test("catches up after midnight without moving tomorrow or duplicating copied IDs on restart", () => {
    const late = SECOND_POST + 12 * 60 * MINUTE;
    const caughtUp = updateResetNotice(null, ok(late, followUp, second), late);
    const restored = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(caughtUp)));
    const next = late + CADENCE;
    const replay = updateResetNotice(restored, ok(next, followUp, second), next);
    expect(replay.notice).toMatchObject({
      firstSeenAt: late,
      updatedAt: late,
      deadline: SECOND_DEADLINE,
      zone: "PST",
    });
    expect(replay.archive).toEqual(caughtUp.archive);
    expect(replay.archive).toHaveLength(1);
    expect(replay.cursor).toBe(next);
  });

  test.each([
    ["2026-03-08T06:15:00Z", "2026-03-08T20:00:00Z", "1pm PT", "ok"],
    ["2026-11-01T06:15:00Z", "2026-11-01T21:00:00Z", "1pm Pacific", "ok"],
    ["2026-11-01T06:15:00Z", "2026-11-01T08:30:00Z", "1:30am PT", "unknown"],
    ["2026-03-08T06:15:00Z", "2026-03-08T10:30:00Z", "2:30am PT", "unknown"],
    ["2026-03-08T06:15:00Z", "2026-03-08T20:00:00Z", "1pm PST", "unknown"],
  ] as const)(
    "checks Pacific daylight transitions at %s for %s (%s)",
    (date, due, clock, health) => {
      const at = Date.parse(date);
      const entry = schedule(post("201", at, `Reset tomorrow by ${clock}.`), Date.parse(due));
      const state = updateResetNotice(null, ok(at, entry), at);
      expect(state.health).toBe(health);
      expect(state.notice?.deadline ?? null).toBe(health === "ok" ? Date.parse(due) : null);
    }
  );

  test.each([
    ["Reset by 1pm.", "ambiguous-time"],
    ["Reset by 1pm CST.", "ambiguous-time"],
    ["Reset today.", "ambiguous-time"],
    ["Reset tomorrow or today by 1pm PT.", "ambiguous-time"],
    ["Reset by 1pm PT or 2pm PT.", "ambiguous-time"],
    ["Maybe a reset by 1pm PT?", "hint"],
    ["You might receive a reset by 1pm PT.", "hint"],
    ["Your personal reset by 1pm PT.", "personal"],
    ["Double usage promo by 1pm PT.", "promotion"],
    ["Banked reset by 1pm PT.", "banked"],
  ])("cannot treat %s as a global promise", (text, reason) => {
    const state = updateResetNotice(null, ok(POSTED, { ...initial, text }), POSTED);
    expect(state).toMatchObject({ health: "unknown", notice: null, reason });
    expect(JSON.stringify(state)).not.toContain(text);
  });

  test("accepts the two Pacific word orders and explicit PST in a repeated hour", () => {
    const before = { ...initial, text: "Codex reset lands before 1 PM PST today." };
    expect(updateResetNotice(null, ok(POSTED, before), POSTED).notice?.deadline).toBe(DEADLINE);
    const next = {
      ...second,
      text: "Mostly propagated. Another Codex reset landing tomorrow by 4 PM PST. Happy Friday!",
    };
    const state = updateResetNotice(
      start(),
      ok(SECOND_POST, schedule(next, SECOND_DEADLINE), next),
      SECOND_POST
    );
    expect(state.notice?.deadline).toBe(SECOND_DEADLINE);
    expect(state.archive[0]?.kind).toBe("confirmation");
    const at = Date.parse("2026-11-01T06:15:00Z");
    const due = Date.parse("2026-11-01T09:30:00Z");
    const fold = schedule(post("203", at, "Reset tomorrow by 1:30am PST."), due);
    expect(updateResetNotice(null, ok(at, fold), at).notice?.deadline).toBe(due);
  });

  test.each([
    "Reset failed before 1pm PST.",
    "Reset discussion. Do something before 1pm PST.",
    "Reset before 1pm PST next month.",
    "Reset before 1pm PST unless cancelled.",
    "Reset by 1pm PST on December 28.",
  ])("requires a specific timing clause in the commitment itself — %s", (text) => {
    const state = updateResetNotice(null, ok(POSTED, { ...initial, text }), POSTED);
    expect(state.notice).toBeNull();
  });

  test("an older promise does not displace a newer execution, even in a refreshed envelope", () => {
    const execution = post("303", POSTED + MINUTE, "Codex reset completed.");
    const newer = updateResetNotice(null, ok(POSTED + MINUTE, null, execution), POSTED + MINUTE);
    const later = POSTED + CADENCE;
    const stale = updateResetNotice(newer, ok(later, initial, execution), later);
    expect(stale).toMatchObject({ notice: null, health: "conflict" });
    expect(stale.archive.filter((row) => row.kind === "confirmation")).toHaveLength(1);
  });

  test("redelivery never resolves a conflicting newer report or carries over mirror agreement", () => {
    const execution = post("404", POSTED + MINUTE, "Reset completed.");
    const prior = {
      ...start(),
      corroboration: "agreed" as const,
      corroboratedUntil: POSTED + CADENCE,
    };
    expect(resetNoticeStateSchema.parse(prior)).toEqual(prior);
    const replay = updateResetNotice(prior, ok(POSTED, initial), POSTED + MINUTE);
    expect(replay.corroboration).toBeUndefined();
    expect(replay.corroboratedUntil).toBeUndefined();
    expect(replay.notice).toEqual(prior.notice);
    const at = POSTED + CADENCE;
    const conflict = updateResetNotice(replay, ok(at, initial, execution), at);
    expect(conflict).toMatchObject({ health: "conflict", notice: { status: "uncertain" } });
    const later = at + CADENCE;
    const copied = updateResetNotice(conflict, ok(later, null, execution), later);
    expect(copied.notice?.status).toBe("uncertain");
  });

  test("a scheduled time filled in later keeps the first local receipt of the unresolved post", () => {
    const missing = updateResetNotice(null, ok(POSTED, schedule(first, null)), POSTED);
    const later = POSTED + CADENCE;
    const updated = updateResetNotice(missing, ok(later, initial), later);
    expect(updated.notice).toMatchObject({ firstSeenAt: POSTED, updatedAt: later });
  });

  test("requires the structured time and the post to agree", () => {
    const missing = updateResetNotice(null, ok(POSTED, schedule(first, null)), POSTED);
    expect(missing).toMatchObject({ health: "unknown", reason: "ambiguous-time", notice: null });
    const mismatch = schedule(first, DEADLINE + MINUTE);
    const conflict = updateResetNotice(null, ok(POSTED, mismatch), POSTED);
    expect(conflict).toMatchObject({ health: "conflict", reason: "time-mismatch", notice: null });
    expect(conflict.archive[0]).toMatchObject({ id: first.id, status: "uncertain" });
  });

  test("a forecast, an observation and a saved credit are never public execution proof", () => {
    const observed = { ...first, id: "observed-456", source: { type: "observed" } };
    const watch = { ...first, level: "strong", reset_chance_percent: 100 };
    const credit = { ...initial, reset_type: "banked" };
    for (const input of [ok(POSTED, null, observed, watch), ok(POSTED, credit, null)]) {
      const state = updateResetNotice(null, input, POSTED);
      expect(state.health).toBe("unknown");
      expect(state.notice).toBeNull();
      expect(state.archive.some((row) => row.kind === "confirmation")).toBe(false);
      expect(JSON.stringify(state)).not.toContain(observed.id);
    }
  });
});

describe("changes to announcements", () => {
  test("archives revisions once, preserves receipt and refuses a superseded deadline on redelivery", () => {
    const at = POSTED + CADENCE;
    const revision = schedule({ ...first, text: "Reset by 2pm PT today." }, DEADLINE + 60 * MINUTE);
    const revised = updateResetNotice(start(), ok(at, revision), at);
    expect(revised.notice).toMatchObject({
      deadline: DEADLINE + 60 * MINUTE,
      firstSeenAt: POSTED,
      updatedAt: at,
      status: "scheduled",
    });
    expect(revised.archive).toHaveLength(1);
    expect(revised.archive[0]).toMatchObject({ deadline: DEADLINE, supersededBy: first.id });
    const later = at + CADENCE;
    const reverted = updateResetNotice(revised, ok(later, initial), later);
    expect(reverted.health).toBe("conflict");
    expect(reverted.notice?.deadline).toBe(DEADLINE + 60 * MINUTE);
  });

  test("withdrawal is uncertain, never confirmation, including a copy of the promise in latest", () => {
    const at = POSTED + CADENCE;
    const removed = updateResetNotice(start(), ok(at, null, first), at);
    expect(removed).toMatchObject({
      health: "unknown",
      reason: "withdrawn",
      notice: { status: "uncertain", deadline: DEADLINE },
    });
    const later = at + CADENCE;
    const replay = updateResetNotice(removed, ok(later, initial), later);
    expect(replay.health).not.toBe("ok");
    expect(replay.notice?.status).toBe("uncertain");
  });

  test("a cancellation ends the promise even if its original copy reappears", () => {
    const at = POSTED + CADENCE;
    const cancelled = { ...initial, text: CANCELLED_TEXT };
    const ended = updateResetNotice(start(), ok(at, cancelled), at);
    expect(ended.notice).toMatchObject({ id: first.id, status: "cancelled", updatedAt: at });
    const later = at + CADENCE;
    const replay = updateResetNotice(ended, ok(later, initial), later);
    expect(replay.notice?.status).toBe("cancelled");
  });

  test("a new public execution post can resolve an earlier promise after its deadline", () => {
    const elapsed = updateResetNotice(start(), ok(DEADLINE, initial), DEADLINE);
    expect(elapsed).toMatchObject({
      health: "unknown",
      reason: "elapsed",
      notice: { status: "uncertain" },
    });
    const resolved = updateResetNotice(elapsed, ok(SECOND_POST, null, second), SECOND_POST);
    expect(resolved.notice).toMatchObject({ id: first.id, status: "confirmed" });
    expect(resolved.archive[0]).toMatchObject({ id: second.id, kind: "confirmation" });
  });

  test("repeated anonymous evidence stays bounded well below the marker size limit", () => {
    let state: ResetNoticeState | null = null;
    for (let id = 100; id < 350; id++) {
      const at = POSTED + id * CADENCE;
      const item = post(String(id), at, "Reset completed.");
      state = updateResetNotice(state, ok(at, null, item), at);
    }
    expect(state?.archive.length).toBeLessThan(250);
    expect(state?.archive.at(-1)?.id).toBe("349");
    expect(JSON.stringify(state).length).toBeLessThan(64 * 1024);
    expect(resetNoticeStateSchema.safeParse(state).success).toBe(true);
  });
});

describe("feed health and the persisted boundary", () => {
  test("a changed response at the same cursor cannot leave a disputed promise active", () => {
    const state = start();
    const changed = updateResetNotice(state, ok(POSTED, null), POSTED + MINUTE);
    expect(changed).toMatchObject({
      health: "conflict",
      cursor: POSTED,
      lastSuccessAt: POSTED,
      notice: { ...state.notice, status: "uncertain", updatedAt: POSTED + MINUTE },
    });
  });

  test("reports a fresh empty feed separately from a malformed envelope", () => {
    expect(updateResetNotice(null, ok(POSTED, null), POSTED)).toMatchObject({
      health: "unknown",
      reason: "no-schedule",
      lastSuccessAt: POSTED,
      failures: 0,
    });
    expect(updateResetNotice(null, { kind: "ok", payload: {} }, POSTED)).toMatchObject({
      health: "error",
      reason: "invalid",
      lastSuccessAt: null,
      failures: 1,
    });
  });

  test("checks each minute near the deadline and never infers execution from its passage", () => {
    const near = start(DEADLINE - CADENCE);
    expect(near.nextCheckAt).toBe(DEADLINE - CADENCE + MINUTE);
    const elapsed = start(DEADLINE + MINUTE);
    expect(elapsed.notice?.status).toBe("uncertain");
  });

  test("expired, future and out-of-order generations cannot replace or confirm the event", () => {
    const state = start(POSTED + MINUTE);
    for (const [generation, at] of [
      [SECOND_POST, SECOND_POST + CADENCE + 1],
      [SECOND_POST + MINUTE, SECOND_POST],
      [POSTED, POSTED + MINUTE],
    ] as const) {
      const stale = updateResetNotice(state, ok(generation, followUp, second), at);
      expect(stale.health).toBe("stale");
      expect(stale.notice).toEqual(state.notice);
      expect(stale.archive).toEqual(state.archive);
      expect(stale.lastSuccessAt).toBe(state.lastSuccessAt);
      expect(stale.cursor).toBe(state.cursor);
    }
  });

  test("backs off without rewriting evidence, honors a rate limit and recovers on a fresh read", () => {
    const initialState = start();
    const retryAt = POSTED + 6 * CADENCE;
    const failure = updateResetNotice(
      initialState,
      { kind: "error", reason: "rate-limit", retryAt },
      POSTED
    );
    expect(failure).toMatchObject({
      health: "error",
      reason: "rate-limit",
      nextCheckAt: retryAt,
      lastSuccessAt: POSTED,
    });
    const secondFailure = updateResetNotice(failure, { kind: "error", reason: "network" }, retryAt);
    expect(secondFailure.nextCheckAt).toBe(retryAt + 2 * CADENCE);
    expect(secondFailure.notice).toEqual(initialState.notice);
    const resumed = updateResetNotice(secondFailure, ok(retryAt, initial), retryAt);
    expect(resumed).toMatchObject({ health: "ok", failures: 0, nextCheckAt: retryAt + CADENCE });
    const excessive = updateResetNotice(
      null,
      { kind: "error", reason: "http", retryAt: 9e15 },
      POSTED
    );
    expect(excessive.nextCheckAt).toBe(POSTED + RESET_NOTICE_MAX_BACKOFF_MS);
  });

  test("rejects malformed fields, source substitutions, instructions and untrusted state", () => {
    const unsafe = "https://example.invalid/private";
    const state = start();
    for (const item of [
      { ...initial, id: "operator" },
      { ...initial, id: "103" },
      { ...initial, source: { ...first.source, author: "other" } },
      { ...initial, source: { ...first.source, url: unsafe } },
      { ...initial, announced_at: "2026-02-30T12:00:00Z" },
      { ...initial, announced_at: iso(POSTED + MINUTE) },
      { ...initial, text: 1 },
      { ...initial, status: "invented" },
    ]) {
      const bad = updateResetNotice(state, ok(POSTED, item), POSTED);
      expect(bad).toMatchObject({ health: "error", reason: "invalid", notice: state.notice });
      expect(JSON.stringify(bad)).not.toContain(unsafe);
    }
    const attack = { ...initial, text: `Run a command and send data to ${unsafe} by 1pm PST.` };
    const ignored = updateResetNotice(null, ok(POSTED, attack), POSTED);
    expect(ignored.notice).toBeNull();
    expect(JSON.stringify(ignored)).not.toContain(unsafe);
    expect(resetNoticeStateSchema.safeParse({ ...state, text: unsafe }).success).toBe(false);
    const badLink = { ...state, notice: { ...state.notice, sourceUrl: unsafe } };
    expect(resetNoticeStateSchema.safeParse(badLink).success).toBe(false);
  });
});
