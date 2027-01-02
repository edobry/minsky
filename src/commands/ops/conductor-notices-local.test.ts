/** Reopen an isolated private observation cache and its outbox as the scheduled job does. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { parseCodexPage, type CodexObservation } from "@minsky/domain/capacity/codex-observation";
import { NOTICE_OUTBOX_FILE_NAME, openNoticeOutbox } from "@minsky/domain/capacity/notice-outbox";
import { ensurePrivateFile } from "@minsky/domain/capacity/live";
import { assessResetCycle } from "@minsky/domain/capacity/reset-cycle";
import { matchResetInterval } from "@minsky/domain/capacity/reset-interval";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { createIsolatedServices } from "../../utils/test-utils/isolated-services";
import * as identity from "./codex-identity";
import { conductorLoops } from "./conductor";
import * as senders from "./conductor-notices";
import { OPS_LOCAL_DAEMON_PORT } from "./local-daemon";
import { localCache, resetBinding, writePrivateReset } from "./reset-store";

const start = Date.parse("2026-12-30T01:35:26.980Z");
const oldEnd = Date.parse("2027-01-04T23:33:53Z");
const minute = 60_000;
const account = "c5fced20-4677-4800-9ac7-255c00001234";
const other = "c5fced20-4677-4800-9ac7-255c00005678";
const requestId = "731dc76b-bc60-41c8-b468-000000000001";
type Observed = Extract<CodexObservation, { kind: "observed" }>;
function sample(index: number, credits = 2): Observed {
  const at = start + index * minute;
  return {
    kind: "observed",
    source: "codex-app-server",
    binding: resetBinding(account),
    checkedAt: at,
    observedAt: at,
    plan: "promax",
    availableResetCredits: credits,
    windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 100, resetAt: oldEnd }],
  };
}

// Only the test's invented account identifier is present. No login or provider access.
async function fixture(run: (e: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const isolated = createIsolatedServices();
  try {
    await run(await prepare(isolated.place().cwd));
  } finally {
    await isolated.stop();
  }
}
async function prepare(home: string) {
  const io = localCache();
  const state = join(io.realpath(home), "private");
  (await openNoticeOutbox(state)).close();
  const cache = { ...io, dir: state };
  const file = join(state, "auth.json");
  await ensurePrivateFile(file);
  const signIn = async (id: string) => {
    await Bun.write(file, JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: id } }));
    expect(await identity.localAccount(state)).toBe(id);
  };
  await signIn(account);
  let clock = start;
  let issued = 0;
  let deliveries = 0;
  const now = () => clock;
  const schedule = () => {
    const sender = senders.createLocalNoticeSender({
      stateDir: () => state,
      cache: () => cache,
      codexHome: () => state,
      now,
      requestId: () => (++issued === 1 ? requestId : crypto.randomUUID()),
      channel: () => ({
        readEnv: () => "fake",
        readPulumiToken: async () => null,
        readPulumiPlain: async () => null,
        now,
        fetchFn: async () => {
          deliveries++;
          throw new Error("Unexpected delivery");
        },
      }),
    });
    const job = conductorLoops(
      { port: OPS_LOCAL_DAEMON_PORT, statePath: null },
      () => JSON.stringify({ enabled: true, disabled: "client-missing" }),
      () => false,
      () => ({}),
      () => ({ exited: Promise.resolve(0), kill() {}, send() {} }),
      now,
      sender
    ).find((loop) => loop.name === "capacity-notices");
    if (!job) throw new Error("Missing capacity notice job");
    return () => job.tick({} as AppContainerInterface);
  };
  const records: Observed[] = [];
  const add = async (row: Observed) => {
    clock = row.checkedAt;
    records.push(row);
    await writePrivateReset(
      "observations",
      parseCodexPage({ index: 0, prior: null, references: [], records }),
      parseCodexPage,
      cache
    );
  };
  const saved = async () => {
    const box = await openNoticeOutbox(state);
    try {
      using db = new Database(join(state, NOTICE_OUTBOX_FILE_NAME), { readonly: true });
      const row = db
        .query<{ value: string }, []>("SELECT value FROM kept WHERE name='codex-position'")
        .get();
      if (!row) throw new Error("No durable Codex position");
      return {
        position: JSON.parse(row.value).position,
        refs: box.codex.since(0),
        issued,
        deliveries,
      };
    } finally {
      box.close();
    }
  };
  return { add, signIn, schedule, saved };
}

test("the scheduled local reader checks the signed-in owner before advancing a private position", async () => {
  await fixture(async ({ add, signIn, schedule, saved }) => {
    const tick = schedule();
    await add(sample(0));
    await tick();
    const baseline = await saved();
    expect(baseline).toEqual({
      position: { page: 0, offset: 1, observedAt: start },
      refs: [],
      issued: 0,
      deliveries: 0,
    });
    await add(sample(1, 1));
    await signIn(other);
    await expect(tick()).rejects.toThrow(/unavailable: changed$/);
    expect(await saved()).toEqual(baseline);
    await signIn(account);
    await schedule()();
    const pending = await saved();
    expect(pending).toMatchObject({
      position: { page: 0, offset: 2, observedAt: start + minute },
      issued: 1,
      deliveries: 0,
      refs: [{ requestId, personal: null, lookupOnly: false, change: { resetCountChanged: true } }],
    });
    await schedule()();
    expect(await saved()).toEqual(pending);
  });
});

const settledEnd = Date.parse("2027-01-06T01:56:05Z");
const at = (index: number) => start + index * minute;
// The intermediate signed end times and independent observations are missing.
// These invented ends exercise a moving week and cannot date the real notice.
function reconstructedRow(index: number): Observed {
  const row = sample(index);
  if (index < 14 && ![6, 8, 10, 11].includes(index)) return row;
  return {
    ...row,
    windows: [
      {
        durationMinutes: WEEK_MINUTES,
        usedPercent: 0,
        resetAt: Math.min(settledEnd, row.observedAt - 21_980 + WEEK_MINUTES * minute),
      },
    ],
  };
}

type Assessment = ReturnType<typeof assessResetCycle>;
// The historical signed readings can establish a date only. Only the second,
// fictional series has the independent observations needed to establish a period.
function assess(row: Observed, paired: boolean, prior: Assessment | null): Assessment {
  const window = row.windows[0];
  if (!window) throw new Error("Expected a weekly sample");
  const now = row.observedAt;
  const reading = {
    ...window,
    planType: row.plan,
    scope: "none",
    limitId: "codex",
    observedAt: now,
    receivedAt: row.checkedAt,
  };
  const passive = paired ? [{ ...reading, observedAt: now - 1000, receivedAt: now - 1000 }] : [];
  const deadline = at(360);
  return assessResetCycle(
    {
      now,
      binding: row.binding,
      prior,
      rows: [],
      work: null,
      applied: null,
      host: { at: now, cores: 16, loadOne: 6, idle: 53, pressure: 1, swapouts: 100 },
      offer: {
        id: "52",
        sourceUrl: "https://x.com/thsottiaux/status/52",
        status: "scheduled",
        announcedAt: at(-60),
        deadline,
        forecast: null,
        verifiedUntil: now + minute,
        checkedAt: now,
      },
      policy: { enabled: true, approved: true, until: deadline },
      meter: {
        matched: true,
        plan: row.plan,
        localPlan: row.plan,
        availableResetCredits: row.availableResetCredits,
        direct: [reading],
        passive,
      },
    },
    matchResetInterval
  );
}

const change = {
  key: `codex:${at(13)}:${at(22)}`,
  from: at(13),
  to: at(22),
  planChanged: false,
  resetCountChanged: false,
  periods: [
    {
      durationMinutes: WEEK_MINUTES,
      previousResetAt: oldEnd,
      resetAt: settledEnd,
      timing: "before-end" as const,
    },
  ],
};
for (const paired of [false, true]) {
  test.each(["continuous", "restart", "late"])(
    `reconstructed dates with ${paired ? "separate fictional corroboration" : "no corroboration"} on a %s scan`,
    async (mode) => {
      await fixture(async ({ add, schedule, saved }) => {
        let tick = schedule();
        let prior: Assessment | null = null;
        for (let i = 0; i < 33; i++) {
          const row = reconstructedRow(i);
          await add(row);
          // Both senders read identical reconstructed rows. Only the independent
          // assessment below receives fictional passive evidence in the paired case.
          const result = assess(row, paired, prior);
          const period = "currentPeriod" in result ? result.currentPeriod : null;
          if (paired && i >= 22)
            expect(period).toMatchObject({ resetAt: settledEnd, confirmedAt: at(22) });
          else expect(period ?? null).toBeNull();
          expect(result.decision.outlook.confirmation).not.toBe("observed");
          expect(result.decision.starts).toBe(0);
          prior = structuredClone(result);
          if (mode === "late" && i !== 0 && i !== 32) continue;
          await tick();
          const changed = i >= 22;
          expect(await saved()).toEqual({
            position: { page: 0, offset: i + 1, observedAt: at(i) },
            refs: changed ? [{ change, requestId, personal: null, lookupOnly: false }] : [],
            issued: changed ? 1 : 0,
            deliveries: 0,
          });
          if (mode === "restart" && i === 6) tick = schedule();
        }
        const first = await saved();
        await schedule()();
        expect(await saved()).toEqual(first);
      });
    }
  );
}
