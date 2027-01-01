import {
  changesetIdFor,
  repoUrlFromRepoRef,
  type ChangesetRepoRef,
} from "@minsky/shared/changeset-id";
import { A2_STALE_INFLIGHT_TTL_MS } from "../widgets/reviewer-bot-status";
import { headKey, passKey, type activity, type Pass } from "./activity";
import type { QueuePull } from "./github";

type Activity = Awaited<ReturnType<typeof activity>>["records"];
type RecordForHead = ReturnType<Activity["get"]>;

const priority = {
  failed: 0,
  delayed: 1,
  unknown: 3,
  stale: 4,
  unreviewed: 5,
  skipped: 6,
  running: 7,
  posted: 8,
};

type State = keyof typeof priority;

export const earlierDeliveriesReason = "Earlier delivery history unavailable";

function classify(
  item: QueuePull,
  record: RecordForHead,
  nowMs: number
): { state: State; reason: string; elapsedMs?: number } {
  if (!record) return { state: "unknown", reason: "Review activity unavailable" };
  const { acquired, expires, outcome, delivery, failure, circuit } = record;
  if (acquired && expires && Date.parse(expires) > nowMs && Date.parse(acquired) <= nowMs) {
    const elapsedMs = nowMs - Date.parse(acquired);
    return elapsedMs > A2_STALE_INFLIGHT_TTL_MS
      ? { state: "delayed", reason: "Long-running review · check the worker", elapsedMs }
      : { state: "running", reason: "Active review lease", elapsedMs };
  }

  const posted = item.verdict && item.postedAt ? Date.parse(item.postedAt) : 0;
  const delivered = delivery ? Date.parse(delivery) : 0;
  const lastFailure = failure ? Date.parse(failure) : 0;
  const success = Math.max(posted, outcome === "review_submitted" ? delivered : 0);
  if (item.noticeAt && Date.parse(item.noticeAt) > Math.max(success, lastFailure, delivered)) {
    return { state: "failed", reason: "Reviewer posted a failure notice" };
  }
  if (lastFailure > success) {
    return {
      state: "failed",
      reason: circuit ? "Repeated submission failures · circuit open" : "Review submission failed",
    };
  }
  if (delivered > posted) {
    if (outcome === "failed") return { state: "failed", reason: "Review attempt failed" };
    if (outcome === "skipped") return { state: "skipped", reason: "Reviewer recorded a skip" };
    if (outcome === "duplicate") {
      return { state: "unknown", reason: "Duplicate delivery · original review unconfirmed" };
    }
    if (outcome !== "review_submitted") {
      return { state: "unknown", reason: "Delivery recorded · completion unconfirmed" };
    }
  }
  if ((acquired || expires) && (!acquired || Date.parse(acquired) > success)) {
    return { state: "unknown", reason: "Lease expired or incomplete · check the worker" };
  }
  if (!item.complete) return { state: "unknown", reason: "Standing bot review unconfirmed" };
  // A posted review stands at any age: leases and submission failures, checked above, are
  // looked up without a time limit. Only a PR with no review depends on the older deliveries.
  if (record.since && !delivery && !item.reviewed) {
    return { state: "unknown", reason: earlierDeliveriesReason };
  }
  if (item.verdict) {
    return {
      state: "posted",
      reason:
        item.verdict === "changes_requested"
          ? "Inspect the requested changes"
          : "Bot review posted",
    };
  }
  if (item.reviewed) return { state: "stale", reason: "Review covers another commit" };
  if (outcome === "review_submitted") {
    return { state: "unknown", reason: "Submission recorded · bot review unavailable" };
  }
  return {
    state: "unreviewed",
    reason: item.draft ? "Draft · no submitted bot review" : "No submitted bot review",
  };
}

export function makeRow(
  item: QueuePull,
  activityByHead: Activity,
  passes: Map<string, Pass[] | null>,
  defaultRepo: ChangesetRepoRef | null,
  nowMs: number
) {
  const { complete, single, createdAt, updatedAt, ...pull } = item;
  const key = headKey(item);
  const record = activityByHead.get(key);
  const status = classify(item, record, nowMs);
  const iteration = single && complete ? (record?.iteration ?? null) : null;
  const times = [
    record?.latest_delivery,
    record?.delivery,
    record?.failure,
    record?.acquired,
    item.postedAt,
    item.noticeAt,
  ]
    .filter((v): v is string => Boolean(v))
    .map((v) => Date.parse(v));
  const latest = times.length ? Math.max(...times) : Date.parse(updatedAt);
  const findings = iteration && record ? record.findings : null;
  const rank =
    status.state === "posted" && item.verdict === "changes_requested" ? 2 : priority[status.state];
  return {
    ...pull,
    changesetId: changesetIdFor(repoUrlFromRepoRef(item), item.pr, defaultRepo),
    ...status,
    elapsedMs: status.elapsedMs ?? null,
    rank,
    activityAt: new Date(latest).toISOString(),
    activityFromPR: !times.length,
    quietMs: Math.max(0, nowMs - latest),
    openedAt: createdAt,
    failures: status.state === "failed" ? (record?.failures ?? null) : 0,
    deliveries: record?.deliveries ?? null,
    duplicates: record?.duplicates ?? null,
    deliverySince: record?.since ?? null,
    iteration,
    findings: findings?.slice(0, 20) ?? null,
    moreFindings: Boolean(findings && findings.length > 20),
    passes: iteration ? (passes.get(passKey({ ...item, iteration })) ?? null) : null,
  };
}
