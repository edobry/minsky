/** Sending plan notices (mt#6091). The channel is always a fake; nothing here reaches a network. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { createIsolatedServices } from "../../utils/test-utils/isolated-services";
import {
  MAX_MESSAGES_PER_DAY,
  noticeOutbox,
  NOTICES_INCOMPLETE_EXIT,
} from "../../../packages/domain/src/capacity/notice-outbox";
import type { PlanNotice } from "../../../packages/domain/src/capacity/plan-notices";
import {
  clearPrincipalChannelCache,
  type PrincipalChannelDeps,
} from "../../../packages/domain/src/notify/principal-channel";
import {
  parseCodexPage,
  type CodexObservation,
} from "../../../packages/domain/src/capacity/codex-observation";
import { WEEK_MINUTES } from "../../../packages/domain/src/capacity/reset-use";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { OPS_LOCAL_DAEMON_PORT } from "./local-daemon";
import { conductorLoops, createNoticesTick } from "./conductor";
import { createNoticeSender, sendNotices } from "./conductor-notices";

const NOW = Date.parse("2026-12-25T12:00:00-05:00");
const MINUTE = 60_000;

beforeEach(() => clearPrincipalChannelCache());

const notice = (key: string, ring: boolean): PlanNotice => ({
  key,
  kind: "renewed",
  text: `text of ${key}`,
  ring,
  triggeredAt: NOW,
  covers: null,
  trueUntil: null,
});

/** An outbox with these notices waiting. */
function waiting(...notices: PlanNotice[]) {
  const outbox = noticeOutbox(new Database(":memory:"));
  outbox.record({ notices: [], judged: ["renewed"], incomplete: false }, NOW - MINUTE);
  outbox.record({ notices, judged: ["renewed"], incomplete: false }, NOW);
  const states = () => outbox.since(0).map((n) => n.outcome);
  return { outbox, states };
}

const delivered = () => Response.json({ ok: true, result: { message_id: 1 } });

/** A channel whose every request is answered by `reply`, with the requests it got. */
function channel(reply: () => Response, configured = true) {
  const requests: Record<string, unknown>[] = [];
  const deps: PrincipalChannelDeps = {
    readEnv: () => (configured ? "fake" : undefined),
    readPulumiToken: async () => null,
    readPulumiPlain: async () => null,
    now: () => NOW,
    fetchFn: async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      requests.push(JSON.parse(String(init?.body)));
      return reply();
    },
  };
  return { deps, requests };
}
const failing = (code: string) => () => {
  throw Object.assign(new Error("Unable to connect"), { code });
};

test("sends every waiting notice once, and only the urgent one with a sound", async () => {
  const { outbox, states } = waiting(notice("quiet", false), notice("urgent", true));
  const { deps, requests } = channel(delivered);
  await sendNotices(outbox, deps, () => NOW);
  await sendNotices(outbox, deps, () => NOW + 5 * MINUTE);
  expect(requests.map((r) => [r.text, r.disable_notification])).toEqual([
    ["text of urgent", undefined],
    ["text of quiet", true],
  ]);
  expect(states()).toEqual(["sent", "sent"]);
});

test("a channel that is not set up fails the tick and keeps the notice", async () => {
  const { outbox, states } = waiting(notice("a", false));
  const { deps, requests } = channel(delivered, false);
  await expect(sendNotices(outbox, deps, () => NOW)).rejects.toThrow(
    /^Conductor notice retry: not-configured$/
  );
  expect(requests).toEqual([]);
  expect(states()).toEqual([null]);
});

test.each([
  ["no connection", failing("ENOTFOUND")],
  ["a refused message", () => new Response("Too Many Requests", { status: 429 })],
])("%s is tried again on the next tick, and is one delivery in the end", async (_name, reply) => {
  const { outbox, states } = waiting(notice("a", false), notice("b", false));
  const broken = channel(reply);
  await expect(sendNotices(outbox, broken.deps, () => NOW)).rejects.toThrow(
    /^Conductor notice retry: send-failed$/
  );
  // The second notice was not tried on a channel that does not work.
  expect(broken.requests).toHaveLength(1);
  expect(states()).toEqual([null, null]);
  const working = channel(delivered);
  await sendNotices(outbox, working.deps, () => NOW + 5 * MINUTE);
  expect(working.requests.map((r) => r.text)).toEqual(["text of a", "text of b"]);
});

test.each([
  ["a dropped connection", failing("ECONNRESET")],
  ["a server error", () => new Response("Bad Gateway", { status: 502 })],
  ["an answer without a message id", () => Response.json({ ok: true })],
])("after %s it may have arrived, so it is not sent again", async (_name, reply) => {
  const { outbox, states } = waiting(notice("a", false));
  await expect(sendNotices(outbox, channel(reply).deps, () => NOW)).rejects.toThrow(
    /^Conductor notice unconfirmed: send-failed$/
  );
  expect(states()).toEqual(["unconfirmed"]);
  const working = channel(delivered);
  await sendNotices(outbox, working.deps, () => NOW + 5 * MINUTE);
  expect(working.requests).toEqual([]);
});

const owner = "c".repeat(64);
const requestId = "731dc76b-bc60-41c8-b468-000000000001";
const end = NOW + 24 * 60 * MINUTE;
type Observed = Extract<CodexObservation, { kind: "observed" }>;
const sample = (at: number, credits: number): Observed => ({
  kind: "observed",
  source: "codex-app-server",
  binding: owner,
  checkedAt: at,
  observedAt: at,
  plan: "promax",
  availableResetCredits: credits,
  windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 94, resetAt: end }],
});

function privateHistory() {
  const records: CodexObservation[] = [sample(NOW, 2)];
  const now = () => records.at(-1)?.checkedAt ?? NOW;
  const currentPage = () => parseCodexPage({ index: 0, prior: null, references: [], records });
  return {
    records,
    now,
    source: {
      owner: async (): Promise<string | null> => owner,
      personalChatId: "fake",
      allowsPersonal: (binding: string, _now: number) => binding === owner,
      read: async () => currentPage(),
      personalSnapshot: () => ({ owner, head: currentPage() }),
      requestId: () => requestId,
    },
  };
}

const exiting = (code: number) => ({ exited: Promise.resolve(code), kill() {}, send() {} });

test("the scheduled sender records the change and preserves the coordinator request after personal delivery", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const { deps, requests } = channel(delivered);
  const tick = createNoticesTick(
    () => exiting(0),
    () => sendNotices(box, deps, now, source)
  );
  await tick();
  expect(box.since(0)).toEqual([]);
  records.push(sample(NOW + MINUTE, 1));
  await tick();
  await tick();
  expect(box.codex.since(0)).toEqual([
    {
      requestId,
      lookupOnly: false,
      personal: "sent",
      change: {
        key: `codex:${NOW}:${NOW + MINUTE}`,
        from: NOW,
        to: NOW + MINUTE,
        planChanged: false,
        resetCountChanged: true,
        periods: [],
      },
    },
  ]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.text).toContain("available reset count changed");
  // Personal delivery and a current reading cannot reserve coordinator dispatch.
  expect(box.codex.reserve(requestId, now(), now() + MINUTE)).toEqual({ action: "waiting" });
  expect(box.codex.since(0)[0]?.lookupOnly).toBe(false);
  expect(requests[0]?.disable_notification).toBe(true);
});

// Same minute pattern as the reset-cycle fixture. Only the signed history is
// available here. A settled date is not permission to resume or proof of cause.
const start = Date.parse("2026-12-30T01:35:26.980Z");
const oldEnd = Date.parse("2027-01-04T23:33:53Z");
const settledEnd = Date.parse("2027-01-06T01:56:05Z");
function replacement(i: number): Observed {
  const at = start + i * MINUTE;
  const usedPercent = [6, 8, 10, 11].includes(i) || i >= 14 ? 0 : 100;
  const resetAt =
    usedPercent === 100 ? oldEnd : Math.min(settledEnd, at - 21_980 + WEEK_MINUTES * MINUTE);
  return { ...sample(at, 2), windows: [{ durationMinutes: WEEK_MINUTES, usedPercent, resetAt }] };
}

test("a raw scan on a reopened outbox cannot release a scheduled notice", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const { deps, requests } = channel(delivered);
  const ungranted = { ...source, allowsPersonal: () => false };
  await sendNotices(box, deps, now, ungranted);
  records.push(sample(NOW + MINUTE, 1));
  await sendNotices(box, deps, now, ungranted);
  expect(requests).toHaveLength(0);
  using limited = Database.deserialize(db.serialize());
  const capped = noticeOutbox(limited);
  const day = Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => notice(`daily/${i}`, false));
  const judged = { judged: ["renewed" as const], incomplete: false };
  capped.record({ notices: [], ...judged }, NOW);
  capped.record({ notices: day, ...judged }, NOW);
  const separate = channel(delivered);
  await sendNotices(capped, separate.deps, now);
  expect(separate.requests).toHaveLength(MAX_MESSAGES_PER_DAY);
  const key = capped.codex.since(0)[0]?.change.key;
  if (!key) throw new Error("Expected a scheduled request");
  capped.settle(key, "sent");
  expect(capped.codex.since(0)[0]?.personal).toBeNull();
  await capped.codex.record({ ...source, now, maxPages: 3 });
  expect(capped.claim(now())).toBeNull();
  expect(capped.codex.since(0)).toMatchObject([{ requestId, personal: null }]);
  using copy = Database.deserialize(db.serialize());
  const reopened = noticeOutbox(copy);
  expect(await reopened.codex.record({ ...source, now, maxPages: 3 })).toMatchObject({
    state: "current",
    recorded: 0,
  });
  expect(reopened.claim(now())).toBeNull();
  expect(reopened.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  await sendNotices(reopened, deps, now, source);
  expect(requests).toHaveLength(1);
  expect(reopened.codex.since(0)).toMatchObject([{ requestId, personal: "sent" }]);
});

test("a raw reader can claim its own new change after reopening a scheduled checkpoint", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const { deps, requests } = channel(delivered);
  const ungranted = { ...source, allowsPersonal: () => false };
  await sendNotices(box, deps, now, ungranted);
  records.push(sample(NOW + MINUTE, 1));
  await sendNotices(box, deps, now, ungranted);
  const scheduled = box.codex.since(0);
  expect(scheduled).toMatchObject([{ requestId, personal: null }]);

  using copy = Database.deserialize(db.serialize());
  const reopened = noticeOutbox(copy);
  records.push(sample(NOW + 2 * MINUTE, 0));
  const rawId = crypto.randomUUID();
  const raw = { ...source, now, maxPages: 3, requestId: () => rawId };
  expect(await reopened.codex.record(raw)).toMatchObject({ state: "current", recorded: 1 });
  const next = reopened.claim(now());
  expect(next?.key).toBe(`codex:${NOW + MINUTE}:${now()}`);
  if (!next) throw new Error("Expected the new raw change");
  reopened.settle(next.key, "sent");
  expect(await reopened.codex.record(raw)).toMatchObject({ state: "current", recorded: 0 });
  expect(reopened.claim(now())).toBeNull();
  expect(reopened.codex.since(0)).toMatchObject([
    ...scheduled,
    { requestId: rawId, personal: "sent" },
  ]);
  expect(requests).toHaveLength(0);
  await sendNotices(reopened, deps, now, source);
  expect(requests).toHaveLength(1);
  expect(reopened.codex.since(0)).toMatchObject([
    { requestId, personal: "sent" },
    { requestId: rawId, personal: "sent" },
  ]);
});

test("a quiet raw check preserves a pending weekly confirmation", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { source } = privateHistory();
  const rows = [replacement(0)];
  const now = () => rows.at(-1)?.checkedAt ?? start;
  const read = async () => parseCodexPage({ index: 0, prior: null, references: [], records: rows });
  const raw = { ...source, now, read, maxPages: 3 };
  const scheduled = { ...raw, scheduled: {} };
  await box.codex.record(scheduled);
  rows.push(replacement(22));
  expect(await box.codex.record(scheduled)).toMatchObject({ recorded: 0 });
  expect(await box.codex.record(raw)).toMatchObject({ recorded: 0 });
  rows.push(replacement(23));
  expect(await box.codex.record(scheduled)).toMatchObject({ recorded: 1 });
  expect(box.codex.since(0)[0]?.change.periods[0]?.previousResetAt).toBe(oldEnd);
});

test.each(["same", "rounded", "credits", "correction"] as const)(
  "a raw scan cannot consume an unfiled scheduled week (%s)",
  async (mode) => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const { source } = privateHistory();
    const rows = [replacement(0)];
    const now = () => rows.at(-1)?.checkedAt ?? start;
    const read = async () =>
      parseCodexPage({ index: 0, prior: null, references: [], records: rows });
    const raw = { ...source, now, read, maxPages: 3, requestId: () => crypto.randomUUID() };
    const scheduled = { ...raw, scheduled: {} };
    expect(await box.codex.record(scheduled)).toEqual({ state: "baseline", recorded: 0 });
    rows.push(replacement(22));
    expect(await box.codex.record(scheduled)).toEqual({ state: "current", recorded: 0 });

    const resetAt = settledEnd + (mode === "rounded" ? 1000 : 0);
    const reading = (i: number) => ({
      ...replacement(i),
      availableResetCredits: mode === "credits" ? 1 : 2,
      windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 0, resetAt }],
    });
    rows.push(reading(23));
    const credits = mode === "credits" ? 1 : 0;
    expect(await box.codex.record(raw)).toEqual({ state: "current", recorded: credits });
    if (mode === "rounded") {
      // Two fresh readings still have to agree on the exact new end.
      rows.push(reading(24));
      expect(await box.codex.record(raw)).toEqual({ state: "current", recorded: 0 });
    }
    const confirmedAt = now();
    if (mode === "correction") {
      // An unrelated later raw correction should still file exactly once.
      rows.push({
        ...reading(25),
        windows: [
          { durationMinutes: WEEK_MINUTES, usedPercent: 0, resetAt: resetAt - 120 * MINUTE },
        ],
      });
      expect(await box.codex.record(raw)).toEqual({ state: "current", recorded: 1 });
    }
    const rawCount = mode === "correction" ? 1 : credits;
    expect(box.codex.since(0)).toHaveLength(rawCount);
    expect(await box.codex.record(raw)).toEqual({ state: "current", recorded: 0 });
    using copy = Database.deserialize(db.serialize());
    const reopened = noticeOutbox(copy);
    expect(await reopened.codex.record(scheduled)).toEqual({ state: "current", recorded: 1 });
    expect(await reopened.codex.record(scheduled)).toEqual({ state: "current", recorded: 0 });
    const results = reopened.codex.since(0);
    expect(results).toHaveLength(rawCount + 1);
    const week = results.find((r) => r.change.from === start);
    expect(week?.change).toMatchObject({
      to: confirmedAt,
      periods: [{ durationMinutes: WEEK_MINUTES, previousResetAt: oldEnd, resetAt }],
    });
    if (!week) throw new Error("Expected the confirmed week");
    expect(reopened.codex.reserve(week.requestId, now(), now() + MINUTE)).toEqual({
      action: "waiting",
    });
  }
);

test("the minute job reports missing proof before an ungranted raw confirmation can file", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { source } = privateHistory();
  const { deps, requests } = channel(delivered);
  const samples = [replacement(0), replacement(22), replacement(23)];
  const pages = samples.map((row, index) =>
    parseCodexPage({
      index,
      prior: samples[index - 1] ?? null,
      references: [],
      records: [row],
    })
  );
  let last = 0;
  let missing = false;
  const now = () => samples[last]?.checkedAt ?? start;
  const read = async (index = last) => (missing && index === 0 ? null : (pages[index] ?? null));
  const local = { ...source, now, read, allowsPersonal: () => false };
  await sendNotices(box, deps, now, local);
  last = 1;
  await sendNotices(box, deps, now, local);
  last = 2;
  expect(await box.codex.record({ ...local, maxPages: 3 })).toEqual({
    state: "current",
    recorded: 0,
  });
  missing = true;
  await expect(sendNotices(box, deps, now, local)).rejects.toThrow(
    "Conductor Codex notice unavailable: gap"
  );
  expect(box.codex.since(0)).toEqual([]);
  missing = false;
  await sendNotices(box, deps, now, local);
  await sendNotices(box, deps, now, local);
  expect(box.codex.since(0)).toHaveLength(1);
  expect(requests).toHaveLength(0);
});

test("a reopened raw reader keeps single weekly corrections separate from scheduled work", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const scheduled = { ...source, now, maxPages: 3, scheduled: {} };
  await box.codex.record(scheduled);
  records.push(sample(NOW + MINUTE, 1));
  expect(await box.codex.record(scheduled)).toMatchObject({ recorded: 1 });

  using copy = Database.deserialize(db.serialize());
  const reopened = noticeOutbox(copy);
  const resetAt = end + 120 * MINUTE;
  records.push({
    ...sample(NOW + 2 * MINUTE, 1),
    windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 94, resetAt }],
  });
  const rawId = crypto.randomUUID();
  const raw = { ...source, now, maxPages: 3, requestId: () => rawId };
  expect(await reopened.codex.record(raw)).toEqual({ state: "current", recorded: 1 });
  expect(reopened.codex.since(0)).toMatchObject([
    { requestId, personal: null, lookupOnly: false },
    { requestId: rawId, change: { periods: [{ resetAt }] } },
  ]);
  expect(reopened.codex.reserve(requestId, now(), now() + MINUTE)).toEqual({ action: "waiting" });
  expect(reopened.codex.reserve(rawId, now(), now() + MINUTE)).toMatchObject({ action: "submit" });
  const notice = reopened.claim(now());
  expect(notice?.key).toBe(`codex:${NOW + MINUTE}:${now()}`);
  expect(reopened.codex.since(0)[0]).toMatchObject({ personal: null, lookupOnly: false });
  // The correction was already recorded. A later scheduled observation of
  // the same end must not file a second message for it.
  records.push({
    ...sample(NOW + 3 * MINUTE, 1),
    windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 94, resetAt }],
  });
  expect(await reopened.codex.record(scheduled)).toEqual({ state: "current", recorded: 0 });
});

test("a pending raw notice without its original pages does not block a later Claude notice", async () => {
  using db = new Database(":memory:");
  const initial = noticeOutbox(db);
  const { records, now, source } = privateHistory();
  const raw = { ...source, now, maxPages: 3 };
  expect(await initial.codex.record(raw)).toEqual({ state: "baseline", recorded: 0 });
  records.push(sample(NOW + MINUTE, 1));
  expect(await initial.codex.record(raw)).toEqual({ state: "current", recorded: 1 });
  using reopened = Database.deserialize(db.serialize());
  const box = noticeOutbox(reopened);
  const judged = { judged: ["renewed" as const], incomplete: false };
  box.record({ notices: [], ...judged }, NOW);
  const later = notice("later", false);
  box.record({ notices: [later], ...judged }, now() + 1);
  const { deps, requests } = channel(delivered);
  const send = () => sendNotices(box, deps, () => now() + 2, source);
  await send();
  await send();
  expect(requests.map((item) => item.text)).toEqual([later.text]);
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  records.push(sample(NOW + 2 * MINUTE, 0));
  const newRequest = crypto.randomUUID();
  source.requestId = () => newRequest;
  await send();
  expect(requests).toHaveLength(2);
  expect(box.codex.since(0)).toMatchObject([
    { requestId, personal: null, lookupOnly: false },
    { requestId: newRequest, personal: "sent" },
  ]);
});

// Inspect the actual pending lookup used by the sender on the private fixture.
// A delivery limit alone cannot prevent a scan and sort before every claim.
class ClaimDatabase extends Database {
  readonly selections = new Set<string>();

  readonly candidates: string[] = [];

  override query<T, P extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) {
    const query = super.query<T, P>(sql);
    if (sql.includes("FROM kept pending")) this.cap.add(sql);
    if (!/FROM notice\b[\s\S]*LIMIT\b/i.test(sql)) return query;
    this.selections.add(sql);
    // Observe the real page handed to the proof check, including every miss.
    const rows = this.candidates;
    return new Proxy(query, {
      get(target, name) {
        const method = Reflect.get(target, name, target);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          const result = Reflect.apply(method, target, args);
          if (name === "all" && Array.isArray(result)) {
            for (const row of result) if (row.kind === "codex-change") rows.push(row.key);
          }
          return result;
        };
      },
    });
  }

  readonly cleanup = new Set<string>();
  readonly cap = new Set<string>();

  override run<P extends SQLQueryBindings[]>(sql: string, ...bindings: P[]) {
    if (/^DELETE FROM notice .*true_until|^UPDATE notice .*'too-old'.*triggered_at/.test(sql))
      this.cleanup.add(sql);
    if (sql.includes("'over-cap'") && sql.includes("FROM kept")) this.cap.add(sql);
    return super.run(sql, ...bindings);
  }

  selectionPlans(statements = this.selections) {
    return Array.from(statements).flatMap((sql) => {
      const plan = super.query<{ detail: string }, null[]>(`EXPLAIN QUERY PLAN ${sql}`);
      return plan.all(...Array<null>(plan.paramsCount).fill(null)).map((row) => row.detail);
    });
  }
}

test("a scheduled tick bounds proofless candidates and resumes after the page on restart", async () => {
  async function exercise(count: number, newer = true) {
    using db = new ClaimDatabase(":memory:");
    const box = noticeOutbox(db);
    const { records, source, now } = privateHistory();
    const { deps, requests } = channel(delivered);
    await sendNotices(box, deps, now, source);
    // Raw recordings have no archived page proof. Half have also aged out.
    db.run(
      `INSERT INTO notice(key, kind, text, ring, triggered_at, decided_at)
       SELECT 'old/' || key, 'codex-change', 'old', 0, CASE WHEN key % 2 THEN 1 ELSE ?2 END, ?2
       FROM json_each(?1)`,
      [JSON.stringify(Array(count).fill(null)), NOW]
    );
    const judged = { judged: ["renewed" as const], incomplete: false };
    box.record({ notices: [], ...judged }, NOW);
    if (newer) records.push(sample(NOW + MINUTE, 1));
    const later = notice("independent", false);
    box.record({ notices: [later], ...judged }, now() + 1);
    await sendNotices(box, deps, () => now() + 2, source);
    expect(requests.map((r) => r.text)).toEqual([later.text]);
    expect(db.candidates).toEqual(
      Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => `old/${i}`)
    );
    expect(box.since(0).filter((row) => row.text === "old" && row.outcome === null)).toHaveLength(
      count
    );
    expect(box.codex.since(0)).toMatchObject(newer ? [{ requestId, personal: null }] : []);
    // Cleanup must not walk every old raw row before selecting that page.
    const plans = db.selectionPlans(db.cleanup);
    expect(plans.some((line) => /SEARCH notice .*true_until[<]/.test(line))).toBe(true);
    expect(plans.some((line) => /SEARCH notice .*<expr>=/.test(line))).toBe(true);
    using copy = Database.deserialize(db.serialize());
    const reopened = noticeOutbox(copy);
    await sendNotices(reopened, deps, () => now() + 3, source);
    return reopened.codex.since(0)[0]?.personal;
  }

  expect(await exercise(MAX_MESSAGES_PER_DAY)).toBe("sent");
  expect(await exercise(6000)).toBeNull();
  expect(await exercise(6000, false)).toBeUndefined();
});

test("a proven change ahead of raw changes cannot spend the search budget twice", async () => {
  using db = new ClaimDatabase(":memory:");
  const box = noticeOutbox(db);
  const { records, now, source } = privateHistory();
  const { deps, requests } = channel(delivered);
  await sendNotices(box, deps, now, source);
  records.push(sample(NOW + MINUTE, 1));
  await sendNotices(box, deps, now, { ...source, allowsPersonal: () => false });
  db.run(
    `INSERT INTO notice(key, kind, text, ring, triggered_at, decided_at)
     SELECT 'newer/' || key, 'codex-change', 'raw', 0, ?2, ?2 FROM json_each(?1)`,
    [JSON.stringify(Array(MAX_MESSAGES_PER_DAY * 2).fill(null)), now() + 1]
  );
  const later = notice("quiet-after-grant", false);
  box.record({ notices: [], judged: ["renewed"], incomplete: false }, now());
  box.record({ notices: [later], judged: ["renewed"], incomplete: false }, now() + 2);
  await sendNotices(box, deps, () => now() + 3, source);
  expect(requests).toHaveLength(2);
  expect(requests[0]?.text).toContain("available reset count changed");
  expect(requests[1]?.text).toBe(later.text);
  expect(db.candidates.filter((key) => key.startsWith("newer/"))).toEqual(
    Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => `newer/${i}`)
  );
});

test("in-flight proof stays indexed through deferral and retry until a terminal result", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const { deps } = channel(delivered);
  await sendNotices(box, deps, now, source);
  records.push(sample(NOW + MINUTE, 1));
  const verify = { ...source, now, maxPages: 3, scheduled: { allowsPersonal: () => true } };
  expect(await box.codex.record(verify)).toMatchObject({ state: "current", recorded: 1 });
  const count = (connection: Database) =>
    connection.query("SELECT COUNT(*) AS total FROM kept WHERE name GLOB 'codex-pending:*'").get();
  const key = box.codex.since(0)[0]?.change.key;
  if (!key) throw new Error("Expected a recorded change");
  const deferred = box.claim(now());
  expect(deferred?.key).toBe(key);
  if (!deferred) throw new Error("Expected the deferred attempt");
  box.settle(key, "deferred", deferred);
  expect(count(db)).toEqual({ total: 1 });
  const earlier = box.claim(now());
  expect(earlier?.key).toBe(key);
  if (!earlier) throw new Error("Expected the retry attempt");
  box.settle(key, "retry", earlier);
  expect(count(db)).toEqual({ total: 1 });
  const current = box.claim(now());
  expect(current?.key).toBe(key);
  if (!current) throw new Error("Expected a reclaimed scheduled notice");
  expect(current.sentAt).toBe(earlier.sentAt);
  expect(current).not.toBe(earlier);
  // Neither the key nor the timestamp identifies which attempt owns the result.
  for (const result of ["sent", "unconfirmed", "retry", "deferred"] as const) {
    box.settle(key, result);
    box.settle(key, result, earlier);
    box.settle(key, result, { ...current });
    expect(box.codex.since(0)).toMatchObject([{ requestId, personal: "sending" }]);
    expect(count(db)).toEqual({ total: 1 });
  }
  using copy = Database.deserialize(db.serialize());
  const reopened = noticeOutbox(copy);
  expect(count(copy)).toEqual({ total: 1 });
  expect(reopened.claim(now())).toBeNull();
  expect(reopened.codex.since(0)).toMatchObject([{ requestId, personal: "unconfirmed" }]);
  expect(count(copy)).toEqual({ total: 0 });
  box.settle(key, "sent", current);
  expect(count(db)).toEqual({ total: 0 });
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: "sent" }]);
});

test("a full day suppresses only proven Codex notices and still sends capacity back", async () => {
  using db = new ClaimDatabase(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const { deps, requests } = channel(delivered);
  await sendNotices(box, deps, now, source);
  const earlier = Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) =>
    notice(`counted/${i}`, false)
  );
  const judged = { judged: ["renewed" as const, "capacity-back" as const], incomplete: false };
  box.record({ notices: [], ...judged }, NOW);
  box.record({ notices: earlier, ...judged }, NOW);
  await sendNotices(box, deps, now, source);
  expect(requests).toHaveLength(MAX_MESSAGES_PER_DAY);
  db.run(
    `INSERT INTO notice(key, kind, text, ring, triggered_at, decided_at)
     SELECT 'legacy/' || key, 'codex-change', 'old', 0, ?2, ?2 FROM json_each(?1)`,
    [JSON.stringify(Array(6000).fill(null)), NOW]
  );
  // Keep a much larger history than the pending set, including original proof.
  db.run(
    `INSERT INTO notice(key, kind, text, ring, triggered_at, decided_at, outcome)
     SELECT 'done/' || key, 'codex-change', 'closed', 0, 1, 1, 'sent' FROM json_each(?)`,
    [JSON.stringify(Array(6000).fill(null))]
  );
  db.run(
    `INSERT INTO kept(name, value)
     SELECT 'codex-proof:' || key, '[{}]' FROM notice WHERE key GLOB 'done/*'`
  );
  const totals = () =>
    db
      .query(
        `SELECT (SELECT COUNT(*) FROM kept WHERE name GLOB 'codex-proof:*') AS proofs,
              (SELECT COUNT(*) FROM kept WHERE name GLOB 'codex-pending:*') AS waiting`
      )
      .get();
  records.push(sample(NOW + MINUTE, 1));
  await sendNotices(box, deps, now, { ...source, allowsPersonal: () => false });
  expect(totals()).toEqual({ proofs: 6001, waiting: 1 });
  const back = { ...notice("back", false), kind: "capacity-back" as const };
  box.record({ notices: [back], ...judged }, NOW);
  await sendNotices(box, deps, now, source);
  expect(requests.at(-1)?.text).toBe(back.text);
  expect(db.candidates).toEqual([]);
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: "over-cap" }]);
  expect(box.since(0).filter((row) => row.outcome === null)).toHaveLength(6000);
  expect(totals()).toEqual({ proofs: 6001, waiting: 0 });
  const plans = db.selectionPlans(db.cap);
  expect(plans.some((line) => /SEARCH pending .*name>/.test(line))).toBe(true);
  expect(plans.some((line) => /SEARCH proof .*name=/.test(line))).toBe(true);
  expect(plans.some((line) => /SCAN (notice|pending|proof)\b/.test(line))).toBe(false);
});

test("a backlog with missing archives cannot monopolize this tick or the next", async () => {
  using db = new ClaimDatabase(":memory:");
  const box = noticeOutbox(db);
  const { source } = privateHistory();
  const { deps, requests } = channel(delivered);
  const count = MAX_MESSAGES_PER_DAY + 1;
  const prior = sample(NOW, 2);
  const first = parseCodexPage({ index: 0, prior: null, references: [], records: [prior] });
  let head = first;
  let missing = false;
  let checks = 0;
  const bound = {
    ...source,
    requestId: () => crypto.randomUUID(),
    async read(index?: number) {
      if (index === undefined) return head;
      if (!missing) return first;
      checks++;
      return null;
    },
    personalSnapshot: (indices: readonly number[]) => ({
      owner,
      head,
      archives: indices.map(() => (missing ? null : first)),
    }),
  };
  const now = () => head.records.at(-1)?.checkedAt ?? NOW;
  const record = () => sendNotices(box, deps, now, { ...bound, allowsPersonal: () => false });
  await record();
  const records = Array.from({ length: count }, (_, i) =>
    sample(NOW + (i + 1) * MINUTE, (i % 2) + 1)
  );
  head = parseCodexPage({ index: 1, prior, references: [], records });
  await record();
  const pending = box.codex.since(0);
  expect(pending).toHaveLength(count);
  missing = true;
  head = parseCodexPage({ ...head, records: [...records, sample(now() + MINUTE, 0)] });
  await record();
  // After a day the missing page cannot be retired without its archives.
  // A restart still has to reach the verifiable change beyond that page.
  using expired = Database.deserialize(db.serialize());
  const nextDay = now() + 24 * 60 * MINUTE + MINUTE;
  const fresh = {
    ...sample(nextDay, 1),
    windows: [
      { durationMinutes: WEEK_MINUTES, usedPercent: 1, resetAt: nextDay + WEEK_MINUTES * MINUTE },
    ],
  };
  const saved = head;
  head = parseCodexPage({ ...head, records: [...head.records, fresh] });
  const agedChannel = channel(delivered);
  const agedBox = noticeOutbox(expired);
  await sendNotices(agedBox, agedChannel.deps, now, bound);
  expect(agedChannel.requests).toHaveLength(0);
  expect(agedBox.codex.since(0).at(-1)?.change.to).toBe(nextDay);
  expect(checks).toBeLessThanOrEqual(MAX_MESSAGES_PER_DAY);
  checks = 0;
  using restarted = Database.deserialize(expired.serialize());
  const agedAgain = noticeOutbox(restarted);
  await sendNotices(agedAgain, agedChannel.deps, now, bound);
  expect(checks).toBeLessThanOrEqual(MAX_MESSAGES_PER_DAY);
  expect(agedAgain.codex.since(0).slice(0, count)).toEqual(pending);
  expect(agedAgain.codex.since(0).at(-1)?.personal).toBe("sent");
  expect(agedChannel.requests).toHaveLength(1);
  checks = 0;
  head = saved;
  // Lack of proof for the first page cannot hide the funded notice beyond it.
  using beforeCap = Database.deserialize(db.serialize());
  const capped = noticeOutbox(beforeCap);
  const cappedChannel = channel(delivered);
  const day = Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => notice(`prior/${i}`, false));
  capped.record({ notices: [], judged: ["renewed"], incomplete: false }, NOW);
  capped.record({ notices: day, judged: ["renewed"], incomplete: false }, NOW);
  await sendNotices(capped, cappedChannel.deps, now);
  expect(cappedChannel.requests).toHaveLength(MAX_MESSAGES_PER_DAY);
  await sendNotices(capped, cappedChannel.deps, now, bound);
  expect(checks).toBeLessThanOrEqual(MAX_MESSAGES_PER_DAY);
  expect(capped.codex.since(0).at(-1)?.personal).toBeNull();
  checks = 0;
  using capCopy = Database.deserialize(beforeCap.serialize());
  const resumed = noticeOutbox(capCopy);
  await sendNotices(resumed, cappedChannel.deps, now, bound);
  expect(checks).toBeLessThanOrEqual(MAX_MESSAGES_PER_DAY);
  expect(resumed.codex.since(0).slice(0, count)).toEqual(pending);
  expect(resumed.codex.since(0).at(-1)?.personal).toBe("over-cap");
  expect(cappedChannel.requests).toHaveLength(MAX_MESSAGES_PER_DAY);
  checks = 0;
  const later = { ...notice("quiet", false), triggeredAt: now() + 1 };
  box.record({ notices: [], judged: ["renewed"], incomplete: false }, now());
  box.record({ notices: [later], judged: ["renewed"], incomplete: false }, now() + 1);
  const tick = (outbox: ReturnType<typeof noticeOutbox>) =>
    sendNotices(outbox, deps, () => now() + 2, bound);
  await expect(tick(box)).rejects.toThrow(/^Conductor notice retry: send-failed$/);
  expect(checks).toBeLessThanOrEqual(MAX_MESSAGES_PER_DAY);
  expect(requests.map((r) => r.text)).toEqual([later.text]);
  expect(box.codex.since(0).slice(0, count)).toEqual(pending);
  const plans = db.selectionPlans();
  expect(plans.length).toBeGreaterThan(0);
  expect(plans.filter((line) => /SCAN notice$|USE TEMP B-TREE.*ORDER BY/.test(line))).toEqual([]);
  expect(plans.some((line) => /SEARCH notice .*decided_at.*>/.test(line))).toBe(true);
  checks = 0;
  using copy = Database.deserialize(db.serialize());

  // Keep the restart fixture intact. On the original connection, check both
  // sides of the cursor. The entire missing page shares one decision time.
  const at = now() + 2;
  const quiet = notice("later-quiet", false);
  const loud = notice("later-ring", true);
  box.record({ notices: [quiet, loud], judged: ["renewed"], incomplete: false }, at);
  expect(box.claim(at)?.key).toBe(loud.key);
  box.settle(loud.key, "sent");
  const oldest = pending[0];
  const endOfPage = pending.at(-1);
  const current = box.codex.since(0).at(-1);
  if (!oldest || !endOfPage || !current) throw new Error("Incomplete pending changes");
  const last = box.claim(at);
  if (!last) throw new Error("Missing last change on the first page");
  expect(last.key).toBe(endOfPage.change.key);
  box.settle(last.key, "deferred", last);
  const newest = box.claim(at);
  if (!newest) throw new Error("Missing current change");
  expect(newest.key).toBe(current.change.key);
  box.settle(newest.key, "deferred", newest);
  expect(box.claim(at)?.key).toBe(quiet.key);
  box.settle(quiet.key, "sent");
  expect(box.claim(at)?.key).toBe(oldest.change.key);
  expect(db.selectionPlans().some((line) => /SEARCH notice .*decided_at.*</.test(line))).toBe(true);

  const reopened = noticeOutbox(copy);
  await expect(tick(reopened)).rejects.toThrow(/^Conductor notice retry: send-failed$/);
  expect(checks).toBeLessThanOrEqual(MAX_MESSAGES_PER_DAY);
  expect(requests).toHaveLength(2);
  expect(reopened.codex.since(0).slice(0, count)).toEqual(pending);
  expect(reopened.codex.since(0).at(-1)?.personal).toBe("sent");
});

test("an unavailable original archive defers only its Codex notice for the tick", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { source } = privateHistory();
  const { deps, requests } = channel(delivered);
  const prior = replacement(0);
  const first = parseCodexPage({ index: 0, prior: null, references: [], records: [prior] });
  let head = first;
  let archive: typeof first | null = first;
  const bound = {
    ...source,
    read: async (index?: number) => (index === undefined ? head : archive),
    personalSnapshot: (indices: readonly number[]) => ({
      owner,
      head,
      archives: indices.map(() => archive),
    }),
  };
  const at = start + 23 * MINUTE;
  const now = () => head.records.at(-1)?.checkedAt ?? start;
  const record = () => sendNotices(box, deps, now, { ...bound, allowsPersonal: () => false });
  await record();
  head = parseCodexPage({
    index: 1,
    prior,
    references: [],
    records: [replacement(22), replacement(23)],
  });
  await record();
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: null }]);
  archive = null;
  // Rechecking a fresh head cannot attest the source of this older request.
  expect(await box.codex.record({ ...bound, now, maxPages: 3, scheduled: {} })).toMatchObject({
    state: "current",
    recorded: 0,
  });
  expect(box.codex.reserve(requestId, at, at + MINUTE)).toEqual({ action: "waiting" });
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  // A day later the head is current but the original evidence is still absent.
  // The age limit can only close this notice once the original proof is readable.
  using agedCopy = Database.deserialize(db.serialize());
  const aged = noticeOutbox(agedCopy);
  const agedChannel = channel(delivered);
  const savedHead = head;
  head = parseCodexPage({ ...head, records: [...head.records, replacement(24 * 60 + 25)] });
  await sendNotices(aged, agedChannel.deps, now, bound);
  expect(aged.codex.since(0)).toMatchObject([{ requestId, personal: null }]);
  archive = first;
  await sendNotices(aged, agedChannel.deps, now, bound);
  expect(aged.codex.since(0)).toMatchObject([{ requestId, personal: "too-old" }]);
  expect(agedChannel.requests).toHaveLength(0);
  archive = null;
  head = savedHead;
  // Reopen after recording but before delivery. Fill the budget with independent notices.
  using copy = Database.deserialize(db.serialize());
  const full = noticeOutbox(copy);
  const capped = channel(delivered);
  const earlier = Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => ({
    ...notice(`full-day/${i}`, false),
    triggeredAt: at,
  }));
  const judged = { judged: ["renewed" as const], incomplete: false };
  full.record({ notices: [], ...judged }, at);
  full.record({ notices: earlier, ...judged }, at + 1);
  const cappedNow = () => at + 2;
  await sendNotices(full, capped.deps, cappedNow);
  expect(capped.requests).toHaveLength(MAX_MESSAGES_PER_DAY);
  await sendNotices(full, capped.deps, cappedNow, bound);
  expect(full.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  archive = first;
  await sendNotices(full, capped.deps, cappedNow, { ...bound, personalChatId: "other" });
  expect(full.codex.since(0)).toMatchObject([{ requestId, personal: null }]);
  await sendNotices(full, capped.deps, cappedNow, bound);
  expect(full.codex.since(0)).toMatchObject([{ requestId, personal: "over-cap" }]);
  expect(capped.requests).toHaveLength(MAX_MESSAGES_PER_DAY);
  archive = null;
  const later = { ...notice("next", false), triggeredAt: at + 1 };
  box.record({ notices: [], judged: ["renewed"], incomplete: false }, at);
  box.record({ notices: [later], judged: ["renewed"], incomplete: false }, at + 1);
  const tick = () => sendNotices(box, deps, () => at + 2, bound);
  await expect(tick()).rejects.toThrow(/^Conductor notice retry: send-failed$/);
  expect(requests.map((item) => item.text)).toEqual([later.text]);
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  archive = first;
  await tick();
  expect(requests).toHaveLength(2);
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: "sent" }]);
});

test.each(["unchanged", "removed", "replaced", "last snapshot"] as const)(
  "the original weekly comparison stays bound across channel setup and restart: %s",
  async (risk) => {
    using db = new Database(":memory:");
    let box = noticeOutbox(db);
    const { source } = privateHistory();
    const { deps, requests } = channel(delivered, false);
    const prior = replacement(0);
    const first = parseCodexPage({ index: 0, prior: null, references: [], records: [prior] });
    const other = parseCodexPage({
      ...first,
      records: [
        {
          ...prior,
          windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 100, resetAt: oldEnd + MINUTE }],
        },
      ],
    });
    let archive: typeof first | null = first;
    let head = first;
    let setup = false;
    let recovered = false;
    const bound = {
      ...source,
      read: async (index?: number) => (index === undefined ? head : archive),
      personalSnapshot: (indices: readonly number[] = []) => ({
        owner,
        head,
        archives: indices.map(() =>
          !recovered && setup && risk === "last snapshot" ? other : archive
        ),
      }),
    };
    const delayed = {
      ...deps,
      readPulumiPlain: async () => "fake",
      async readPulumiToken() {
        setup = true;
        if (!recovered && risk === "removed") archive = null;
        if (!recovered && risk === "replaced") archive = other;
        return "fake";
      },
    };
    const tick = () =>
      sendNotices(box, delayed, () => head.records.at(-1)?.checkedAt ?? start, bound);
    await tick();
    head = parseCodexPage({ index: 1, prior, references: [], records: [replacement(22)] });
    await tick();
    expect(box.codex.since(0)).toHaveLength(0);
    head = parseCodexPage({ ...head, records: [...head.records, replacement(23)] });
    if (risk !== "unchanged") {
      for (let i = 0; i < 2; i++) {
        await expect(tick()).rejects.toThrow(/^Conductor notice retry: send-failed$/);
        expect(requests).toHaveLength(0);
        expect(box.codex.since(0)).toMatchObject([
          { requestId, personal: null, lookupOnly: false },
        ]);
        box = noticeOutbox(db);
      }
      archive = first;
      recovered = true;
    }
    await tick();
    expect(requests).toHaveLength(1);
    expect(box.codex.since(0)).toMatchObject([{ requestId, personal: "sent", lookupOnly: false }]);
  }
);

test.each(["continuous", "restart", "late"])(
  "%s scan records only the settled weekly date across 33 observations",
  async (mode) => {
    using db = new Database(":memory:");
    let box = noticeOutbox(db);
    const { records, now, source } = privateHistory();
    source.requestId = () => crypto.randomUUID();
    const { deps, requests } = channel(delivered);
    records.length = 0;
    const tick = createNoticesTick(
      () => exiting(0),
      () => sendNotices(box, deps, now, source)
    );
    for (let i = 0; i < 33; i++) {
      records.push(replacement(i));
      if (i === 0 || i === 32 || mode !== "late") await tick();
      if (mode === "restart" && i === 10) box = noticeOutbox(db);
      if (i < 22) expect(box.codex.since(0)).toEqual([]);
    }
    const saved = box.codex.since(0);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      change: {
        planChanged: false,
        resetCountChanged: false,
        periods: [
          {
            durationMinutes: WEEK_MINUTES,
            previousResetAt: oldEnd,
            resetAt: settledEnd,
            timing: "before-end",
          },
        ],
      },
      personal: "sent",
      lookupOnly: false,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.text).not.toMatch(/refill|restart|resume|credits/i);
    await tick();
    expect(box.codex.since(0)).toEqual(saved);
  }
);

test("a private record cannot use a missing or expired personal grant or delay Claude", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { source, records, now } = privateHistory();
  const { deps, requests } = channel(delivered);
  const held = { ...source, allowsPersonal: undefined };
  await sendNotices(box, deps, now, held);
  records.push(sample(NOW + MINUTE, 1));
  box.record({ notices: [], judged: ["renewed"], incomplete: false }, NOW);
  box.record({ notices: [notice("claude", false)], judged: ["renewed"], incomplete: false }, now());
  await sendNotices(box, deps, now, held);
  await sendNotices(box, deps, now, { ...source, allowsPersonal: (_who, at) => at < NOW + MINUTE });
  expect(requests.map((r) => r.text)).toEqual(["text of claude"]);
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  await sendNotices(box, deps, now, source);
  expect(box.codex.since(0)).toMatchObject([{ requestId, personal: "sent", lookupOnly: false }]);
  expect(requests).toHaveLength(2);
});

test("the enrolled loop retains a failed check, sends nothing and resumes just the pending channel", async () => {
  using db = new Database(":memory:");
  const { records, source, now } = privateHistory();
  const { requests, deps } = channel(delivered);
  let code = 0;
  let opens = 0;
  let closes = 0;
  const sender = createNoticeSender({
    now,
    source,
    open: async () => {
      opens++;
      return {
        ...noticeOutbox(db),
        close: () => {
          closes++;
        },
      };
    },
    channel: () => deps,
  });
  const jobs = conductorLoops(
    { port: OPS_LOCAL_DAEMON_PORT, statePath: null },
    () => JSON.stringify({ enabled: true, disabled: "client-missing" }),
    () => false,
    () => ({}),
    () => exiting(code),
    now,
    sender
  );
  const job = jobs.find((j) => j.name === "capacity-notices");
  if (!job) throw new Error("Missing notice job");
  const tick = () => job.tick({} as AppContainerInterface);
  await tick();
  records.push(sample(NOW + MINUTE, 1));
  code = 1;
  await expect(tick()).rejects.toThrow(/^Conductor child failed$/);
  const evidence = () => noticeOutbox(db).codex.since(0);
  expect(evidence()).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  expect(requests).toHaveLength(0);
  code = NOTICES_INCOMPLETE_EXIT;
  await expect(tick()).rejects.toThrow(/^Conductor child failed$/);
  expect(evidence()).toMatchObject([{ requestId, personal: "sent", lookupOnly: false }]);
  code = 0;
  await tick();
  expect(requests).toHaveLength(1);
  expect([opens, closes]).toEqual([4, 4]);
});

test("a historical stale Codex row does not permanently stop scheduled recording", async () => {
  using db = new Database(":memory:");
  const box = noticeOutbox(db);
  const { records, source, now } = privateHistory();
  const { deps } = channel(delivered);
  await sendNotices(box, deps, now, source);
  records.push({
    kind: "unavailable",
    reason: "stale",
    checkedAt: NOW + MINUTE,
    binding: owner,
  });
  await sendNotices(box, deps, now, source);
  records.push(sample(NOW + 2 * MINUTE, 2));
  await sendNotices(box, deps, now, source);
  records.push(sample(NOW + 3 * MINUTE, 1));
  await sendNotices(box, deps, now, source);
  expect(box.codex.since(0)).toMatchObject([
    { change: { from: NOW + 2 * MINUTE, to: NOW + 3 * MINUTE, resetCountChanged: true } },
  ]);
  box.close();
});

test("unreadable Codex history reports a bounded failure after ordinary Claude delivery", async () => {
  const { outbox, states } = waiting(notice("claude", false));
  const { deps, requests } = channel(delivered);
  const { source, now } = privateHistory();
  const broken = {
    ...source,
    read: async () => {
      throw new Error("private sample details");
    },
  };
  await expect(sendNotices(outbox, deps, now, broken)).rejects.toThrow(
    /^Conductor Codex notice unavailable: unreadable$/
  );
  expect(states()).toEqual(["sent"]);
  expect(requests.map((r) => r.text)).toEqual(["text of claude"]);
  expect(outbox.codex.since(0)).toEqual([]);
  outbox.close();
});

test("a personal grant with no bound chat cannot claim the configured channel", async () => {
  const { outbox } = waiting();
  const { records, source, now } = privateHistory();
  const { deps, requests } = channel(delivered);
  await sendNotices(outbox, deps, now, source);
  records.push(sample(NOW + MINUTE, 1));
  await sendNotices(outbox, deps, now, { ...source, personalChatId: undefined });
  expect(requests).toHaveLength(0);
  await sendNotices(outbox, deps, now, { ...source, personalSnapshot: undefined });
  expect(requests).toHaveLength(0);
  expect(outbox.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
  outbox.close();
});

test("a personal grant cannot follow a changed destination during channel resolution", async () => {
  const { outbox } = waiting();
  const { records, source, now } = privateHistory();
  const { deps, requests } = channel(delivered, false);
  await sendNotices(outbox, deps, now, source);
  records.push(sample(NOW + MINUTE, 1));
  const changed = {
    ...deps,
    readPulumiToken: async () => "fake",
    readPulumiPlain: async () => "replacement",
  };
  await expect(sendNotices(outbox, changed, now, source)).rejects.toThrow(/retry/);
  expect(requests).toHaveLength(0);
  expect(outbox.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);

  clearPrincipalChannelCache();
  await sendNotices(outbox, { ...changed, readPulumiPlain: async () => "fake" }, now, source);
  expect(requests.map((r) => r.chat_id)).toEqual(["fake"]);
  expect(outbox.codex.since(0)).toMatchObject([{ requestId, personal: "sent", lookupOnly: false }]);
  outbox.close();
});

test.each(["retry", "deferred"] as const)(
  "a released attempt cannot act on the next connection's claim after %s",
  async (release) => {
    const isolated = createIsolatedServices();
    try {
      const file = join(isolated.place().cwd, "released-notices.sqlite");
      using first = new Database(file);
      using second = new Database(file);
      const sender = noticeOutbox(first);
      const replacement = noticeOutbox(second);
      const { records, source, now } = privateHistory();
      await sendNotices(sender, channel(delivered).deps, now, source);
      records.push(sample(NOW + MINUTE, 1));
      const verify = { ...source, now, maxPages: 3, scheduled: { allowsPersonal: () => true } };
      expect(await sender.codex.record(verify)).toMatchObject({ state: "current", recorded: 1 });
      const old = sender.claim(now());
      if (!old) throw new Error("Expected an initial scheduled claim");
      sender.settle(old.key, release, old);
      expect(await replacement.codex.record(verify)).toMatchObject({ state: "current" });
      const current = replacement.claim(now());
      if (!current) throw new Error("Expected a claim on the other connection");
      expect(current.key).toBe(old.key);
      expect(current.sentAt).toBe(old.sentAt);

      const allowed = () => true;
      const start = async () => true;
      const stale = sender.startCodex(old, allowed, start);
      for (const result of ["sent", "retry", "deferred", "unconfirmed"] as const) {
        sender.settle(old.key, result, old);
        expect(replacement.codex.since(0)).toMatchObject([{ requestId, personal: "sending" }]);
      }
      expect(stale).toBeUndefined();
      expect(await replacement.startCodex(current, allowed, start)).toBe(true);
      replacement.settle(current.key, "sent", current);
      expect(sender.codex.since(0)).toMatchObject([{ requestId, personal: "sent" }]);
    } finally {
      await isolated.stop();
    }
  }
);

const foreignSettlement = "foreign settlement";
test.each(["recover", foreignSettlement, "recover after start", "reclaim"] as const)(
  "the sending connection must still own a Codex notice during setup (%s)",
  async (action) => {
    const isolated = createIsolatedServices();
    try {
      const file = join(isolated.place().cwd, "private-notices.sqlite");
      using first = new Database(file);
      using second = new Database(file);
      const sender = noticeOutbox(first);
      const other = noticeOutbox(second);
      const { records, source, now } = privateHistory();
      const { deps, requests } = channel(delivered, false);
      await sendNotices(sender, deps, now, source);
      records.push(sample(NOW + MINUTE, 1));
      const states: unknown[] = [];
      let original: ReturnType<typeof sender.claim> = null;
      const delayed = {
        ...deps,
        readPulumiPlain: async () => "fake",
        async readPulumiToken() {
          const row = other.codex.since(0)[0];
          if (!row) throw new Error("Expected an in-flight Codex notice");
          states.push(row.personal);
          if (action === "recover") other.claim(now());
          if (action === "reclaim") {
            // A retry may claim the same key at the same clock on this connection.
            if (!original) throw new Error("Expected a claim before channel setup");
            sender.settle(row.change.key, "retry", original);
            states.push(sender.claim(now())?.key === row.change.key);
          }
          if (action === foreignSettlement) other.settle(row.change.key, "sent");
          states.push(other.codex.since(0)[0]?.personal);
          return "fake";
        },
        async fetchFn(...args: Parameters<PrincipalChannelDeps["fetchFn"]>) {
          // The lock must already be released when the network response is pending.
          const response = deps.fetchFn(...args);
          await Promise.resolve();
          if (action === "recover after start") other.claim(now());
          return response;
        },
      };
      const attempt = sendNotices(
        {
          ...sender,
          claim(...args) {
            original = sender.claim(...args);
            return original;
          },
        },
        delayed,
        now,
        source
      );
      const retired = action === "recover" || action === "reclaim";
      if (retired) {
        const [result] = await Promise.allSettled([attempt]);
        expect(requests).toHaveLength(0);
        expect(result).toMatchObject({
          status: "rejected",
          reason: { message: "Conductor notice retry: send-failed" },
        });
      } else await attempt;
      expect(states).toEqual([
        "sending",
        ...(action === "reclaim" ? [true] : []),
        action === "recover" ? "unconfirmed" : "sending",
      ]);
      const personal = action === foreignSettlement ? "sent" : "unconfirmed";
      expect(sender.codex.since(0)).toMatchObject([{ requestId, personal }]);
      await sendNotices(sender, delayed, now, source);
      expect(requests).toHaveLength(retired ? 0 : 1);
    } finally {
      await isolated.stop();
    }
  }
);

test.each([
  "new week",
  "same offset",
  "unavailable",
  "missing",
  "read failure",
  "sign-out during read",
  "head change during owner check",
  "sign-out during final read",
  "head change before transport",
] as const)(
  "a change in the independent observation source during setup stops delivery on %s",
  async (risk) => {
    const { outbox } = waiting();
    const { records, source, now } = privateHistory();
    const { deps, requests } = channel(delivered, false);
    await sendNotices(outbox, deps, now, source);
    records.push(sample(NOW + MINUTE, 1));
    const clock = now() + 1;
    let changed = false;
    let signedIn = true;
    let readAfterSetup = false;
    let replaced = false;
    const changesAtTransport = risk === "head change before transport";
    const bound = {
      ...source,
      async owner() {
        if (readAfterSetup) replaced = true;
        return signedIn ? owner : null;
      },
      personalSnapshot() {
        const snapshot = source.personalSnapshot();
        if (changesAtTransport && replaced) {
          const latest = [...records, sample(clock, 0)];
          return {
            owner,
            head: parseCodexPage({ index: 0, prior: null, references: [], records: latest }),
          };
        }
        return signedIn ? snapshot : null;
      },
      async read() {
        if (!changed || changesAtTransport) {
          if (changed) readAfterSetup = true;
          return source.read();
        }
        readAfterSetup = true;
        if (risk === "head change during owner check" && !replaced) return source.read();
        if (risk === "sign-out during final read") {
          if (replaced) signedIn = false;
          return source.read();
        }
        if (risk === "sign-out during read") {
          signedIn = false;
          return source.read();
        }
        if (risk === "read failure") throw new Error("private detail");
        if (risk === "missing") return null;
        const replacement = {
          ...sample(risk === "same offset" ? clock - 1 : clock, 1),
          windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 0, resetAt: end + MINUTE * 300 }],
        };
        const loss = { kind: "unavailable", reason: "client", binding: owner, checkedAt: clock };
        const before = risk === "same offset" ? records.slice(0, -1) : records;
        return parseCodexPage({
          index: 0,
          prior: null,
          references: [],
          records: [...before, risk === "unavailable" ? loss : replacement],
        });
      },
    };
    const delayed = {
      ...deps,
      readPulumiPlain: async () => "fake",
      async readPulumiToken() {
        changed = true;
        return "fake";
      },
    };
    await expect(sendNotices(outbox, delayed, () => clock, bound)).rejects.toThrow(
      /^Conductor notice retry: send-failed$/
    );
    expect(requests).toHaveLength(0);
    expect(outbox.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
    outbox.close();
  }
);

test.each(["expiry", "sign-out", "withdrawal"] as const)(
  "recheck the original Codex permission after credential resolution on %s",
  async (risk) => {
    const { outbox } = waiting();
    const { records, source, now } = privateHistory();
    const { deps, requests } = channel(delivered, false);
    let clock = now();
    let signedIn = true;
    let granted = true;
    source.owner = async () => (signedIn ? owner : null);
    source.allowsPersonal = () => granted;
    const shortEnd = NOW + MINUTE + 50;
    const short = { durationMinutes: 300, usedPercent: 30, resetAt: shortEnd };
    const row = sample(NOW + MINUTE, 1);
    expect(await outbox.codex.record({ ...source, now, maxPages: 1, scheduled: {} })).toMatchObject(
      {
        state: "baseline",
      }
    );
    records.push({ ...row, windows: [short, ...row.windows] });
    clock = now();
    const delayed = {
      ...deps,
      readPulumiPlain: async () => "fake",
      async readPulumiToken() {
        await Promise.resolve();
        if (risk === "expiry") clock = shortEnd;
        if (risk === "sign-out") signedIn = false;
        if (risk === "withdrawal") granted = false;
        return "fake";
      },
    };
    const attempt = sendNotices(outbox, delayed, () => clock, source);
    await expect(attempt).rejects.toThrow(/retry/);
    expect(requests).toHaveLength(0);
    expect(outbox.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
    outbox.close();
  }
);

test.each(["different owner", "lost owner", "stale evidence"] as const)(
  "a Claude send cannot carry Codex verification across %s",
  async (risk) => {
    const { outbox } = waiting(notice("claude", true));
    const { records, source, now } = privateHistory();
    let current: string | null = owner;
    let delay = 0;
    source.owner = async () => current;
    const { deps, requests } = channel(() => {
      if (risk === "stale evidence") delay = 10 * MINUTE;
      else current = risk === "lost owner" ? null : "d".repeat(64);
      return delivered();
    });
    const record = () => outbox.codex.record({ ...source, now, maxPages: 1, scheduled: {} });
    expect(await record()).toMatchObject({ state: "baseline" });
    records.push(sample(NOW + MINUTE, 1));
    const tick = sendNotices(outbox, deps, () => now() + delay, source);
    if (risk === "different owner") await expect(tick).rejects.toThrow(/unavailable: changed$/);
    else await tick;
    expect(requests.map((r) => r.text)).toEqual(["text of claude"]);
    expect(outbox.codex.since(0)).toMatchObject([{ requestId, personal: null, lookupOnly: false }]);
    expect(outbox.codex.reserve(requestId, now() + delay, now() + delay + MINUTE)).toEqual({
      action: "waiting",
    });
    outbox.close();
  }
);

test.each(["gap", "storage", "account"] as const)(
  "failed child retains a bounded sender diagnosis for %s",
  async (reason) => {
    using db = new Database(":memory:");
    const { records, source, now } = privateHistory();
    const { requests, deps } = channel(delivered);
    const box = noticeOutbox(db);
    const sender = createNoticeSender({
      now,
      source,
      open: async () => ({ ...box, close() {} }),
      channel: () => deps,
    });
    await sender.recordOnly();
    records.push(sample(NOW + MINUTE, 1));
    if (reason === "gap") records.shift();
    if (reason === "account") source.owner = async () => null;
    if (reason === "storage") {
      db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON kept
        BEGIN SELECT RAISE(ABORT, 'private detail'); END`);
    }
    const tick = createNoticesTick(
      () => exiting(1),
      sender.deliver,
      async () => {},
      sender.recordOnly
    );
    const failure: unknown = await tick().catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "Conductor child failed" });
    if (reason === "account") expect(failure).not.toHaveProperty("secondaryFailure");
    else expect(failure).toHaveProperty("secondaryFailure", { stage: "record", reason: "failed" });
    expect(JSON.stringify(failure)).not.toContain("private detail");
    expect(requests).toHaveLength(0);
    expect(box.codex.since(0)).toEqual([]);
  }
);
