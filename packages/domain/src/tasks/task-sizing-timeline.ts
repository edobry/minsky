import type { HistoryRow } from "./task-sizing-history";

const earliest = (times: number[]) => (times.length ? Math.min(...times) : null);
const validPr = (number: unknown): number is number =>
  typeof number === "number" && Number.isSafeInteger(number) && number > 0;

/** A task can have a closed attempt followed by another PR. Prefer the
 * forge's merge time for each PR, then stop at the first linked merge. */
function firstMerge(row: HistoryRow, measuredAt: number) {
  const merges = new Map<number, { at: number; number: number; source: string }>();
  for (const e of row.events) {
    if (!validPr(e.mergedPr) || e.at < row.created || e.at > measuredAt) continue;
    if ((merges.get(e.mergedPr)?.at ?? Infinity) > e.at) {
      merges.set(e.mergedPr, { at: e.at, number: e.mergedPr, source: "project-event" });
    }
  }
  for (const r of row.receipts) {
    const at = r.mergedAt;
    if (!validPr(r.number) || at === null || at < row.created || at > measuredAt || at < r.at)
      continue;
    const prior = merges.get(r.number);
    if (prior?.source !== "webhook" || prior.at > at) {
      merges.set(r.number, { at, number: r.number, source: "webhook" });
    }
  }
  return [...merges.values()].sort((a, b) => a.at - b.at || a.number - b.number)[0];
}

function pull(row: HistoryRow, number: number, through: number, merged: boolean) {
  const seen = new Set<string>();
  const receipts = row.receipts
    .filter((r) => r.number === number && r.at <= through)
    .toSorted((a, b) => a.changed - b.changed)
    .filter((r) => {
      if (seen.has(r.delivery)) return false;
      seen.add(r.delivery);
      return true;
    });
  const opening = receipts.find((r) => r.action === "opened" && r.changed <= through);
  const linked = row.events.filter((e) => e.createdPr === number && e.at <= through);
  const openedAt = earliest([...linked.map((e) => e.at), ...receipts.map((r) => r.at)]);
  const reviews = row.reviews
    .filter((r) => r.number === number && r.at <= through && r.at >= (openedAt ?? row.created))
    .toSorted((a, b) => a.at - b.at);
  const original = reviews.find((r) => r.head === opening?.head && r.iteration === 1);
  const requested = reviews.find((r) => r.verdict === "request_changes");
  const revisions = new Set(reviews.map((r) => r.head));
  const revisionTimes: number[] = [];
  let state = opening || linked.length ? "open" : "unknown";
  for (const event of receipts) {
    if (event.changed > through) continue;
    if (event.action === "closed") state = "closed";
    if (event.action === "reopened") state = "open";
    if (event.action === "synchronize") {
      revisions.add(event.head);
      revisionTimes.push(event.changed);
    }
  }
  if (opening) revisions.delete(opening.head);
  const files = opening?.files;
  return {
    number,
    openedAt,
    state: merged ? "merged" : state,
    files: typeof files === "number" && Number.isSafeInteger(files) && files >= 0 ? files : null,
    openingReview:
      original?.verdict === "approve" || original?.verdict === "request_changes"
        ? original.verdict
        : null,
    reviews: reviews.map(({ at, iteration, blockers, verdict }) => ({
      at,
      iteration,
      blockers,
      verdict,
    })),
    revisions: opening ? revisions.size : null,
    revisionTimes,
    revisedAfterRequest:
      !!requested && reviews.some((r) => r.at > requested.at && r.head !== requested.head),
  };
}

/** Limit evidence only after applying this boundary, including in the SQL query. */
export function fromTaskCreation(input: HistoryRow): HistoryRow {
  const from = input.created;
  return {
    ...input,
    events: input.events.filter((e) => e.at >= from),
    workspaces: input.workspaces.filter((w) => w.started >= from),
    launches: input.launches.filter((l) => l.started >= from),
    receipts: input.receipts.filter((r) => r.at >= from && r.changed >= from),
    reviews: input.reviews.filter((r) => r.at >= from),
  };
}

export function taskTimeline(input: HistoryRow, measuredAt: number) {
  const row = fromTaskCreation(input);
  const accepted = firstMerge(row, measuredAt);
  const through = accepted?.at ?? measuredAt;
  const events = row.events.filter((e) => e.at <= through).toSorted((a, b) => a.at - b.at);
  const transitions = events.flatMap((e) => (e.status ? [{ at: e.at, status: e.status }] : []));
  const first = (status: string) => transitions.find((e) => e.status === status)?.at ?? null;
  const numbers = new Set(
    [
      ...events.flatMap((e) => [e.createdPr, e.mergedPr]),
      ...row.receipts.filter((r) => r.at <= through).map((r) => r.number),
    ].filter(validPr)
  );
  const pulls = [...numbers]
    .map((n) => pull(row, n, through, n === accepted?.number))
    .sort((a, b) => (a.openedAt ?? Infinity) - (b.openedAt ?? Infinity) || a.number - b.number);
  const workspaces = row.workspaces.filter((w) => w.started <= through).map((w) => w.started);
  const launches = row.launches.filter((l) => l.started <= through);
  return {
    taskId: row.taskId,
    status: row.status,
    requested: null,
    created: row.created,
    firstPlanning: first("PLANNING"),
    firstReady: first("READY"),
    firstWork: first("IN-PROGRESS"),
    firstInReview: first("IN-REVIEW"),
    transitions,
    workspaces: workspaces.length,
    workspaceStarts: workspaces,
    launches: launches.length,
    attempts: launches.map(({ started, ended }) => ({
      started,
      ended: ended !== null && ended <= through ? ended : null,
    })),
    pulls,
    mergedAt: accepted?.at ?? null,
    mergedPr: accepted?.number ?? null,
    mergeSource: accepted?.source ?? null,
    elapsedMs: accepted ? accepted.at - row.created : null,
  };
}
