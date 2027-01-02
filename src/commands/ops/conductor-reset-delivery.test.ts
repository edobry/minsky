/** One production notice tick with synthetic enrollment, a real private file and no external calls. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createIsolatedServices } from "../../utils/test-utils/isolated-services";
import { ensurePrivateDir } from "../../../packages/domain/src/capacity/live";
import { join } from "node:path";
import {
  resetNoticeStateSchema,
  updateResetNotice,
} from "../../../packages/domain/src/capacity/codex-reset-notice";
import { coordinatorProgress } from "../../../packages/domain/src/capacity/conductor-receipt";
import {
  noticeOutbox,
  openNoticeOutbox,
} from "../../../packages/domain/src/capacity/notice-outbox";
import type { PlanNotice } from "../../../packages/domain/src/capacity/plan-notices";
import type { PrincipalChannelDeps } from "../../../packages/domain/src/notify/principal-channel";
import type {
  InterchatGrant,
  InterchatHost,
  InterchatSubmission,
  StoredMessage,
} from "../../../packages/domain/src/mesh/interchat/contract";
import { liveRecommendDeps } from "../../adapters/shared/commands/capacity-recommend";
import { createNoticesTick } from "./conductor";
import { sendNotices } from "./conductor-notices";
import * as delivery from "./conductor-reset-delivery";
import { localCache, readPrivateReset, writePrivateReset } from "./reset-store";

const now = Date.parse("2026-12-29T01:02:26.223Z");
const post = "2137714741552595054";
const uuid = (i: number) => `73ab4cc0-052c-41d8-b687-${String(i).padStart(12, "0")}`;
const recipient = {
  area: "conductor",
  app: "codex",
  chat: "coordinator",
  holder: uuid(1),
  since: new Date(now - 10000).toISOString(),
  tenure: 1,
};
const projectId = uuid(2);
const serviceGrant: InterchatGrant = {
  projectId,
  principal: { kind: "service", serviceId: "conductor" },
  generation: "original",
  revision: "r1",
  area: "conductor",
  scope: "reset-notice",
  actions: ["submit", "status"],
  expiresAtMs: now + 120_000,
  maxBodyBytes: 2048,
};
const item = { turnId: "accepted", itemId: "item" };
const event = { eventId: `reset-day:${post}:${now}`, changedAt: now };
function readDay() {
  return updateResetNotice(
    null,
    {
      kind: "ok",
      payload: {
        meta: { api_version: "v1", generated_at: new Date(now - 1).toISOString() },
        data: {
          latest_reset: null,
          scheduled_reset: {
            id: post,
            announced_at: "2026-12-29T00:58:05Z",
            reset_type: "regular",
            text: "@reader We will reset again tomorrow",
            status: "scheduled",
            scheduled_for: "2026-12-30T08:00:00Z",
            source: {
              type: "x_post",
              author: "thsottiaux",
              url: `https://x.com/thsottiaux/status/${post}`,
            },
          },
        },
      },
    },
    now
  );
}
function fixture(dir: string) {
  let clock = now;
  let sequence = 10;
  let current = recipient;
  let grant: InterchatGrant | undefined = serviceGrant;
  let outcome: unknown;
  let readCount = 0;
  const writes: InterchatSubmission[] = [];
  const originals = new Map<string, StoredMessage>();
  const host: InterchatHost = {
    nowMs: () => clock,
    currentGrant: () => grant,
    currentOwner: () => ({ revision: "term", recipient: current }),
    repository: {
      async insertOrRead(input, proof) {
        writes.push(input);
        const { area, scope, expiresAtMs, requestId } = input;
        originals.set(requestId, {
          area,
          scope,
          expiresAtMs,
          requestId,
          projectId,
          principal: proof.principal,
          delivery: "waiting",
        });
        throw new Error("lost response");
      },
      async read({ requestId }) {
        readCount++;
        return originals.get(requestId);
      },
    },
  };
  const service = { host, projectId, serviceId: "conductor", decision: async () => outcome };
  const io = { ...localCache(), dir };
  const parse = (raw: unknown) => resetNoticeStateSchema.parse(raw);
  const source = {
    read: () => readPrivateReset("notice", parse, io),
    service,
    requestId: () => uuid(++sequence),
  };
  const noChannel = {
    readEnv: () => undefined,
    readPulumiToken: async () => null,
    readPulumiPlain: async () => null,
    now: () => clock,
    fetchFn: async () => {
      throw new Error("unexpected principal alert");
    },
  };
  async function deliver() {
    const outbox = await openNoticeOutbox(dir);
    try {
      await sendNotices(outbox, noChannel, () => clock, source);
    } finally {
      outbox.close();
    }
  }
  return {
    service,
    writes,
    source,
    deliver,
    reads: () => readCount,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    authorize: (next?: InterchatGrant) => {
      grant = next;
    },
    transfer: () => {
      current = { ...recipient, tenure: 2 };
    },
    save: (state: ReturnType<typeof readDay>) => writePrivateReset("notice", state, parse, io),
    tick: createNoticesTick(() => ({ exited: Promise.resolve(0), send() {}, kill() {} }), deliver),
    acknowledge(requestId: string) {
      const base = originals.get(requestId);
      if (!base) throw new Error("missing original");
      const attempt = { attemptId: uuid(3), revision: "term", recipient };
      const addressed = { requestId, ...attempt, inReplyTo: item };
      const reply = { ...addressed, replyRef: uuid(4) };
      originals.set(requestId, {
        ...base,
        delivery: "inserted",
        attempt: { ...attempt, receipt: item },
        acknowledgment: { ...addressed, receipt: { turnId: "ack", itemId: "acknowledged" } },
        reply,
      });
      outcome = { ...reply, eventId: event.eventId, decidedAt: clock, outcome: "hold" };
    },
  };
}
async function isolated(run: (f: ReturnType<typeof fixture>, dir: string) => Promise<void>) {
  // The production store checks canonical owner-only paths, including on macOS.
  const isolated = createIsolatedServices();
  try {
    const dir = join(localCache().realpath(isolated.place().cwd), "conductor");
    await ensurePrivateDir(dir);
    await run(fixture(dir), dir);
  } finally {
    isolated.removeFolder();
  }
}

test("after a lost response and file reopen, never submit the day again", () =>
  isolated(async (f) => {
    await f.save(readDay());
    await f.tick();
    expect(f.writes).toHaveLength(1);
    const instruction = f.writes[0];
    if (!instruction) throw new Error("Missing submitted notice");
    expect(instruction).toEqual({
      area: "conductor",
      scope: "reset-notice",
      requestId: uuid(11),
      sourceRef: `conductor:${uuid(11)}`,
      expiresAtMs: serviceGrant.expiresAtMs,
      body: expect.stringContaining("2026-12-29"),
    });
    expect(instruction.body).not.toContain("@reader");
    expect(instruction.body).not.toContain("08:00");
    const reads = f.reads();
    await f.tick();
    expect(f.writes).toHaveLength(1);
    expect(f.reads()).toBeGreaterThan(reads);
  }));

test("no trusted service means no send, then a current receipt needs independent response proof", () =>
  isolated(async (f, dir) => {
    await f.save(readDay());
    f.authorize(undefined);
    await f.tick();
    expect(f.writes).toHaveLength(0);
    expect(f.reads()).toBe(0);
    f.authorize({ ...serviceGrant, principal: { kind: "chat", ...recipient } });
    await f.tick();
    f.authorize({ ...serviceGrant, scope: "unrelated" });
    await f.tick();
    f.authorize({ ...serviceGrant, projectId: uuid(22) });
    await f.tick();
    f.authorize({ ...serviceGrant, principal: { kind: "service", serviceId: "other" } });
    await f.tick();
    f.authorize({ ...serviceGrant, expiresAtMs: now });
    await f.tick();
    f.authorize({ ...serviceGrant, maxBodyBytes: 1 });
    await f.tick();
    f.authorize({ ...serviceGrant, actions: ["submit"] });
    await f.tick();
    expect(f.writes).toHaveLength(0);
    f.authorize(serviceGrant);
    await f.tick();
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]?.requestId).toBe(uuid(11));
    const source = delivery.localDayEvidence(dir, f.service);
    const progress = () => coordinatorProgress(event, source, f.now);
    expect((await progress()).decision).toBeNull();
    f.acknowledge(uuid(11));
    expect(await progress()).toEqual({
      delivery: "inserted",
      acknowledged: true,
      decision: "hold",
    });
    expect((await coordinatorProgress(event, delivery.localDayEvidence(dir), f.now)).delivery).toBe(
      "unconfirmed"
    );
    f.transfer();
    expect(await progress()).toEqual({
      delivery: "unconfirmed",
      acknowledged: false,
      decision: null,
    });
    expect(f.writes).toHaveLength(1);
  }));

test("a fresh withdrawal reaches the producer once, and a stale replay cannot replace it", () =>
  isolated(async (f, dir) => {
    const prior = readDay();
    await f.save(prior);
    await f.tick();
    f.acknowledge(uuid(11));
    const evidence = delivery.localDayEvidence(dir, f.service);
    expect((await coordinatorProgress(event, evidence, f.now)).decision).toBe("hold");
    f.advance(30_000);
    const next = updateResetNotice(
      prior,
      {
        kind: "ok",
        payload: {
          meta: { api_version: "v1", generated_at: new Date(f.now() - 1).toISOString() },
          data: { scheduled_reset: null, latest_reset: null },
        },
      },
      f.now()
    );
    expect(next.resetDayChanges?.at(-1)?.status).toBe("withdrawn");
    await f.save(next);
    const result = await coordinatorProgress(
      event,
      {
        ...evidence,
        decision: async (ref) => {
          await f.tick();
          return evidence.decision(ref);
        },
      },
      f.now
    );
    expect(result).toEqual({ delivery: "unconfirmed", acknowledged: false, decision: null });
    await f.tick();
    expect(f.writes).toHaveLength(2);
    expect(f.writes[1]?.requestId).not.toBe(f.writes[0]?.requestId);
    expect(f.writes[1]?.body).toMatch(/withdrawn/i);
    await f.save(prior);
    await f.tick();
    expect(f.writes).toHaveLength(2);
    // Even inside the old reading's time bound, a replay must not get decision credit.
    expect(await coordinatorProgress(event, evidence, f.now)).toEqual({
      delivery: "unconfirmed",
      acknowledged: false,
      decision: null,
    });
  }));

test("new credentials after the local reservation window do not revive stale evidence", () =>
  isolated(async (f) => {
    await f.save(readDay());
    f.authorize(undefined);
    await f.tick();
    f.advance(6 * 60_000);
    f.authorize({ ...serviceGrant, expiresAtMs: f.now() + 60_000 });
    await f.tick();
    expect(f.writes).toHaveLength(0);
    expect(f.reads()).toBe(0);
  }));

test("the live advice dependencies look up the same reservation without a new send", () =>
  isolated(async (f, dir) => {
    const passive = liveRecommendDeps({ dir }).coordinatorEvidence;
    expect(passive).toBeDefined();
    const enrolled = liveRecommendDeps({ dir, service: f.service }).coordinatorEvidence;
    expect((await coordinatorProgress(event, passive, f.now)).delivery).toBe("pending");
    await f.save(readDay());
    await f.tick();
    f.acknowledge(uuid(11));
    expect((await coordinatorProgress(event, passive, f.now)).delivery).toBe("unconfirmed");
    expect(await coordinatorProgress(event, enrolled, f.now)).toEqual({
      delivery: "inserted",
      acknowledged: true,
      decision: "hold",
    });
    expect(f.writes).toHaveLength(1);
  }));

test("two independent notice connections can win only one reservation", () =>
  isolated(async (f) => {
    await f.save(readDay());
    await Promise.all([f.deliver(), f.deliver()]);
    expect(f.writes).toHaveLength(1);
    await f.deliver();
    expect(f.writes).toHaveLength(1);
  }));

test("a new dispute before reservation prevents submission, even on an otherwise fresh day", () =>
  isolated(async (f) => {
    const day = readDay();
    // Two answers for one tracker generation leave no day.
    const { resetDay: _day, ...disputed } = day;
    let reads = 0;
    f.source.read = async () => (++reads === 1 ? day : disputed);
    await f.deliver();
    expect(reads).toBe(2);
    expect(f.writes).toHaveLength(0);
    f.source.read = async () => day;
    await f.deliver();
    expect(f.writes.map((w) => w.requestId)).toEqual([uuid(11)]);
  }));

test("losing service authority on the second read leaves the same reference available", () =>
  isolated(async (f) => {
    const day = readDay();
    let reads = 0;
    f.source.read = async () => {
      if (++reads === 2) f.authorize(undefined);
      return day;
    };
    await f.deliver();
    expect(f.writes).toHaveLength(0);
    f.authorize(serviceGrant);
    await f.deliver();
    expect(f.writes.map((w) => w.requestId)).toEqual([uuid(11)]);
  }));

const resetRequest = "79da7537-d251-4f19-8cc7-5f3911425444";
const eventId = `reset-day:${post}:${now}`;
const waitingNotice = (key: string): PlanNotice => ({
  key,
  kind: "renewed",
  text: `text of ${key}`,
  ring: false,
  triggeredAt: now,
  covers: null,
  trueUntil: null,
});
function principalChannel(reply: () => Response) {
  const requests: Record<string, unknown>[] = [];
  const deps: PrincipalChannelDeps = {
    readEnv: () => "fake",
    readPulumiToken: async () => null,
    readPulumiPlain: async () => null,
    now: () => now,
    fetchFn: async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      requests.push(JSON.parse(String(init?.body)));
      return reply();
    },
  };
  return { deps, requests };
}

test("the unattended notice tick retains a date-only change without a chat, grant or Claude notice", async () => {
  const db = new Database(":memory:");
  const outbox = noticeOutbox(db);
  try {
    const state = readDay();
    expect(state.resetDay?.date).toBe("2026-12-29");
    const principal = principalChannel(() =>
      Response.json({ ok: true, result: { message_id: 1 } })
    );
    const tick = createNoticesTick(
      () => ({ exited: Promise.resolve(0), send() {}, kill() {} }),
      () =>
        sendNotices(outbox, principal.deps, () => now, {
          read: async () => state,
          requestId: () => resetRequest,
        })
    );
    await tick();
    expect(outbox.resetDays?.lookup(eventId)).toMatchObject({
      requestId: resetRequest,
      reservation: null,
    });
    const changes = () => db.query("SELECT total_changes() AS count").get();
    const first = changes();
    await tick();
    expect(changes()).toEqual(first);
    expect(principal.requests).toEqual([]);
  } finally {
    outbox.close();
  }
});

test("a failure on the public read still delivers a waiting personal notice", async () => {
  const outbox = noticeOutbox(new Database(":memory:"));
  outbox.record({ notices: [], judged: ["renewed"], incomplete: false }, now - 60_000);
  outbox.record(
    { notices: [waitingNotice("personal")], judged: ["renewed"], incomplete: false },
    now
  );
  const principal = principalChannel(() => Response.json({ ok: true, result: { message_id: 1 } }));
  try {
    await expect(
      sendNotices(outbox, principal.deps, () => now, {
        read: async () => {
          throw new Error("private location");
        },
        requestId: () => resetRequest,
      })
    ).rejects.toThrow(/^Cannot reconcile reset day$/);
    expect(outbox.since(0).map((n) => n.outcome)).toEqual(["sent"]);
    expect(principal.requests).toHaveLength(1);
  } finally {
    outbox.close();
  }
});

test("a refused personal delivery cannot discard the coordinator's reference", async () => {
  const db = new Database(":memory:");
  const outbox = noticeOutbox(db);
  try {
    outbox.record({ notices: [], judged: ["renewed"], incomplete: false }, now - 60_000);
    outbox.record(
      { notices: [waitingNotice("failed")], judged: ["renewed"], incomplete: false },
      now
    );
    await expect(
      sendNotices(
        outbox,
        principalChannel(() => {
          throw Object.assign(new Error("Unable to connect"), { code: "ECONNREFUSED" });
        }).deps,
        () => now,
        {
          read: async () => readDay(),
          requestId: () => resetRequest,
        }
      )
    ).rejects.toThrow(/^Conductor notice retry: send-failed$/);
    expect(outbox.resetDays?.lookup(eventId)?.requestId).toBe(resetRequest);
    expect(outbox.since(0)[0]?.outcome).toBeNull();
  } finally {
    outbox.close();
  }
});
