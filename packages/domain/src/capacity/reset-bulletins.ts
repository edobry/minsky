/** One author's public updates. A repeated copy can date a hint, never confirm a refill. */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  RESET_NEWS_LIMIT,
  RESET_NOTICE_FRESH_MS,
  retryResetRead,
  readDeadline,
  supersedeReset,
  revisedReset,
  type ResetNoticeState,
  type ResetNews,
  type ResetBulletin,
  type updateResetNotice,
} from "./codex-reset-notice";

type Report = Parameters<typeof updateResetNotice>[1];
type Notice = NonNullable<ResetNoticeState["notice"]>;
type Entry = Omit<ResetNews, "seq">;
const MINUTE = 60_000;
const AUTHOR = "thsottiaux";
const ROOT = "https://x.com/thsottiaux/status/";
const date = z.iso.datetime({ offset: true }).transform(Date.parse).pipe(z.int().nonnegative());
const postId = z.string().regex(/^[1-9]\d{0,19}$/);
const page = z.object({ items: z.array(z.unknown()).max(20) });
const normalized = (text: string) => text.trim().replace(/\s+/g, " ");
const capture = z
  .object({
    id: z.uuid(),
    authorHandle: z.literal(AUTHOR),
    sourceKind: z.literal("x_post"),
    sourceId: postId,
    sourceUrl: z.string(),
    textFull: z.string().trim().min(1).max(4096).transform(normalized),
    sourceTimestamp: date,
    capturedAt: date,
    version: z.int().positive(),
    changed: z.boolean(),
    previousVersionId: z.uuid().nullable(),
    lastRecheckAt: date.nullable(),
    recheckResult: z.enum(["changed", "unchanged"]).nullable(),
    unreachableAt: date.nullable(),
  })
  .refine(
    (x) =>
      x.sourceUrl === ROOT + x.sourceId &&
      x.sourceTimestamp <= x.capturedAt &&
      ((x.version === 1 && !x.changed && !x.previousVersionId) ||
        (x.version > 1 && x.changed && !!x.previousVersionId && x.previousVersionId !== x.id)) &&
      (x.lastRecheckAt === null
        ? x.recheckResult === null
        : x.lastRecheckAt >= x.capturedAt && x.recheckResult !== null) &&
      (x.unreachableAt === null || x.unreachableAt >= x.capturedAt)
  );
type Capture = z.infer<typeof capture>;

function time(row: Capture) {
  // A removal can be newer than both the capture and its last recheck.
  return Math.max(row.lastRecheckAt ?? row.capturedAt, row.unreachableAt ?? 0);
}

function currentBody(row: Capture) {
  return row.unreachableAt === null && row.recheckResult !== "changed";
}

function sameCapture(a: Capture, b: Capture) {
  return (
    a.version === b.version &&
    a.id === b.id &&
    a.sourceTimestamp === b.sourceTimestamp &&
    a.textFull === b.textFull &&
    a.capturedAt === b.capturedAt &&
    a.previousVersionId === b.previousVersionId
  );
}

function incompatible(a: Capture, b: Capture) {
  if (a.sourceTimestamp !== b.sourceTimestamp) return true;
  if (a.version === b.version) return !sameCapture(a, b) || a.unreachableAt !== b.unreachableAt;
  const [early, late] = a.version < b.version ? [a, b] : [b, a];
  return (
    early.id === late.id ||
    early.capturedAt >= late.capturedAt ||
    (late.version === early.version + 1 && late.previousVersionId !== early.id)
  );
}

function latestCapture(a: Capture, b: Capture) {
  if (a.version !== b.version) return a.version > b.version ? a : b;
  if (time(a) !== time(b)) return time(a) > time(b) ? a : b;
  return a.recheckResult === "changed" || b.lastRecheckAt === null ? a : b;
}

function savedCapture(book: ResetBulletin, row: Capture) {
  const saved = book.versions?.find((v) => v.post === row.sourceId);
  if (
    saved?.version === row.version &&
    saved.captureId === row.id &&
    saved.capturedAt === row.capturedAt &&
    saved.publishedAt === row.sourceTimestamp &&
    saved.bodyHash === createHash("sha256").update(row.textFull).digest("hex")
  )
    return saved;
  return undefined;
}

function recent(input: Report, now: number, book: ResetBulletin, activePost?: string) {
  const parsed = page.safeParse(input.kind === "ok" ? input.payload : null);
  if (!parsed.success) return null;
  const groups = new Map<string, Capture[]>();
  let invalid = false;
  for (const item of parsed.data.items) {
    const author = z.object({ authorHandle: z.string().min(1) }).safeParse(item);
    if (author.success && author.data.authorHandle !== AUTHOR) continue;
    const r = capture.safeParse(item);
    if (!r.success || time(r.data) > now) {
      invalid = true;
      continue;
    }
    const row = r.data;
    // A resolved observation cannot discredit a newer verification beside it.
    // Exclude it before comparing copies or selecting the most recent one.
    if (resolved(book, row.sourceId, copyFingerprint(row))) continue;
    // A cached removal can travel beside the proof that superseded it.
    // Filter it before comparing the page, using only the same saved capture.
    if (row.unreachableAt !== null) {
      const check = savedCapture(book, row)?.recheck;
      if (check && time(row) < check.at) continue;
    }
    groups.set(row.sourceId, [...(groups.get(row.sourceId) ?? []), row]);
  }
  const rows: Capture[] = [];
  const rejected = new Map<string, Capture[]>();
  // Compare all copies before selecting one. A newer version in the middle of
  // this bounded page must not conceal two incompatible versions of the same post.
  for (const [post, copies] of groups) {
    // The first recheck after a restart can arrive on the same page as the
    // removal. A tie, another body or a different capture proves nothing.
    const group = copies.filter(
      (row) =>
        row.unreachableAt === null ||
        !copies.some(
          (proof) =>
            proof.unreachableAt === null &&
            proof.recheckResult === "unchanged" &&
            time(proof) > time(row) &&
            sameCapture(row, proof)
        )
    );
    if (group.some((a, index) => group.some((b, j) => j < index && incompatible(a, b)))) {
      rejected.set(post, group);
      invalid = true;
      continue;
    }
    // Pick the latest version first. An earlier version can then report a
    // removal that postdates that version's proof. Compare the whole group
    // so an intervening revision cannot make the result depend on page order.
    const latest = group.reduce(latestCapture);
    // A matching recheck reconciles copies of that one version. A removal
    // still dates the whole post. Compare it against the selected version.
    const selected = copies.reduce((best, row) => {
      if (row.unreachableAt === null || time(row) < time(best)) return best;
      if (best.unreachableAt === null || time(row) > time(best)) return row;
      return latestCapture(best, row);
    }, latest);
    // A later unchanged check of the predecessor cannot verify an edit.
    // Report the contradictory evidence without applying either version.
    // On restart the same capture may have been rechecked after this entire
    // page. Only that exact, still valid proof can supersede a predecessor.
    const saved = savedCapture(book, selected);
    const checkedAt =
      saved?.recheck && !saved.recheck.changed && !saved.removed
        ? Math.max(time(selected), saved.recheck.at)
        : time(selected);
    const contraryChecks = group.filter(
      (copy) =>
        copy.version < selected.version &&
        copy.recheckResult === "unchanged" &&
        copy.unreachableAt === null &&
        time(copy) >= checkedAt
    );
    if (currentBody(selected) && contraryChecks.length) {
      // Keep the live offer on hold from discovery. For a linked reply,
      // only the dated checks constrain a subsequent verified correction.
      rejected.set(post, post === activePost ? group : contraryChecks);
      invalid = true;
      continue;
    }
    rows.push(selected);
  }
  rows.sort(
    (a, b) => a.sourceTimestamp - b.sourceTimestamp || a.sourceId.localeCompare(b.sourceId)
  );
  return { invalid, rows, rejected };
}

export function activeAnnouncement(state: ResetNoticeState | null, now: number) {
  const post = state?.notice;
  return (
    !!post &&
    post.announcedAt <= now &&
    post.deadline > now &&
    post.status !== "cancelled" &&
    post.status !== "confirmed" &&
    post.suspendedFor !== "withdrawn"
  );
}

const reply = /^@[\w]{1,15}\s+/;
const relative =
  /^(?:give it ([1-9]\d?) mins?(?:, should be all set)?|you have ([1-9]\d?) mins?)[.!]?$/i;
const imminent = /^it is time[.!]?$/i;

function describe(row: Capture, post: Notice, now: number, referenceUrl: string): Entry | null {
  const { sourceTimestamp: publishedAt, sourceId: id } = row;
  const body = row.textFull;
  const text = body.replace(reply, "");
  const reference = ` ${referenceUrl}`;
  const linked = body.endsWith(reference) && !reply.test(body);
  const phrase = linked ? body.split(" ").slice(0, -1).join(" ") : text;
  const base = {
    post: id,
    target: post.id,
    publishedAt,
    capturedAt: row.capturedAt,
    detectedAt: now,
    version: row.version,
    association: linked
      ? ("same" as const)
      : reply.test(body)
        ? ("other-reply" as const)
        : ("unknown" as const),
  };
  if (linked && /^codex reset (?:is )?cancell?ed[.!]?$/i.test(phrase))
    return { ...base, kind: "cancelled" };
  if (linked && /^correction: codex reset\b/i.test(phrase)) {
    const change = readDeadline({
      text: phrase.replace(/^correction: /i, ""),
      announced_at: publishedAt,
    });
    if (change && change.deadline > now)
      return { ...base, kind: "corrected", deadline: change.deadline, bound: change.bound };
    return { ...base, kind: "revision" };
  }
  if (imminent.test(phrase)) return { ...base, kind: "imminent" };
  const minutes = relative.exec(phrase);
  const value = Number(minutes?.[1] ?? minutes?.[2]);
  if (value > 0 && value <= 60) return { ...base, kind: "estimate", minutes: value };
  return null;
}

const recentFailure = (last: ResetBulletin | undefined, now: number, retryAt?: number) => {
  const failures = last?.retry?.failures ?? 0;
  return { until: retryResetRead(now, failures, retryAt), failures: failures + 1 };
};
function record(book: ResetBulletin, input: Entry) {
  const last = book.events.findLast((x) => x.post === input.post && x.target === input.target);
  if (
    last &&
    (last.publishedAt !== input.publishedAt ||
      (input.version !== undefined && last.version !== undefined && input.version < last.version) ||
      (last.kind === input.kind &&
        last.withheld === input.withheld &&
        last.minutes === input.minutes &&
        last.deadline === input.deadline &&
        last.bound === input.bound &&
        last.otherDeadline === input.otherDeadline))
  )
    return;
  const seq = (book.events.at(-1)?.seq ?? 0) + 1;
  book.events = [...book.events, { ...input, seq }].slice(-RESET_NEWS_LIMIT);
}

// Keep the live announcement in a reserved slot even when it leaves the recent page.
// Ordinary follow-ups rotate before unresolved conflicts. Keep the serialized bound.
function retainEvidence<T extends { post: string; recheck?: { changed: boolean } }>(
  entries: T[],
  activePost: string
): T[] {
  if (entries.length <= RESET_NEWS_LIMIT) return entries;
  // Preserve the incoming entry in both lists. A correction can become active
  // immediately, and a new fingerprint dates every replay of that conflict.
  const older = entries.slice(0, -1);
  const latest = new Map(entries.map((entry, i) => [entry.post, i] as const));
  // One post can have several fingerprints. Retire its older copies before
  // losing the only evidence for a different post.
  const duplicate = older.findIndex((entry, i) => latest.get(entry.post) !== i);
  const ordinary = older.findIndex((entry) => entry.post !== activePost && !entry.recheck?.changed);
  const other = older.findIndex((entry) => entry.post !== activePost);
  const evict = [duplicate, ordinary, other].find((i) => i >= 0) ?? 0;
  return entries.filter((_, i) => i !== evict);
}

// Parsing fixes the field order and normalizes whitespace. Bind the whole observation,
// including any check or removal time. A different page layout changes no identity.
function copyFingerprint(row: Capture) {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

function resolved(book: ResetBulletin, post: string, fingerprint: string) {
  return book.resolvedConflicts?.some(
    (entry) => entry.post === post && entry.fingerprint === fingerprint
  );
}

function rememberResolution(book: ResetBulletin, checked: Capture, activePost: string) {
  const post = checked.sourceId;
  const pending = [...(book.undatedConflicts ?? []), ...(book.pageConflicts ?? [])];
  function remember(fingerprint: string) {
    if (resolved(book, post, fingerprint)) return;
    book.resolvedConflicts = retainEvidence(
      [...(book.resolvedConflicts ?? []), { post, fingerprint }],
      activePost
    );
  }
  // A lone conflicting copy may later return beside the original undated
  // capture. Only record that original if this very capture was verified.
  if (book.undatedConflicts?.some((x) => x.post === post && x.captureId === checked.id)) {
    remember(copyFingerprint({ ...checked, lastRecheckAt: null, recheckResult: null }));
  }
  for (const entry of pending) {
    if (entry.post === post) remember(entry.fingerprint);
  }
}

// A page can contradict itself before the first saved version. Keep each
// observation independently so a cached subset retains the same cutoff.
function notePageConflict(
  book: ResetBulletin,
  post: string,
  group: Capture[],
  activePost: string,
  now: number
) {
  const pending = new Map(group.map((row) => [copyFingerprint(row), row]));
  for (const [fingerprint, row] of pending) {
    if (resolved(book, post, fingerprint)) continue;
    const history = book.pageConflicts ?? [];
    if (history.some((x) => x.post === post && x.fingerprint === fingerprint)) continue;
    const prior = book.undatedConflicts?.find(
      (x) => x.post === post && x.fingerprint === fingerprint
    );
    // Carry the highest cutoff forward even if another post crowds out an older entry.
    const at = Math.max(
      row.lastRecheckAt === null && row.unreachableAt === null ? (prior?.at ?? now) : time(row),
      ...history.filter((x) => x.post === post).map((x) => x.at)
    );
    book.pageConflicts = retainEvidence([...history, { post, fingerprint, at }], activePost);
  }
  if (post === activePost && book.pageConflicts?.some((x) => x.post === post)) {
    book.withheld = activePost;
    book.archive = "inconsistent";
  }
}

function trackVersion(book: ResetBulletin, row: Capture, now: number, activePost: string) {
  const disputes = book.pageConflicts;
  const versions = book.versions ?? [];
  const last = versions.find((x) => x.post === row.sourceId);
  const removed = row.unreachableAt !== null;
  if (last && row.sourceTimestamp !== last.publishedAt) return false;
  if (last && row.version < last.version) {
    // A removal or a check asserting that the predecessor still stands
    // dates the post, even if it arrives alone after a restart.
    const contradicted = removed || row.recheckResult === "unchanged";
    if (contradicted && time(row) >= (last.recheck?.at ?? last.capturedAt))
      notePageConflict(book, row.sourceId, [row], activePost, now);
    return false;
  }
  const sameVersion = last?.version === row.version;
  if (
    sameVersion &&
    (row.id !== last.captureId ||
      row.capturedAt !== last.capturedAt ||
      // Older records may lack the removal cutoff. Require a dated recheck
      // beyond a saved cutoff. A changed result can only keep the hold.
      (last.removed &&
        !removed &&
        (row.lastRecheckAt === null || !disputes?.some((entry) => entry.post === row.sourceId))))
  )
    return false;

  const bodyHash = createHash("sha256").update(row.textFull).digest("hex");
  const conflict = sameVersion && last.bodyHash !== bodyHash;
  if (disputes?.some((entry) => entry.post === row.sourceId && time(row) <= entry.at)) {
    // A stale capture cannot verify the post, but a different body may be new.
    // If the first page was disputed, there may be no trusted body to compare.
    // Keep the first sighting of each undated copy across repeats and restarts.
    if (conflict || (!last && row.lastRecheckAt === null))
      notePageConflict(book, row.sourceId, [row], activePost, now);
    return false;
  }
  if (last) {
    if (sameVersion) {
      const undated = conflict && !removed && row.lastRecheckAt === null;
      const fingerprint = copyFingerprint(row);
      if (conflict && resolved(book, row.sourceId, fingerprint)) return false;
      // A cached copy is evidence of the same conflict. Only its first discovery
      // or a new observation can advance the cutoff for verifying the saved body.
      const prior =
        undated && last.recheck?.changed
          ? book.undatedConflicts?.find(
              (x) => x.post === row.sourceId && x.fingerprint === fingerprint
            )
          : undefined;
      const observedAt = undated ? (prior?.at ?? now) : time(row);
      if (
        !prior &&
        last.recheck &&
        (observedAt < last.recheck.at ||
          (observedAt === last.recheck.at && last.recheck.changed && !conflict && currentBody(row)))
      )
        return false;
      // A recheck dates the saved text only. Never rebind the same capture to a different body.
      if (conflict) {
        // Keep the saved body and its evaluation status. A restart must not let a cached
        // verification at or before this conflict restore confidence in the saved text.
        if (!undated) {
          // A dated contradiction can return beside a later match. Remember the
          // exact observation so resolving it also survives a change of page.
          notePageConflict(book, row.sourceId, [row], activePost, now);
        } else if (!prior) {
          book.undatedConflicts = retainEvidence(
            [
              ...(book.undatedConflicts ?? []),
              {
                post: row.sourceId,
                captureId: row.id,
                fingerprint,
                at: observedAt,
              },
            ],
            activePost
          );
        }
        const at = Math.max(observedAt, row.unreachableAt ?? 0, last.recheck?.at ?? 0);
        book.versions = versions.map((item) =>
          item === last ? { ...item, recheck: { at, changed: true } } : item
        );
        book.feed = "invalid";
        return "body-conflict" as const;
      }
    } else if (
      row.id === last.captureId ||
      row.capturedAt <= last.capturedAt ||
      (row.version === last.version + 1 && row.previousVersionId !== last.captureId)
    )
      return false;
    else if (last.recheck && !last.recheck.changed && time(row) <= last.recheck.at) {
      // Treat a saved check like a check on this page. A stale linked
      // reply cannot act, and a conflicting edit suspends the active offer.
      if (row.sourceId === activePost) notePageConflict(book, row.sourceId, [row], activePost, now);
      return false;
    }
  }
  // An old capture establishes ordering. Only a fresh observation can act on it.
  const tracked = {
    post: row.sourceId,
    publishedAt: row.sourceTimestamp,
    capturedAt: row.capturedAt,
    version: row.version,
    captureId: row.id,
    bodyHash,
    removed,
    ...(row.lastRecheckAt === null
      ? {}
      : {
          recheck: { at: row.lastRecheckAt, changed: row.recheckResult === "changed" },
        }),
    evaluated: last?.version === row.version && last.evaluated === true,
  };
  book.versions = retainEvidence(
    [...versions.filter((r) => r.post !== row.sourceId), tracked],
    activePost
  );
  // The version flag rejects a cached copy. Keep the removal time as well so
  // a different version checked before the removal cannot clear the dispute.
  if (removed) notePageConflict(book, row.sourceId, [row], activePost, now);
  else if (currentBody(row)) rememberResolution(book, row, activePost);
  if (book.undatedConflicts) {
    // Retire the pending fingerprints on a verified match, replacement or eviction.
    book.undatedConflicts = book.undatedConflicts.filter((x) =>
      book.versions?.some(
        (v) => v.post === x.post && v.captureId === x.captureId && v.recheck?.changed
      )
    );
    if (!book.undatedConflicts.length) delete book.undatedConflicts;
  }
  if (disputes && currentBody(row)) {
    book.pageConflicts = disputes.filter((entry) => entry.post !== row.sourceId);
    if (!book.pageConflicts.length) delete book.pageConflicts;
  }
  return tracked;
}

function takeFollowUp(
  state: ResetNoticeState,
  book: ResetBulletin,
  row: Capture,
  post: Notice,
  now: number
) {
  if (row.sourceTimestamp <= post.announcedAt || row.sourceId === post.id) return;
  const last = book.events.findLast((e) => e.post === row.sourceId && e.target === post.id);
  if (last && (row.version < (last.version ?? 1) || row.capturedAt < (last.capturedAt ?? 0)))
    return;
  // An upstream recheck is not a new warning. In particular, a mention can vanish during recapture.
  if (row.unreachableAt !== null) {
    if (last)
      record(book, {
        post: last.post,
        target: last.target,
        publishedAt: last.publishedAt,
        detectedAt: now,
        capturedAt: row.capturedAt,
        kind: "retracted",
        version: row.version,
        association: last.association,
      });
    return;
  }
  if (!currentBody(row)) return;
  // A previously visible version can still be served by a lagging cache after deletion.
  if (last && row.version <= (last.version ?? 1)) return;
  // A reply may refer to the preceding post even after a correction took its place.
  const parent = state.archive.findLast(
    (x) =>
      x.kind === "promise" && x.supersededBy === post.id && row.textFull.endsWith(` ${x.sourceUrl}`)
  );
  const ref = parent?.sourceUrl ?? post.sourceUrl;
  const next = describe(row, post, now, ref);
  if (!next) {
    if (last && row.version > (last.version ?? 0))
      record(book, {
        post: last.post,
        target: last.target,
        publishedAt: last.publishedAt,
        detectedAt: now,
        capturedAt: row.capturedAt,
        version: row.version,
        kind: "revision",
        association: "unknown",
      });
    return;
  }
  if (time(row) < now - RESET_NOTICE_FRESH_MS) return;
  if (next.kind === "imminent" || next.kind === "estimate") {
    const until = next.minutes
      ? row.sourceTimestamp + next.minutes * MINUTE
      : row.sourceTimestamp + RESET_NOTICE_FRESH_MS;
    if (now >= until) return;
  }
  record(book, next);
  if (next.association === "same") {
    const timing =
      next.kind === "corrected"
        ? readDeadline({
            text: row.textFull
              .slice(0, -ref.length)
              .trim()
              .replace(/^correction: /i, ""),
            announced_at: next.publishedAt,
          })
        : null;
    supersedeReset(state, next, timing?.zone);
  }
}

function assessArchive(
  book: ResetBulletin,
  row: Capture,
  post: Notice,
  primary: Report | null,
  now: number
) {
  if (row.sourceTimestamp !== post.announcedAt || !currentBody(row)) {
    book.archive = "inconsistent";
    return;
  }
  const schedule = z
    .object({
      data: z.object({ scheduled_reset: z.object({ id: postId, text: z.string().max(4096) }) }),
    })
    .safeParse(primary?.kind === "ok" ? primary.payload : null);
  if (time(row) < now - RESET_NOTICE_FRESH_MS) {
    book.archive = "historical";
    return;
  }
  const when = readDeadline({ text: row.textFull, announced_at: row.sourceTimestamp });
  if (!when || when.deadline !== post.deadline || when.bound !== post.bound) {
    book.archive = "inconsistent";
    return;
  }
  if (schedule.success && schedule.data.data.scheduled_reset.id === post.id) {
    book.archive =
      normalized(schedule.data.data.scheduled_reset.text) === row.textFull
        ? "matched"
        : "inconsistent";
  }
}

type Observation = Pick<ResetBulletin, "comparison" | "otherDeadline">;

function scheduleState(post: Notice, book?: ResetBulletin) {
  if (post.status === "cancelled" || post.status === "confirmed") return post.status;
  if (post.suspendedFor === "withdrawn" || post.suspendedFor === "tracker-dispute")
    return post.suspendedFor;
  if (book?.withheld === post.id) return "withheld";
  return post.suspendedFor ?? post.status;
}

function scheduleEvent(
  state: ResetNoticeState,
  previous: ResetNoticeState | null,
  book: ResetBulletin,
  rows: Capture[],
  revision: Entry | null,
  detectedAt: number
) {
  const post = state.notice;
  if (revision) record(book, revision);
  else if (post && post.deadline > detectedAt) {
    const old = previous?.notice;
    const changed =
      old?.id !== post.id || old.deadline !== post.deadline || old.bound !== post.bound;
    const disagreement = book.comparison === "conflict";
    const unresolved = post.suspendedFor === "tracker-dispute" && !disagreement;
    const moved = old?.id === post.id && old.deadline !== post.deadline;
    const before = old && scheduleState(old, previous?.bulletin);
    const after = scheduleState(post, book);
    const statusChanged = before !== after;
    // The source can disappear while the two clocks continue to disagree.
    const held = book.withheld === post.id;
    const newHold = held && previous?.bulletin?.withheld !== post.id;
    if (
      newHold ||
      ((!unresolved || moved) &&
        (changed ||
          statusChanged ||
          (disagreement && book.otherDeadline !== previous?.bulletin?.otherDeadline) ||
          !previous?.bulletin))
    ) {
      const copy = rows.find(
        (r) => r.sourceId === post.id && r.sourceTimestamp === post.announcedAt
      );
      const kind =
        post.status === "cancelled"
          ? "cancelled"
          : post.status === "confirmed"
            ? "confirmed"
            : post.suspendedFor === "withdrawn"
              ? "withdrawn"
              : newHold && old?.id === post.id
                ? "revision"
                : disagreement
                  ? "conflict"
                  : changed && old?.id === post.id
                    ? "corrected"
                    : after !== "scheduled"
                      ? "revision"
                      : old?.id === post.id && before !== "scheduled"
                        ? "restored"
                        : "announced";
      record(book, {
        post: post.id,
        target: post.id,
        publishedAt: post.announcedAt,
        detectedAt,
        capturedAt: copy?.capturedAt ?? null,
        kind,
        association: "same",
        deadline: post.deadline,
        ...(held ? { withheld: true as const } : {}),
        ...(post.bound ? { bound: post.bound } : {}),
        ...(book.otherDeadline !== undefined ? { otherDeadline: book.otherDeadline } : {}),
      });
    }
  }
  for (const item of state.archive) {
    if (
      item.kind !== "hint" ||
      item.id === post?.id ||
      item.updatedAt !== detectedAt ||
      item.announcedAt < detectedAt - RESET_NOTICE_FRESH_MS
    )
      continue;
    record(book, {
      post: item.id,
      target: null,
      kind: "hint",
      association: "unknown",
      publishedAt: item.announcedAt,
      detectedAt,
      capturedAt:
        rows.find((r) => r.sourceId === item.id && r.sourceTimestamp === item.announcedAt)
          ?.capturedAt ?? null,
    });
  }
}

/** A recent page can withhold confidence or warn the supervisor. Never restore a withdrawn
 * schedule or set verifiedUntil here. Only the two fresh schedules can agree on a deadline. */
export function readBulletin(
  state: ResetNoticeState,
  previous: ResetNoticeState | null,
  primary: Report | null,
  input: Report | null,
  observation: Observation | null,
  now: number,
  started: number
): ResetBulletin {
  const prior = previous?.bulletin;
  const active = activeAnnouncement(state, now);
  const same = state.notice?.id === previous?.notice?.id;
  const saved = same ? prior : undefined;
  const book: ResetBulletin = {
    versions: prior?.versions ?? [],
    ...(prior?.undatedConflicts ? { undatedConflicts: prior.undatedConflicts } : {}),
    ...(prior?.pageConflicts ? { pageConflicts: prior.pageConflicts } : {}),
    ...(prior?.resolvedConflicts ? { resolvedConflicts: prior.resolvedConflicts } : {}),
    ...(observation ?? {
      comparison: saved?.comparison ?? "unknown",
      ...(saved?.otherDeadline === undefined ? {} : { otherDeadline: saved.otherDeadline }),
    }),
    // The poll interval separates starts. A slow transfer must not cost an extra Ops tick.
    nextAt: input ? started + MINUTE : (prior?.nextAt ?? started),
    events: prior?.events ?? [],
    archive: "unknown",
    feed: active ? (prior?.feed ?? "unavailable") : "inactive",
  };
  if (
    state.notice?.suspendedFor === "tracker-dispute" &&
    saved?.otherDeadline !== undefined &&
    book.comparison !== "conflict"
  )
    book.otherDeadline = saved.otherDeadline;
  const parsed = input?.kind === "ok" ? recent(input, now, book, state.notice?.id) : null;
  if (input) {
    book.feed =
      input.kind === "error" ? "unavailable" : !parsed || parsed.invalid ? "invalid" : "ok";
    if (!parsed || (parsed.invalid && !parsed.rows.length))
      book.retry = recentFailure(prior, now, input.kind === "error" ? input.retryAt : undefined);
  } else if (prior?.retry) book.retry = prior.retry;
  if (book.retry) book.nextAt = book.retry.until;
  const rows = parsed?.rows ?? [];
  const post = state.notice;
  if (prior?.withheld && prior.withheld === post?.id) book.withheld = prior.withheld;
  if (active && post && parsed) {
    for (const [id, group] of parsed.rejected) notePageConflict(book, id, group, post.id, now);
  }
  // Resolve the original capture first. A cached primary agreement is not a
  // restoration while that capture is withheld, even on a page retry tick.
  const source = active && post ? rows.find((row) => row.sourceId === post.id) : undefined;
  let revision: Entry | null = null;
  if (post && source && source.sourceTimestamp === post.announcedAt) {
    const accepted = trackVersion(book, source, now, post.id);
    if (accepted === "body-conflict") {
      book.withheld = post.id;
      book.archive = "inconsistent";
    } else if (accepted) {
      assessArchive(book, source, post, primary, now);
      const evaluate =
        !accepted.evaluated && currentBody(source) && time(source) >= now - RESET_NOTICE_FRESH_MS;
      if (evaluate) accepted.evaluated = true;
      if (book.archive === "inconsistent") {
        book.withheld = post.id;
        if (evaluate) {
          revision = revisedReset(state, source, now);
          if (revision) {
            book.comparison = "unknown";
            delete book.otherDeadline;
          }
        }
      } else if (
        book.archive === "matched" &&
        state.corroboration === "agreed" &&
        state.cursor !== previous?.cursor &&
        state.cursor !== null &&
        state.cursor >= source.capturedAt &&
        state.beaconCursor !== undefined &&
        state.beaconCursor >= source.capturedAt
      )
        delete book.withheld;
    }
  }
  // The page can withdraw confidence between primary polls. Date the event at
  // discovery without moving the primary check, cursor or verification window.
  if (primary || revision || book.withheld !== prior?.withheld)
    scheduleEvent(state, previous, book, rows, revision, now);
  if (!active || !post) return book;
  for (const row of rows) {
    const current = state.notice;
    if (!current || !activeAnnouncement(state, now)) break;
    if (row.sourceId === post.id || row.sourceTimestamp < current.announcedAt) continue;
    const accepted = trackVersion(book, row, now, current.id);
    if (!accepted || accepted === "body-conflict") continue;
    takeFollowUp(state, book, row, current, now);
  }
  if (state.notice?.id !== post.id) {
    delete book.withheld;
    delete book.otherDeadline;
    book.comparison = "unknown";
    book.archive = "unknown";
  }
  return book;
}
