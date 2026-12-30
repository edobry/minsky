import { assessResetCycle } from "@minsky/domain/capacity/reset-cycle";
import { expect, test } from "bun:test";
import {
  readCodexReading,
  signedInAccount,
  safeMetadata,
  supportsFileAccount,
} from "./conductor-codex-reading";
import { parseAssessment, readingIssue } from "./web/lib/conductor";

const now = 1_800_000_000_000;
const account = "f04eed14-32e2-40f8-b0da-ef409f7d1255";
const weekly = {
  durationMinutes: 10080,
  observedAt: now - 1000,
  usedPercent: 13,
  resetAt: now + 800000,
  coherent: true,
};
const read = (rows: unknown[]) =>
  readCodexReading({
    account: async () => account,
    latest: async () => rows,
    now: () => now,
  });

test("requires an unambiguous local ChatGPT sign-in and an owner-only file", () => {
  const tokens = { account_id: account };
  expect(signedInAccount({ auth_mode: "chatgpt", tokens })).toBe(account);
  expect(signedInAccount({ auth_mode: "apikey", tokens })).toBeNull();
  expect(signedInAccount({ auth_mode: "chatgpt", tokens: { account_id: "bogus" } })).toBeNull();
  const file = { uid: 4, mode: 0o600, nlink: 1, size: 2048, isFile: () => true };
  expect(safeMetadata(file, 4)).toBe(true);
  for (const patch of [
    { uid: 5 },
    { mode: 0o644 },
    { nlink: 2 },
    { size: 1e9 },
    { isFile: () => false },
  ]) {
    expect(safeMetadata({ ...file, ...patch }, 4)).toBe(false);
  }
});

test("a dormant file cannot override another configured login store or a forced workspace", () => {
  expect(supportsFileAccount({}, account)).toBe(true);
  expect(
    supportsFileAccount(
      { cli_auth_credentials_store: "file", forced_chatgpt_workspace_id: account },
      account
    )
  ).toBe(true);
  for (const config of [
    { cli_auth_credentials_store: "keyring" },
    { cli_auth_credentials_store: "auto" },
    { forced_login_method: "api" },
    { forced_chatgpt_workspace_id: "other" },
  ]) {
    expect(supportsFileAccount(config, account)).toBe(false);
  }
});

test("does not query history without a binding or return a previous account's reading", async () => {
  let id: string | null = null;
  let calls = 0;
  const run = () =>
    readCodexReading({
      account: async () => id,
      latest: async (key) => {
        calls++;
        expect(key).toBe(account);
        id = "27c13499-e03c-4b2e-8961-65cc76fe488c";
        return [weekly];
      },
      now: () => now,
    });
  expect(await run()).toEqual({ status: "unavailable", reason: "not-signed-in" });
  expect(calls).toBe(0);
  id = account;
  expect((await run()).status).toBe("unavailable");
  expect(calls).toBe(1);
});

test("projects only reported Codex windows and drops all private metadata", async () => {
  const result = await read([{ ...weekly, privateId: account }]);
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error("missing reading");
  const text = JSON.stringify(result.reading);
  expect(text).not.toContain(account);
  const snapshot = parseAssessment(text, now);
  expect(snapshot.source).toBe("Codex");
  expect(snapshot.rows).toHaveLength(1);
  expect(snapshot.rows[0]).toMatchObject({
    left: 87,
    observedAt: weekly.observedAt,
    resetAt: weekly.resetAt,
  });
  const both = await read([weekly, { ...weekly, durationMinutes: 300 }]);
  expect(both.status === "ok" && both.reading.observations).toHaveLength(2);
});

test("re-reading an old snapshot never makes it newer or asserts a renewal", async () => {
  for (const [patch, issue] of [
    [{ observedAt: now - 141000 }, undefined],
    [{ resetAt: now - 1 }, "Check renewal"],
  ] as const) {
    const result = await read([{ ...weekly, ...patch }]);
    if (result.status !== "ok") throw new Error("missing balance");
    const row = parseAssessment(JSON.stringify(result.reading), now).rows[0];
    expect(row?.left).toBe(87);
    if (!row) throw new Error("no window");
    expect(readingIssue(row, now) ?? "comparable").toBe(issue ?? "comparable");
    expect(row.observedAt).toBe(patch && "observedAt" in patch ? patch.observedAt : now - 1000);
    expect(row.expiresAt).toBeLessThanOrEqual(now);
  }
});

test("rejects conflicting or invalid evidence and masks operational errors", async () => {
  for (const rows of [
    [weekly, weekly],
    [{ ...weekly, usedPercent: 101 }],
    [{ ...weekly, coherent: false }],
    [{ ...weekly, observedAt: now + 1 }],
    [{ ...weekly, durationMinutes: 0 }],
    [weekly, { ...weekly, durationMinutes: 300, observedAt: now - 2000 }],
  ]) {
    expect((await read(rows)).status).toBe("unavailable");
  }
  expect(await read([])).toEqual({ status: "unavailable", reason: "no-reading" });
  expect(
    await readCodexReading({
      account: async () => account,
      latest: async () => {
        throw new Error(account);
      },
      now: () => now,
    })
  ).toEqual({ status: "unavailable", reason: "unavailable" });
});

const minute = 60_000;
const offerId = "27";
const binding = new Bun.CryptoHasher("sha256").update(`openai:${account}`).digest("hex");

function schedule() {
  const meter = { ...weekly, planType: "promax", limitId: "codex", scope: "none", receivedAt: now };
  return assessResetCycle(
    {
      now,
      binding,
      prior: null,
      offer: {
        id: offerId,
        sourceUrl: `https://x.com/thsottiaux/status/${offerId}`,
        announcedAt: now - minute,
        deadline: now + 10 * minute,
        status: "scheduled",
        checkedAt: now,
        verifiedUntil: now + minute,
        forecast: null,
      },
      host: null,
      rows: [],
      policy: { approved: true, enabled: true, until: now + minute },
      work: null,
      meter: {
        direct: [meter],
        passive: [meter],
        matched: true,
        plan: "promax",
        localPlan: "promax",
        availableResetCredits: 0,
      },
      applied: null,
    },
    () => ({ status: "pending", reason: "No change." })
  );
}

function positiveOffer() {
  const record = schedule();
  record.decision = {
    ...record.decision,
    outlook: { ...record.decision.outlook, recommended: "elevated" },
  };
  const post = {
    id: offerId,
    sourceUrl: `https://x.com/thsottiaux/status/${offerId}`,
    kind: "promise",
    announcedAt: now - minute,
    firstSeenAt: now,
    updatedAt: now,
    status: "scheduled",
    zone: "PT",
    deadline: now + 10 * minute,
    supersededBy: null,
  } as const;
  const active = {
    source: "codex-resets.com" as const,
    scope: "public-codex" as const,
    confidence: "single-source" as const,
    corroboratedUntil: now + minute,
    corroboration: "agreed" as const,
    health: "ok" as const,
    reason: null,
    cursor: now,
    checkedAt: now,
    nextCheckAt: now + minute,
    lastSuccessAt: now,
    notice: post,
    archive: [],
    failures: 0,
  };
  return { record, active, post };
}

test("a later quota read must still support every displayed limit before suggesting extra work", async () => {
  const { record, active } = positiveOffer();
  const week = { ...weekly, receivedAt: now };
  const short = { ...week, durationMinutes: 300, usedPercent: 82, resetAt: now + 4 * minute };
  const pair = [week, short];
  const shortRow = passive(0, short.usedPercent, short);
  const frame = [passive(0, week.usedPercent, week), shortRow];
  const saved = { ...record, windows: pair };
  const source = {
    account: async () => account,
    latest: async () => pair,
    now: () => now,
    resetJournal: async () => saved,
    resetNotice: async () => active,
  };
  const baseline = await read(pair);
  const matching = await readCodexReading({ ...source, history: async () => frame });
  expect(matching).toMatchObject({ resetOutlook: { recommended: "elevated" } });
  const newer = frame.map((w) => ({
    ...w,
    observedAt: now,
    usedPercent: w.durationMinutes === 300 ? 100 : w.usedPercent,
  }));
  for (const evidence of [
    [...frame, ...newer],
    [...frame, { ...shortRow, observedAt: now, usedPercent: 100 }],
    frame.slice(0, 1),
    [...frame, { ...shortRow, durationMinutes: 60 }],
    frame.map((w) => (w.durationMinutes === 300 ? { ...w, usedPercent: 100 } : w)),
    null,
  ]) {
    expect(await readCodexReading({ ...source, history: async () => evidence })).toEqual(baseline);
  }
  const held = await readCodexReading({
    ...source,
    history: async () => [passive(minute, 100, short), ...frame],
  });
  expect(held).not.toHaveProperty("resetOutlook");
  expect(held).toMatchObject(baseline);
  expect(
    await readCodexReading({
      ...source,
      history: async () => {
        throw new Error("missing history");
      },
    })
  ).toEqual(baseline);
});

test("a withdrawal during the history read hides outdated acceleration but keeps balances", async () => {
  const { record, active, post } = positiveOffer();
  let changed = false;
  const fresh = { ...weekly, receivedAt: now };
  const corroborate = async () => [passive(0, fresh.usedPercent, fresh)];
  const source = {
    account: async () => account,
    latest: async () => [fresh],
    now: () => now,
    resetJournal: async () => record,
    resetNotice: async () =>
      changed
        ? {
            ...active,
            notice: { ...post, status: "cancelled" as const },
          }
        : active,
  };
  const shown = await readCodexReading({ ...source, history: corroborate });
  expect(shown).toMatchObject({ resetOutlook: { recommended: "elevated" } });
  // A matching later read isolates the notice check. Missing history alone rules out acceleration.
  const plain = await readCodexReading({
    ...source,
    history: corroborate,
    resetJournal: async () => null,
  });
  expect(await readCodexReading(source)).toEqual(await read([fresh]));
  expect(
    await readCodexReading({
      ...source,
      history: async () => {
        changed = true;
        return corroborate();
      },
    })
  ).toEqual(plain);
  expect(
    await readCodexReading({
      ...source,
      history: corroborate,
      resetNotice: async () => {
        throw new Error("unavailable");
      },
    })
  ).toEqual(plain);
});

test("the public reading stays identical when a private weekly change is corroborated", async () => {
  const { active, post } = positiveOffer();
  const renewal = now + 10080 * minute - 2 * minute;
  const row = { ...weekly, limitId: "codex", scope: "none", planType: "promax", resetAt: renewal };
  const tick = (prior: ReturnType<typeof schedule> | null, at: number, resetAt: number) => {
    const meter = { ...row, observedAt: at, receivedAt: at, resetAt };
    return assessResetCycle(
      {
        now: at,
        binding,
        prior,
        offer: {
          ...post,
          checkedAt: at,
          verifiedUntil: now + minute,
          forecast: null,
        },
        host: null,
        rows: [],
        work: null,
        applied: null,
        policy: { approved: true, enabled: true, until: post.deadline },
        meter: {
          direct: [meter],
          passive: [meter],
          matched: true,
          plan: "promax",
          localPlan: "promax",
          availableResetCredits: 0,
        },
      },
      () => ({ status: "conflict", reason: "Timing is uncertain." })
    );
  };
  const baseline = tick(null, now - 3000, weekly.resetAt);
  const pending = tick(baseline, now - 2000, renewal);
  const saved = tick(pending, row.observedAt, renewal);
  expect(saved.currentPeriod).toMatchObject({ resetAt: renewal, confirmedAt: row.observedAt });
  const source = {
    account: async () => account,
    latest: async () => [row],
    now: () => now,
    resetNotice: async () => active,
  };
  const result = await readCodexReading({ ...source, resetJournal: async () => saved });
  expect(result).toMatchObject({ status: "ok" });
  const { periodCandidate, currentPeriod, ...legacy } = saved;
  expect(periodCandidate).toBeDefined();
  expect(currentPeriod).toBeDefined();
  expect(result).toEqual(await readCodexReading({ ...source, resetJournal: async () => legacy }));
  for (const field of ["currentPeriod", "periodCandidate", "previousPeriod", binding]) {
    expect(JSON.stringify(result)).not.toContain(field);
  }
});

test("shows only the fresh signed-in week's reset outlook beside the original reading", async () => {
  const journal = schedule();
  const { active } = positiveOffer();
  const source = {
    resetNotice: async () => active,
    account: async () => account,
    latest: async () => [weekly],
    now: () => now,
    resetJournal: async () => journal,
  };
  const shown = await readCodexReading(source);
  const expected = { ...(await read([weekly])), resetOutlook: journal.decision.outlook };
  expect(shown).toEqual(expected);
  // Advice for an older announcement must disappear even without a supervisor receipt.
  const plain = await read([weekly]);
  expect(await readCodexReading({ ...source, resetNotice: async () => null })).toEqual(plain);
  expect(
    await readCodexReading({
      ...source,
      resetNotice: async () => ({
        ...active,
        notice: { ...active.notice, deadline: active.notice.deadline + minute },
      }),
    })
  ).toEqual(plain);
  expect(JSON.stringify(shown)).not.toContain(binding);
  expect(JSON.stringify(shown)).not.toContain(account);
  let owner = account;
  const changed = await readCodexReading({
    ...source,
    account: async () => owner,
    resetJournal: async () => {
      owner = "62c269e4-a95a-4002-96cd-25f18713ecfb";
      return journal;
    },
  });
  expect(changed).toEqual({ status: "unavailable", reason: "not-signed-in" });
});

test("an absent, unreadable, expired or unrelated decision leaves usable Codex limits alone", async () => {
  const record = schedule();
  const source = { account: async () => account, latest: async () => [weekly], now: () => now };
  for (const resetJournal of [
    async () => null,
    async () => {
      throw new Error(account);
    },
    async () => ({ ...record, binding: "b".repeat(64) }),
    async () => ({
      ...record,
      frames: record.frames.map((f) => ({ ...f, resetAt: weekly.resetAt + minute })),
    }),
  ]) {
    expect(await readCodexReading({ ...source, resetJournal })).toEqual(await read([weekly]));
  }
  const expired = { ...source, now: () => now + minute };
  expect(await readCodexReading({ ...expired, resetJournal: async () => record })).toEqual(
    await readCodexReading(expired)
  );
});

const hour = 60 * minute;
const currentWeek = {
  ...weekly,
  observedAt: now - 1000,
  receivedAt: now,
  usedPercent: 38,
  resetAt: now + 6 * 24 * hour,
};
function passive(ago: number, usedPercent: number, window = currentWeek) {
  const observedAt = window.observedAt - ago;
  return {
    limitId: "codex",
    scope: "none",
    durationMinutes: window.durationMinutes,
    usedPercent,
    observedAt,
    receivedAt: observedAt + 1000,
    resetAt: window.resetAt,
  };
}
const currentPassive = passive(0, 38);
const recent = [
  passive(hour, 32),
  passive(40 * minute, 36),
  passive(30 * minute, 35),
  passive(10 * minute, 37),
  currentPassive,
];
const paceSource = {
  account: async () => account,
  latest: async () => [currentWeek],
  now: () => now,
  history: async () => recent,
};
test("answers when Codex would run out from the same hour even without an announcement", async () => {
  const reply = await readCodexReading(paceSource);
  const expected = {
    ...(await read([currentWeek])),
    outlook: {
      route: "codex" as const,
      assessedAt: now,
      windows: [
        {
          durationMinutes: currentWeek.durationMinutes,
          observedAt: currentWeek.observedAt,
          resetAt: currentWeek.resetAt,
          kind: "runs-out" as const,
          runsOutAt: currentWeek.observedAt + (62 * hour) / 6,
        },
      ],
    },
  };
  expect(reply).toEqual(expected);
  expect(JSON.stringify(reply)).not.toContain(account);
});
test("a shorter shared limit is projected independently and missing history stays unknown", async () => {
  const short = { ...currentWeek, durationMinutes: 300, resetAt: now + 3 * hour, usedPercent: 80 };
  const source = { ...paceSource, latest: async () => [currentWeek, short] };
  const last = passive(0, 80, short);
  const one = await readCodexReading({ ...source, history: async () => [...recent, last] });
  expect(one).toMatchObject({
    outlook: { windows: [{ kind: "runs-out" }, { kind: "unknown", runsOutAt: null }] },
  });
  const both = await readCodexReading({
    ...source,
    history: async () => [...recent, passive(hour, 60, short), last],
  });
  expect(both).toMatchObject({
    outlook: {
      windows: [{ kind: "runs-out" }, { kind: "runs-out", runsOutAt: short.observedAt + hour }],
    },
  });
  const slow = await readCodexReading({
    ...source,
    history: async () => [...recent, passive(hour, 78, short), last],
  });
  expect(slow).toMatchObject({
    outlook: { windows: [{ kind: "runs-out" }, { kind: "on-pace", runsOutAt: null }] },
  });
});
test("old exhaustion stays binding only for the applicable period", async () => {
  const full = passive(8 * hour, 100);
  const earlier = await readCodexReading({
    ...paceSource,
    history: async () => [{ ...full, resetAt: currentWeek.resetAt - 20 * hour }, ...recent],
  });
  expect(earlier).toMatchObject({ outlook: { windows: [{ kind: "runs-out" }] } });
  const same = await readCodexReading({ ...paceSource, history: async () => [full, ...recent] });
  expect(same).toMatchObject({ outlook: { windows: [{ kind: "used-up", runsOutAt: null }] } });
});
test("timing fails independently on missing, divergent, delayed, stale and extra evidence", async () => {
  const plain = await read([currentWeek]);
  for (const history of [
    async () => null,
    async () => {
      throw Error(account);
    },
    async () => recent.slice(0, -1),
    async () => [...recent, { ...currentPassive, durationMinutes: 300 }],
    async () => [...recent, { ...currentPassive, observedAt: now }],
    async () => [...recent.slice(0, -1), { ...currentPassive, receivedAt: now - 1 }],
    async () => [...recent.slice(0, -1), { ...currentPassive, usedPercent: 37 }],
    async () => [...recent.slice(0, -1), { ...currentPassive, resetAt: now + hour }],
    async () => [...recent, currentPassive],
  ]) {
    expect(await readCodexReading({ ...paceSource, history })).toEqual(plain);
  }
  const stale = { ...paceSource, now: () => now + 3 * minute };
  expect(await readCodexReading(stale)).toEqual(
    await readCodexReading({ ...stale, history: undefined })
  );
  let owner = account;
  const switched = await readCodexReading({
    ...paceSource,
    account: async () => owner,
    history: async () => {
      owner = "";
      return recent;
    },
  });
  expect(switched).toEqual({ status: "unavailable", reason: "not-signed-in" });
});
