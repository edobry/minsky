import { describe, expect, test } from "bun:test";
import {
  parseCodexPage,
  recordCodexObservation,
  type CodexObservation,
  type CodexObservations,
  type CodexPage,
} from "./codex-observation";
import { readCodexNoticeEvidence, type CodexNoticePosition } from "./codex-notice-evidence";
import { CODEX_FRESH_MS } from "./reset-meters";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

const minute = 60_000;
const start = Date.UTC(2026, 11, 28);
const due = start + 3 * 24 * 60 * minute;
const later = due + 24 * 60 * minute;
const owner = "a".repeat(64);
const other = "b".repeat(64);
type Unavailable = Extract<
  Awaited<ReturnType<typeof readCodexNoticeEvidence>>,
  { state: "unavailable" }
>;
function denied(reason: Unavailable["reason"]): Unavailable {
  return { state: "unavailable", reason, changes: [] };
}
type Sample = Extract<CodexObservation, { kind: "observed" }>;

function sample(at: number, resetAt = due, overrides: Partial<Sample> = {}): Sample {
  return {
    kind: "observed",
    source: "codex-app-server",
    binding: owner,
    checkedAt: at,
    observedAt: at,
    plan: "pro",
    availableResetCredits: 1,
    windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 73, resetAt }],
    ...overrides,
  };
}

function history() {
  const pages = new Map<number | undefined, string>();
  const store: CodexObservations = {
    limit: 64 * 1024,
    read: async (index) => {
      const text = pages.get(index);
      return text ? parseCodexPage(JSON.parse(text)) : null;
    },
    write: async (value, index) => {
      pages.set(index, JSON.stringify(parseCodexPage(value)));
    },
  };
  const append = async (row: CodexObservation) =>
    recordCodexObservation(store, await store.read(), row);
  const head = async (): Promise<CodexPage> => {
    const value = await store.read();
    if (!value) throw new Error("Expected an observation page");
    return value;
  };
  // A page sealed before a crash forces the real writer to start its next page.
  const seal = async () => {
    const page = await head();
    await store.write(page, page.index);
  };
  const read = (now: number, after: CodexNoticePosition | null, budget = 4) =>
    readCodexNoticeEvidence({
      owner: async () => owner,
      now: () => now,
      read: store.read,
      after,
      maxPages: budget,
    });
  const baseline = async () => {
    await append(sample(start));
    const result = await read(start, null);
    if (result.state !== "baseline") throw new Error("Expected a baseline");
    return result.position;
  };
  return { append, store, pages, head, seal, read, baseline };
}

describe("Codex notice evidence", () => {
  test("keeps a transition just before rotation after the reader reopens", async () => {
    const h = history();
    const after = await h.baseline();
    const changed = start + minute;
    await h.append(sample(changed, later, { plan: "promax" }));
    await h.seal();
    const now = changed + minute;
    await h.append(sample(now, later, { plan: "promax" }));
    expect((await h.head()).index).toBe(1);
    const view = await h.read(now, after);
    expect(view.changes.map(({ from, to }) => [from, to])).toEqual([[start, changed]]);
    expect(view).toEqual({
      state: "current",
      validUntil: now + CODEX_FRESH_MS,
      position: { page: 1, offset: 1, observedAt: now },
      changes: [
        {
          key: `codex:${start}:${changed}`,
          from: start,
          to: changed,
          planChanged: true,
          resetCountChanged: false,
          periods: [
            {
              durationMinutes: WEEK_MINUTES,
              previousResetAt: due,
              resetAt: later,
              timing: "before-end",
            },
          ],
        },
      ],
    });
    expect(await h.read(now, after)).toEqual(view);
    if (view.state !== "current") throw new Error("Expected an observation");
    expect((await h.read(now, view.position)).changes).toEqual([]);
    const single = history();
    const original = await single.baseline();
    await single.append(sample(changed, later, { plan: "promax" }));
    await single.append(sample(now, later, { plan: "promax" }));
    expect((await single.read(now, original)).changes).toEqual(view.changes);
  });

  test("establishes a quiet baseline, then ignores usage and rounded renewals", async () => {
    const h = history();
    await h.append(sample(start));
    const at = start + minute;
    await h.append(sample(at, later, { plan: "promax" }));
    const base = await h.read(at, null);
    expect(base).toEqual({
      state: "baseline",
      validUntil: at + CODEX_FRESH_MS,
      position: { page: 0, offset: 2, observedAt: at },
      changes: [],
    });
    if (base.state !== "baseline") throw new Error("Expected a baseline");
    const now = at + minute;
    const shifted = later + SAME_RENEWAL_MS;
    await h.append(
      sample(now, shifted, {
        windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 0, resetAt: shifted }],
        plan: "promax",
      })
    );
    const quiet = await h.read(now, base.position);
    expect(quiet).toEqual({
      state: "current",
      validUntil: now + CODEX_FRESH_MS,
      position: { page: 0, offset: 3, observedAt: now },
      changes: [],
    });
  });

  test("separates a due renewal from a correction without assigning a cause", async () => {
    const h = history();
    const after = await h.baseline();
    await h.append(sample(due, later));
    const now = due + minute;
    const corrected = later - SAME_RENEWAL_MS - 1;
    await h.append(sample(now, corrected));
    const facts = await h.read(now, after);
    expect(facts.changes.map((change) => change.periods)).toEqual([
      [
        {
          durationMinutes: WEEK_MINUTES,
          previousResetAt: due,
          resetAt: later,
          timing: "at-or-after-end",
        },
      ],
      [
        {
          durationMinutes: WEEK_MINUTES,
          previousResetAt: later,
          resetAt: corrected,
          timing: "correction",
        },
      ],
    ]);
  });

  test("keeps independent sparse evidence through multiple rotations and a transient outage", async () => {
    const h = history();
    const short = { durationMinutes: 300, resetAt: start + 30 * minute, usedPercent: 37 };
    const both = [...sample(start).windows, short];
    await h.append(sample(start, due, { windows: both }));
    const sparse = start + minute;
    await h.append(sample(sparse, due, { plan: null }));
    const base = await h.read(sparse, null);
    if (base.state !== "baseline") throw new Error("Expected a baseline");
    await h.seal();
    await h.append({
      kind: "unavailable",
      binding: owner,
      reason: "client",
      checkedAt: sparse + minute,
    });
    await h.seal();
    const now = sparse + 2 * minute;
    const shifted = short.resetAt + 10 * minute;
    await h.append(
      sample(now, due, {
        windows: [...sample(now).windows, { ...short, resetAt: shifted }],
        plan: "promax",
        availableResetCredits: 0,
      })
    );
    expect((await h.read(now, base.position, 3)).changes).toEqual([
      {
        from: start,
        to: now,
        key: `codex:${start}:${now}`,
        planChanged: true,
        resetCountChanged: false,
        periods: [
          {
            durationMinutes: short.durationMinutes,
            previousResetAt: short.resetAt,
            resetAt: shifted,
            timing: "before-end",
          },
        ],
      },
      {
        from: sparse,
        to: now,
        key: `codex:${sparse}:${now}`,
        planChanged: false,
        resetCountChanged: true,
        periods: [],
      },
    ]);
    expect(await h.read(now, base.position, 2)).toEqual(denied("budget"));
  });

  test("an intervening account change breaks continuity even after switching back", async () => {
    const h = history();
    const after = await h.baseline();
    await h.append(sample(start + minute, due, { binding: other }));
    await h.seal();
    await h.append(sample(start + 2 * minute, later));
    // Updating test expectation: a healthy same-owner head after an intervening
    // account change is a recoverable history gap, not a permanent `changed` stop.
    // Old: denied("changed"). New: denied("history").
    expect(await h.read(start + 2 * minute, after)).toEqual(denied("history"));
  });

  test("requires the same current owner before and after loading evidence", async () => {
    const h = history();
    const after = await h.baseline();
    let active: string | null = null;
    const input = {
      read: async () => {
        active = other;
        return h.head();
      },
      owner: async () => active,
      after,
      now: () => start,
      maxPages: 1,
    };
    expect(await readCodexNoticeEvidence(input)).toEqual(denied("account"));
    active = owner;
    expect(await readCodexNoticeEvidence(input)).toEqual(denied("changed"));
    expect(await readCodexNoticeEvidence(input)).toEqual(denied("changed"));
  });

  test("reports missing, stale, future and conflicting evidence separately", async () => {
    const h = history();
    expect(await h.read(start, null)).toEqual(denied("missing"));
    const after = await h.baseline();
    expect(await h.read(start - 1, after)).toEqual(denied("clock"));
    expect(await h.read(start + CODEX_FRESH_MS, after)).toEqual(denied("stale"));
    await h.append(sample(start, later));
    expect(await h.read(start, after)).toEqual(denied("conflict"));
    await h.append(sample(start + minute, later));
    // Updating test expectation: a later healthy head reports the unread conflict
    // as a recoverable history gap. Old: denied("conflict"). New: denied("history").
    expect(await h.read(start + minute, after)).toEqual(denied("history"));
  });

  test("never advances through a truncated, altered or missing archive", async () => {
    const h = history();
    const after = await h.baseline();
    await h.seal();
    const now = start + minute;
    await h.append(sample(now, later));
    const archived = await h.store.read(0);
    if (!archived) throw new Error("Expected a sealed page");
    for (const bad of [
      { offset: 0 },
      { offset: 2 },
      { page: -1 },
      { page: 2 },
      { observedAt: now },
    ]) {
      expect(await h.read(now, { ...after, ...bad })).toEqual(denied("gap"));
    }
    await h.store.write({ ...archived, records: [sample(start, later)] }, 0);
    expect(await h.read(now, after)).toEqual(denied("gap"));
    h.pages.set(0, "private unreadable data");
    expect(await h.read(now, after)).toEqual(denied("unreadable"));
    h.pages.delete(0);
    expect(await h.read(now, after)).toEqual(denied("gap"));
  });

  test("respects the reader budget before requesting any archived page", async () => {
    const h = history();
    const after = await h.baseline();
    await h.seal();
    await h.append(sample(start + minute, later));
    let reads = 0;
    const input = {
      read: async (index?: number) => {
        reads++;
        return h.store.read(index);
      },
      after,
      owner: async () => owner,
      now: () => start + minute,
    };
    expect(await readCodexNoticeEvidence({ ...input, maxPages: 0 })).toEqual(denied("budget"));
    expect(reads).toBe(0);
    expect(await readCodexNoticeEvidence({ ...input, maxPages: 1 })).toEqual(denied("budget"));
    expect(reads).toBe(1);
  });

  test("distinguishes an absent sign-in from a verified change and a failed client read", async () => {
    for (const reason of ["account", "changed", "client"] as const) {
      const h = history();
      const after = await h.baseline();
      const now = start + minute;
      const binding = reason === "client" ? owner : null;
      await h.append({ kind: "unavailable", reason, checkedAt: now, binding });
      expect(await h.read(now, after)).toEqual(denied(reason));
    }
  });

  test("keeps the original sign-in gap when the same owner returns", async () => {
    for (const reason of ["account", "changed"] as const) {
      for (const rotate of [false, true]) {
        const h = history();
        const after = await h.baseline();
        const gap = start + minute;
        await h.append({ kind: "unavailable", reason, checkedAt: gap, binding: null });
        expect(await h.read(gap, after)).toEqual(denied(reason));
        if (rotate) await h.seal();
        const recovered = gap + minute;
        await h.append(sample(recovered, later));
        // Updating test expectation: once the head is healthy again, the unread
        // sign-in gap is recoverable. Old: denied(reason). New: denied("history").
        expect(await h.read(recovered, after)).toEqual(denied("history"));
      }
    }
  });

  test("a historical stale, conflict or invalid row behind a healthy head is a history gap", async () => {
    for (const reason of ["stale", "conflict", "invalid"] as const) {
      const h = history();
      const after = await h.baseline();
      const gap = start + minute;
      await h.append({ kind: "unavailable", reason, checkedAt: gap, binding: owner });
      expect(await h.read(gap, after)).toEqual(denied(reason));
      const recovered = gap + minute;
      await h.append(sample(recovered, later));
      expect(await h.read(recovered, after)).toEqual(denied("history"));
    }
  });

  test("rejects an impossible comparison carried into the very first page", async () => {
    const h = history();
    await h.baseline();
    const head = await h.head();
    await h.store.write({ ...head, prior: sample(start - minute, later) });
    expect(await h.read(start, null)).toEqual(denied("gap"));
  });

  test("rejects a carried field that disagrees with the last archive", async () => {
    const h = history();
    const after = await h.baseline();
    const second = start + minute;
    await h.append(sample(second, due, { plan: null }));
    await h.seal();
    const now = second + minute;
    await h.append(sample(now, due, { plan: "promax" }));
    const head = await h.head();
    await h.store.write({ ...head, references: [{ field: "plan", at: start, value: "promax" }] });
    expect(await h.read(now, after)).toEqual(denied("gap"));
  });
});

test("the scheduled position alone protects the baseline across a page rotation", async () => {
  const original = history();
  await original.append(sample(start));
  const options = { owner: async () => owner, maxPages: 2, weeklyAfter: null };
  const initial = await readCodexNoticeEvidence({
    ...options,
    read: original.store.read,
    after: null,
    now: () => start,
  });
  if (initial.state !== "baseline") throw new Error("Expected a scheduled baseline");
  const restored = history();
  await restored.append(sample(start, later));
  const resume = async (h: ReturnType<typeof history>) => {
    await h.seal();
    await h.append(sample(start + minute));
    await h.append(sample(start + 2 * minute));
    return readCodexNoticeEvidence({
      ...options,
      read: h.store.read,
      after: initial.position,
      now: () => start + 2 * minute,
    });
  };
  expect(await resume(restored)).toEqual(denied("gap"));
  expect(await resume(original)).toMatchObject({ state: "current", changes: [] });
});

test("a saved weekly end must still exist in the same owner's history after reopening", async () => {
  for (const rotate of [false, true]) {
    const h = history();
    const rebuilt = history();
    const baseline = await h.baseline();
    await rebuilt.append(sample(start, later));
    const input = { owner: async () => owner, maxPages: 2 };
    let position = baseline;
    let weeklyAfter: CodexNoticePosition | null = null;
    for (let i = 1; i <= 4; i++) {
      const at = start + i * minute;
      const end = i < 3 ? later + i * minute : later;
      for (const source of [h, rebuilt]) {
        if (rotate) await source.seal();
        await source.append(sample(at, source === h ? end : later));
      }
      const resume = { ...input, now: () => at, after: position, weeklyAfter };
      const reads: (number | undefined)[] = [];
      const scan = await readCodexNoticeEvidence({
        ...resume,
        read: (index) => {
          reads.push(index);
          return h.store.read(index);
        },
      });
      if (scan.state !== "current") throw new Error("Lost the original history");
      if (i === 4) {
        expect(scan.changes).toMatchObject([{ from: start, to: at }]);
        expect(reads.length).toBeLessThanOrEqual(rotate ? 3 : 1);
        expect(await readCodexNoticeEvidence({ ...resume, read: rebuilt.store.read })).toEqual(
          denied("gap")
        );
      }
      position = scan.position;
      weeklyAfter = scan.weeklyAfter ?? null;
    }
  }
});

test("a saved weekly basis needs only the consumed row and genuinely unread pages", async () => {
  const h = history();
  const baseline = await h.baseline();
  const input = { owner: async () => owner, read: h.store.read, maxPages: 2 };
  await h.seal();
  await h.append(sample(start + minute, later));
  const first = await readCodexNoticeEvidence({
    ...input,
    now: () => start + minute,
    after: baseline,
    weeklyAfter: null,
  });
  if (first.state !== "current" || !first.weeklyAfter) throw new Error("Missing settled week");
  await h.seal();
  await h.append(sample(start + 2 * minute, later));
  const resume = {
    ...input,
    after: first.position,
    weeklyAfter: first.weeklyAfter,
    now: () => start + 2 * minute,
  };
  // The old position-only format still needs the old page, so it must honor the limit.
  expect(await readCodexNoticeEvidence({ ...resume, weeklyAfter: baseline })).toEqual(
    denied("budget")
  );
  const current = await readCodexNoticeEvidence(resume);
  expect(current).toMatchObject({
    state: "current",
    changes: [{ from: start, to: start + 2 * minute, periods: [{ previousResetAt: due }] }],
  });
  await h.seal();
  await h.append(sample(start + 3 * minute, later));
  expect(await readCodexNoticeEvidence({ ...resume, now: () => start + 3 * minute })).toEqual(
    denied("budget")
  );
});

test("the first weekly sample must still be fresh at the confirming check on delayed and incremental scans", async () => {
  for (const incremental of [false, true]) {
    for (const offset of [-1, 0, 10_000]) {
      const h = history();
      const initial = await h.baseline();
      const t = start + minute;
      const read = (
        now: number,
        after: CodexNoticePosition,
        weeklyAfter: CodexNoticePosition | null
      ) =>
        readCodexNoticeEvidence({
          owner: async () => owner,
          now: () => now,
          read: h.store.read,
          after,
          weeklyAfter,
          maxPages: 4,
        });
      await h.append(sample(t, later));
      const one = incremental ? await read(t, initial, null) : null;
      if (one && one.state !== "current") throw new Error("missing first observation");
      const checkedAt = t + CODEX_FRESH_MS + offset;
      await h.append(sample(t + minute, later, { checkedAt }));
      const second = await read(checkedAt, one?.position ?? initial, one?.weeklyAfter ?? null);
      if (second.state !== "current") throw new Error("missing second observation");
      expect(second.changes).toHaveLength(offset < 0 ? 1 : 0);
      if (offset >= 0) {
        const next = checkedAt + 1;
        await h.append(sample(next, later));
        const final = await read(next, second.position, second.weeklyAfter ?? null);
        expect(final.changes).toHaveLength(1);
      }
    }
  }
});

async function readWeeklyPair(first: Sample, second: Sample, incremental: boolean) {
  const h = history();
  const initial = await h.baseline();
  const read = (now: number, after: CodexNoticePosition, weeklyAfter: CodexNoticePosition | null) =>
    readCodexNoticeEvidence({
      owner: async () => owner,
      now: () => now,
      read: h.store.read,
      after,
      weeklyAfter,
      maxPages: 4,
    });
  await h.append(first);
  const one = incremental ? await read(first.checkedAt, initial, null) : null;
  if (one && one.state !== "current") throw new Error("missing first observation");
  await h.append(second);
  const view = await read(second.checkedAt, one?.position ?? initial, one?.weeklyAfter ?? null);
  if (view.state !== "current") throw new Error("missing second observation");
  return view.changes.flatMap(({ to, periods }) =>
    periods.filter((p) => p.durationMinutes === WEEK_MINUTES).map((p) => ({ to, timing: p.timing }))
  );
}

test("a weekly candidate expires at its earliest window boundary on both scan paths", async () => {
  const t = start + minute;
  const short = { durationMinutes: 300, resetAt: t + minute, usedPercent: 87 };
  const first = sample(t, later, { windows: [short, ...sample(t, later).windows] });
  for (const incremental of [false, true]) {
    for (const offset of [-1, 0, 1]) {
      const at = short.resetAt + offset;
      const current = offset < 0 ? short : { ...short, resetAt: short.resetAt + 300 * minute };
      const second = sample(at, later, { windows: [current, ...sample(at, later).windows] });
      expect(await readWeeklyPair(first, second, incremental)).toEqual(
        offset < 0 ? [{ to: at, timing: "before-end" }] : []
      );
    }
  }
});

test("a corroborated week uses its first observation for timing and its second for the cursor", async () => {
  const to = due + minute;
  for (const incremental of [false, true]) {
    for (const offset of [-1, 0, 1]) {
      const weekly = await readWeeklyPair(
        sample(due + offset, later),
        sample(to, later),
        incremental
      );
      expect(weekly).toEqual([{ to, timing: offset < 0 ? "before-end" : "at-or-after-end" }]);
    }
  }
});
