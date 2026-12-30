import type { ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import type { ResetTransportResult } from "./codex-reset-io";
import { runResetCheck, type ResetCheckIo } from "./check-codex-reset";
import { pendingResetNews, type waitForNews } from "./codex-reset-delivery";

export const POSTED = "2026-12-25T19:39:35.000Z";
export const DUE = "2026-12-25T21:00:00.000Z";
export const START = Date.parse(POSTED) + 10_000;
export const POST = "2136547424890200433";

export function feed(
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

export function forecast(at: number) {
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

export function example() {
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

export const INVALID_WITHDRAWAL = "invalid withdrawal";
export const REVISED_ADVICE_ID = "001ed256-670d-4b2d-9f8f-ccf24bafe4d8";
export const TEN_MINUTE_ADVICE = "You have 10 mins";
export const minuteMs = 60_000;
export const sourceRoot = "https://x.com/thsottiaux/status/";
export const later = Date.parse("2026-12-26T22:21:00Z");
export const decPost = "2136595292728484104";
export const by = "2026-12-27T00:00:00.000Z";
export const asUTC = (time: number) => new Date(time).toISOString();
export const secondText =
  "Mostly propagated. Second reset landing tomorrow by 4pm PST. Enjoy the holidays.";
export function archiveRow(sourceId: string, at: number, textFull: string) {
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
export const activity = archiveRow("2136950463580999714", later + 7_000, "It is time");
export const advice = archiveRow(
  "2136950577896870018",
  later + 35_000,
  "Give it 15 mins, should be all set"
);
export const reply = archiveRow(
  "2136951193494839677",
  later + 181_000,
  "@someone You have 10 mins"
);

export function resetEvents(state: ResetNoticeState) {
  if (!state.bulletin) throw new Error("Missing public reset bulletin");
  return state.bulletin.events;
}

export function evidenceExample() {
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

// Each example has a separate in-memory recipient. Never wake an actual worker.
export function receiver(): {
  io: Parameters<typeof waitForNews>[0];
  empty: ReturnType<typeof pendingResetNews>;
  stopped: string[];
  wake(): void;
  breakLink(): void;
  end(): void;
} {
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
