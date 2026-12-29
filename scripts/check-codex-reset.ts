#!/usr/bin/env bun
/** Public notice delivery only. A public report never confirms a private account refill. */
import { z } from "zod";
import {
  RESET_NOTICE_FRESH_MS,
  currentResetDay,
  retryResetRead,
  updateResetNotice,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import {
  fetchResetBeacon,
  fetchResetStatus,
  readResetCache,
  writeResetCache,
  type ResetTransportResult,
} from "./codex-reset-io";

export interface ResetCheckIo {
  now(): number;
  read(): Promise<ResetNoticeState | null>;
  beacon(now: number): Promise<ResetTransportResult>;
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
  const [source] = answer.posts;
  const until = Math.min(post.deadline, state.cursor + RESET_NOTICE_FRESH_MS, validUntil);
  if (
    publicationState !== "scheduled" ||
    answer.state !== "scheduled" ||
    answer.deadline !== post.deadline ||
    answer.posts.length !== 1 ||
    !source ||
    source.authorHandle !== "thsottiaux" ||
    source.postId !== post.id ||
    source.sourceUrl !== post.sourceUrl ||
    source.publishedAt !== post.announcedAt
  ) {
    if (
      calculatedAt === state.beaconCursor &&
      post.suspendedFor === "tracker-dispute" &&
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
      reason: "tracker-dispute",
      corroboration: "disagreed",
      notice: {
        ...post,
        status: "uncertain",
        suspendedFor: "tracker-dispute",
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
  if (previous && started < previous.nextCheckAt) return { checked: false, state: previous };

  const backoff = previous?.beaconBackoff;
  const [response, beacon] = await Promise.all([
    io.fetch(started),
    backoff && started < backoff.until ? null : io.beacon(started),
  ]);
  const received = io.now();
  if (received < started) throw new Error("reset reader clock regressed");
  const reading = updateResetNotice(previous, response, received);
  const state: ResetNoticeState = {
    ...reading,
    ...(beacon ? crossCheck(reading, beacon, previous) : { corroboration: "unavailable" as const }),
  };
  // A dated reply depends on primary freshness alone. Leave room for a
  // complete Ops tick, including while an unrelated timed post is disputed.
  if (state.cursor !== null && currentResetDay(state, received)?.status === "announced") {
    state.nextCheckAt = refreshBefore(state, state.cursor + RESET_NOTICE_FRESH_MS);
  }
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
        resetDay: currentResetDay(state, Date.now()),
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
