import {
  codexObservationView,
  continuesCodexPage,
  parseCodexPage,
  type CodexChange,
  type CodexObservation,
  type CodexObservations,
  type CodexPage,
} from "./codex-observation";
import { SAME_RENEWAL_MS } from "./reset-use";

/** Stored privately alongside the account binding. The offset counts consumed records. */
export interface CodexNoticePosition {
  page: number;
  offset: number;
  observedAt: number;
}

interface Inputs {
  owner(): Promise<string | null>;
  read: CodexObservations["read"];
  now(): number;
  after: CodexNoticePosition | null;
  maxPages: number;
}

type Timing = "before-end" | "at-or-after-end" | "correction";

function periodEvidence(
  { durationMinutes, previousResetAt, resetAt }: CodexChange["periods"][number],
  to: number
) {
  // The client can round the same renewal differently on consecutive reads.
  if (Math.abs(resetAt - previousResetAt) <= SAME_RENEWAL_MS) return null;
  const timing: Timing =
    resetAt < previousResetAt
      ? "correction"
      : to < previousResetAt
        ? "before-end"
        : "at-or-after-end";
  return { durationMinutes, previousResetAt, resetAt, timing };
}

function event({ from, to, planChanged, resetCountChanged, periods }: CodexChange) {
  const windows = periods.map((p) => periodEvidence(p, to)).filter((p) => p !== null);
  if (!planChanged && !resetCountChanged && !windows.length) return null;
  // The writer groups facts by both endpoints. Page numbers can change when a page seals.
  return { key: `codex:${from}:${to}`, from, to, planChanged, resetCountChanged, periods: windows };
}

type Reason =
  | "account"
  | "changed"
  | "client"
  | "invalid"
  | "conflict"
  | "stale"
  | "clock"
  | "missing"
  | "gap"
  | "budget"
  | "unreadable";

type Evidence =
  | { state: "unavailable"; reason: Reason; changes: [] }
  | {
      state: "baseline" | "current";
      position: CodexNoticePosition;
      changes: NonNullable<ReturnType<typeof event>>[];
    };

function unavailable(reason: Reason): Evidence {
  return { state: "unavailable", reason, changes: [] };
}

function observationIssue(row: CodexObservation, owner: string): Reason | null {
  // Both a loss and a verified change have no binding. Preserve the distinction after recovery.
  if (row.kind === "unavailable" && row.binding === null && row.reason === "account")
    return "account";
  if (row.binding !== owner) return "changed";
  return row.kind === "unavailable" ? row.reason : null;
}

async function readPage(read: Inputs["read"], index?: number) {
  const value = await read(index);
  return value === null ? null : parseCodexPage(value);
}

async function range(input: Inputs, head: CodexPage, after: CodexNoticePosition) {
  if (
    !Number.isSafeInteger(after.page) ||
    after.page < 0 ||
    after.page > head.index ||
    !Number.isSafeInteger(after.offset) ||
    after.offset < 1
  )
    return "gap";
  if (head.index - after.page >= input.maxPages) return "budget";
  const pages = [head];
  let next = head;
  for (let i = head.index - 1; i >= after.page; i--) {
    const page = await readPage(input.read, i);
    if (!page || page.index !== i || !continuesCodexPage(page, next)) return "gap";
    pages.push(page);
    next = page;
  }
  const anchor = next.records[after.offset - 1];
  if (anchor?.kind !== "observed" || anchor.observedAt !== after.observedAt) return "gap";
  // Reconstruct one verified range. This keeps sparse fields whose last value preceded the cursor.
  return parseCodexPage({ ...next, records: pages.reverse().flatMap((p) => p.records) });
}

/** Only the active account can resume. A missing position establishes a quiet baseline.
 * A gap returns no position. The caller must not acknowledge unseen evidence. */
export async function readCodexNoticeEvidence(input: Inputs): Promise<Evidence> {
  try {
    const { after, maxPages } = input;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1) return unavailable("budget");
    const owner = await input.owner();
    if (!owner) return unavailable("account");
    const head = await readPage(input.read);
    if (!head) return unavailable("missing");
    const history = after ? await range(input, head, after) : head;
    if (typeof history === "string") return unavailable(history);
    if (history.index === 0 && history.prior !== null) return unavailable("gap");
    if ((await input.owner()) !== owner) return unavailable("changed");
    const last = head.records.at(-1);
    if (!last) return unavailable("missing");
    const reason = observationIssue(last, owner);
    if (reason) return unavailable(reason);
    const now = input.now();
    if (!Number.isSafeInteger(now) || now < last.checkedAt) return unavailable("clock");
    if (after) {
      for (const row of history.records.slice(after.offset - 1)) {
        const issue = observationIssue(row, owner);
        if (issue && issue !== "client") return unavailable(issue);
      }
    }
    const view = codexObservationView(history, owner, now);
    if (!view.current) return unavailable("stale");
    const position = {
      page: head.index,
      offset: head.records.length,
      observedAt: view.current.observedAt,
    };
    if (!after) return { state: "baseline", position, changes: [] };
    const changes = view.changes
      .filter((change) => change.to > after.observedAt)
      .map(event)
      .filter((change) => change !== null);
    return { state: "current", position, changes };
  } catch {
    // intentional-swallow: a reader or validation error can contain private account details.
    return unavailable("unreadable");
  }
}
