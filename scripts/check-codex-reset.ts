#!/usr/bin/env bun
/** Public notice delivery only. A public report never confirms a private account refill. */
import { z } from "zod";
import { activeAnnouncement, readBulletin } from "@minsky/domain/capacity/reset-bulletins";
import { readResetHour } from "@minsky/domain/capacity/reset-day";
import { withResetDay } from "@minsky/domain/capacity/reset-day-changes";
import {
  RESET_NOTICE_FRESH_MS,
  currentResetDay,
  retryResetRead,
  updateResetNotice,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import {
  fetchResetBeacon,
  fetchResetEvidence,
  fetchResetStatus,
  readResetCache,
  writeResetCache,
  type ResetTransportResult,
} from "./codex-reset-io";

export interface ResetCheckIo {
  now(): number;
  read(): Promise<ResetNoticeState | null>;
  beacon(now: number): Promise<ResetTransportResult>;
  evidence?(now: number, remainingMs?: number): Promise<ResetTransportResult>;
  fetch(now: number): Promise<ResetTransportResult>;
  write(state: ResetNoticeState): Promise<void>;
}

const RESET_POLL_MS = 60_000;
// Match the complete public child watchdog in the Ops loop.
const RESET_TICK_BUDGET_MS = 15_000;

const instant = z.iso.datetime({ offset: true }).transform(Date.parse);
const beaconReport = z.object({
  calculatedAt: instant,
  validUntil: instant,
  staleSince: z.null(),
  sourceHealth: z.array(z.unknown()).length(0),
  publicationState: z.string(),
  answer: z.object({
    state: z.string(),
    deadline: instant.nullable(),
    posts: z.array(
      z.object({
        postId: z.string(),
        authorHandle: z.string(),
        sourceUrl: z.string(),
        publishedAt: instant,
      })
    ),
  }),
});

// A generation can predate our receipt. Allow for a complete Ops minute
// and a full reader invocation without shortening the shared cache interval.
function refreshBefore(state: ResetNoticeState, until: number) {
  const lead = RESET_POLL_MS + RESET_TICK_BUDGET_MS;
  return Math.min(state.nextCheckAt, Math.max(state.checkedAt + RESET_POLL_MS, until - lead));
}

function differentTopic(
  { answer, publicationState }: z.infer<typeof beaconReport>,
  post: NonNullable<ResetNoticeState["notice"]>
) {
  const unrelated = answer.posts.every(
    (p) =>
      p.postId !== post.id &&
      /^[1-9]\d{0,19}$/.test(p.postId) &&
      p.sourceUrl === `https://x.com/thsottiaux/status/${p.postId}` &&
      p.authorHandle === "thsottiaux"
  );
  return (
    unrelated &&
    (answer.posts.length > 0 || (answer.state === "hinted" && publicationState === "hinted"))
  );
}

function attributed(
  report: z.infer<typeof beaconReport>,
  post: NonNullable<ResetNoticeState["notice"]>
) {
  const { answer, publicationState } = report;
  const [source] = answer.posts;
  if (
    answer.posts.length !== 1 ||
    source?.postId !== post.id ||
    source.publishedAt !== post.announcedAt ||
    source.authorHandle !== "thsottiaux" ||
    source.sourceUrl !== post.sourceUrl
  )
    return false;
  return (
    publicationState === "withdrawn" ||
    (publicationState === "scheduled" &&
      answer.state === "scheduled" &&
      answer.deadline !== null &&
      answer.deadline > post.announcedAt)
  );
}

function comparison(state: ResetNoticeState, beacon: ResetTransportResult | null) {
  const post = state.notice;
  const parsed = beaconReport.safeParse(beacon?.kind === "ok" ? beacon.payload : null);
  if (
    !parsed.success ||
    !post ||
    parsed.data.calculatedAt !== state.beaconCursor ||
    parsed.data.validUntil <= state.checkedAt ||
    parsed.data.calculatedAt < post.announcedAt
  )
    return { comparison: "unknown" } as const;
  if (differentTopic(parsed.data, post)) return { comparison: "other-post" } as const;
  const { answer } = parsed.data;
  if (state.corroboration === "disagreed" && attributed(parsed.data, post)) {
    if (parsed.data.publicationState === "withdrawn") return { comparison: "withdrawn" } as const;
    return {
      comparison: "conflict",
      ...(answer.deadline !== null && answer.deadline !== post.deadline
        ? { otherDeadline: answer.deadline }
        : {}),
    } as const;
  }
  return { comparison: state.corroboration === "agreed" ? "same-post" : "unknown" } as const;
}

/** Compare two interpretations of the same post. This is still one source. */
function crossCheck(
  state: ResetNoticeState,
  response: ResetTransportResult,
  previous: ResetNoticeState | null
): Partial<ResetNoticeState> {
  const unavailable = { corroboration: "unavailable" } as const;
  const post = state.notice;
  const valid =
    (state.health === "ok" && post?.status === "scheduled") ||
    (state.reason === "needs-agreement" && post?.status === "uncertain" && post.suspendedFor);
  // A fresh withdrawal still matters during an outage of the primary. An outage
  // can never provide the primary evidence needed to restore a suspended post.
  if (
    !post ||
    (!valid && post.status !== "scheduled" && !post.suspendedFor) ||
    post.status === "cancelled" ||
    post.status === "confirmed" ||
    response.kind !== "ok" ||
    state.cursor === null
  ) {
    return unavailable;
  }
  const parsed = beaconReport.safeParse(response.payload);
  if (!parsed.success) return unavailable;
  const { answer, calculatedAt, validUntil, publicationState } = parsed.data;
  if (
    (state.beaconCursor !== undefined && calculatedAt < state.beaconCursor) ||
    calculatedAt > state.checkedAt ||
    validUntil <= state.checkedAt ||
    calculatedAt < post.announcedAt
  )
    return unavailable;
  // Each tracker has its own clock. Remember the latest usable generation even
  // after recovering, so a cache replay cannot act like a fresh withdrawal.
  const generation = { beaconCursor: calculatedAt };
  const until = Math.min(post.deadline, state.cursor + RESET_NOTICE_FRESH_MS, validUntil);
  if (!attributed(parsed.data, post)) {
    return {
      ...generation,
      ...unavailable,
      ...(valid ? { nextCheckAt: refreshBefore(state, until) } : {}),
    };
  }
  // A copy of the old clock can outlive a verified in-place revision on both feeds.
  // Keep it retired. A new, attributed withdrawal still has to be processed.
  if (
    publicationState !== "withdrawn" &&
    answer.deadline !== post.deadline &&
    state.archive.some(
      (old) =>
        old.kind === "promise" &&
        old.id === post.id &&
        old.supersededBy === post.id &&
        old.deadline === answer.deadline
    )
  )
    return { ...generation, ...unavailable };
  if (publicationState === "withdrawn" || answer.deadline !== post.deadline) {
    const cause = publicationState === "withdrawn" ? "withdrawn" : "tracker-dispute";
    if (
      calculatedAt === state.beaconCursor &&
      post.suspendedFor === cause &&
      post.disputedAt !== undefined &&
      post.disputedAt >= calculatedAt
    )
      return unavailable;
    return {
      ...generation,
      // Keep the dated primary under observation during a disagreement.
      // This never grants authority or shortens a retry after a read failure.
      ...(valid && previous?.cursor !== state.cursor && until > state.checkedAt
        ? { nextCheckAt: refreshBefore(state, until) }
        : {}),
      health: "conflict",
      reason: cause,
      corroboration: "disagreed",
      notice: {
        ...post,
        status: "uncertain",
        suspendedFor: cause,
        disputedAt: Math.max(
          post.disputedAt ?? (post.suspendedFor ? post.updatedAt : 0),
          calculatedAt,
          state.cursor
        ),
        updatedAt: state.checkedAt,
      },
    };
  }
  // Existing suspended notices can lack a generation. Their observation time
  // is a conservative bound for recovery after an upgrade.
  const disputedAt = post.disputedAt ?? (post.suspendedFor ? post.updatedAt : undefined);
  if (
    !valid ||
    previous?.cursor === state.cursor ||
    until <= state.checkedAt ||
    // An advancing cache can still describe the schedule before the withdrawal.
    (disputedAt !== undefined && Math.min(state.cursor, calculatedAt) <= disputedAt)
  )
    return { ...generation, ...unavailable };
  const notice = { ...post, status: "scheduled" as const };
  if (post.status !== "scheduled") notice.updatedAt = state.checkedAt;
  delete notice.suspendedFor;
  delete notice.disputedAt;
  return {
    ...generation,
    health: "ok",
    reason: null,
    notice,
    corroboration: "agreed",
    corroboratedUntil: until,
    nextCheckAt: refreshBefore(state, until),
  };
}

/** Only the enrolled Ops loop persists results. No catch-up burst after sleep. */
export async function runResetCheck(io: ResetCheckIo, mode: "tick" | "preview" = "tick") {
  const previous = mode === "tick" ? await io.read() : null;
  const started = io.now();
  if (previous && started < previous.checkedAt) throw new Error("reset reader clock regressed");
  const live = activeAnnouncement(previous, started);
  const due = !previous?.bulletin || started >= previous.bulletin.nextAt;
  if (previous && started < previous.nextCheckAt) {
    if (!io.evidence || !live || !due) return { checked: false, state: previous };
    // A follow-up tick must not freshen either schedule or move their retry clocks.
    const page = await io.evidence(started);
    const now = io.now();
    if (now < started) throw new Error("reset reader clock regressed");
    const state = { ...previous };
    state.bulletin = readBulletin(state, previous, null, page, null, now, started);
    await io.write(state);
    return { checked: true, state };
  }

  const backoff = previous?.beaconBackoff;
  const [response, beacon, concurrent] = await Promise.all([
    io.fetch(started),
    backoff && started < backoff.until ? null : io.beacon(started),
    // A day also reads the recent posts: the author can give its hour in one of them.
    io.evidence && due && (live || !previous || currentResetDay(previous, started))
      ? io.evidence(started)
      : null,
  ]);
  let page = concurrent;
  let pollAt = started;
  if (!page && io.evidence && due && previous && !live) {
    // A replacement can already have a reply. Keep this one extra read inside the
    // original child deadline, leaving one second to validate and persist the result.
    pollAt = io.now();
    const remaining = RESET_TICK_BUDGET_MS - (pollAt - started) - 1000;
    const next = updateResetNotice(previous, response, pollAt);
    if (pollAt >= started && (activeAnnouncement(next, pollAt) || currentResetDay(next, pollAt))) {
      page =
        remaining > 0 ? await io.evidence(pollAt, remaining) : { kind: "error", reason: "network" };
    }
  }
  const received = io.now();
  if (received < started) throw new Error("reset reader clock regressed");
  const reading = updateResetNotice(previous, response, received);
  const state: ResetNoticeState = {
    ...reading,
    ...(beacon ? crossCheck(reading, beacon, previous) : { corroboration: "unavailable" as const }),
  };
  if (state.resetDay && response.kind === "ok" && state.failures === 0) {
    state.resetDay = readResetHour(
      state.resetDay,
      response.payload,
      page?.kind === "ok" ? page.payload : null,
      received
    );
    state.resetDayChanges = withResetDay(state.resetDayChanges ?? [], state.resetDay, received);
  }
  // An announced day rests on the primary feed alone. Read again before that reading
  // expires, or the page would drop the day between two ordinary checks.
  // A failed read keeps its own backoff.
  if (state.failures === 0 && state.cursor !== null && currentResetDay(state, received))
    state.nextCheckAt = refreshBefore(state, state.cursor + RESET_NOTICE_FRESH_MS);
  if (beacon?.kind === "error") {
    const failures = backoff?.failures ?? 0;
    state.beaconBackoff = {
      until: retryResetRead(received, failures, beacon.retryAt),
      failures: failures + 1,
    };
  } else if (!beacon && backoff) {
    state.beaconBackoff = backoff;
  } else {
    delete state.beaconBackoff;
  }
  if (io.evidence)
    state.bulletin = readBulletin(
      state,
      previous,
      response,
      page,
      comparison(state, beacon),
      received,
      pollAt
    );
  if (mode === "tick") await io.write(state);
  return { checked: true, state };
}

async function main() {
  const args = Bun.argv.slice(2);
  const preview = args.length === 1 && args[0] === "--preview";
  if (!preview && (args.length > 0 || process.env.CAPACITY_OPS !== "1")) {
    console.error("Use --preview to check the public Codex feed without changing stored notices.");
    return 2;
  }
  const { state } = await runResetCheck(
    {
      now: Date.now,
      read: readResetCache,
      fetch: fetchResetStatus,
      beacon: fetchResetBeacon,
      evidence: (at, remaining) =>
        fetchResetEvidence(at, fetch, (ms) => AbortSignal.timeout(Math.min(ms, remaining ?? ms))),
      write: writeResetCache,
    },
    preview ? "preview" : "tick"
  );
  if (preview) {
    console.log(
      JSON.stringify({
        health: state.health,
        checkedAt: state.checkedAt,
        nextCheckAt: state.nextCheckAt,
        corroboration: state.corroboration,
        reason: state.reason,
        status: state.notice?.status ?? null,
        deadline: state.notice?.deadline ?? null,
        bound: state.notice?.bound ?? null,
        resetDay: currentResetDay(state, Date.now()) ?? null,
        post: state.notice?.id ?? null,
        comparison: state.bulletin?.comparison,
        archive: state.bulletin?.archive,
        otherDeadline: state.bulletin?.otherDeadline ?? null,
        feed: state.bulletin?.feed,
      })
    );
  }
  const failed = state.health === "error" || state.health === "stale";
  if (failed) console.error(`Codex reset feed check failed (${state.reason ?? state.health}).`);
  return failed ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch {
    // A host error may contain a local path. The supervisor records the nonzero exit.
    console.error("Could not check the public Codex reset schedule.");
    process.exitCode = 1;
  }
}
