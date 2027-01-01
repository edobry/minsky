import { describe, expect, test } from "bun:test";
import {
  codexObservationView,
  parseCodexPage,
  type CodexPage,
} from "@minsky/domain/capacity/codex-observation";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { resetBinding } from "../src/commands/ops/reset-store";
import { privateInputs } from "./assess-codex-reset";
import { runPrivateAssessment, type ResetInputs } from "./reset-assessment";

const minute = 60_000;
const start = Date.UTC(2026, 11, 28);
const end = start + 3 * 24 * 60 * minute;
const other = end + 12 * 60 * minute;
const owner = "synthetic-a";

function quota(at: number, resetAt = end, durationMinutes = WEEK_MINUTES) {
  return {
    observedAt: at,
    receivedAt: at,
    limitId: "codex",
    scope: "none",
    durationMinutes,
    resetAt,
    usedPercent: resetAt === other ? 0 : 82,
  };
}

function harness(limit = 64 * 1024) {
  const pages = new Map<number | undefined, string>();
  const current = () => {
    const raw = pages.get(undefined);
    if (!raw) throw new Error("Missing private observation");
    return parseCodexPage(JSON.parse(raw));
  };
  const direct = (at: number) => ({
    matched: true,
    plan: "pro",
    localPlan: "pro",
    direct: [quota(at)],
    availableResetCredits: 0,
  });
  const tick = (at: number, overrides: Partial<ResetInputs> = {}) =>
    runPrivateAssessment("1", [], {
      now: () => at,
      owner: async () => owner,
      direct: async () => direct(at),
      source: async () => null,
      previous: async () => null,
      passive: async () => null,
      host: async () => null,
      match: () => ({ status: "pending", reason: "No event" }),
      save: async () => {
        throw new Error("An ordinary sample is not a pace decision");
      },
      observations: {
        limit,
        read: async (index) => {
          const raw = pages.get(index);
          return raw ? parseCodexPage(JSON.parse(raw)) : null;
        },
        write: async (page: CodexPage, index) => {
          pages.set(index, JSON.stringify(parseCodexPage(page)));
        },
      },
      ...overrides,
    });
  return { tick, current, pages, direct };
}

describe("Codex subscription observations", () => {
  test("the installed child wires the private observation reader and writer", () => {
    const inputs = privateInputs();
    expect(typeof inputs.observations?.read).toBe("function");
    expect(typeof inputs.observations?.write).toBe("function");
  });

  test("neither an unavailable client nor a sign-in change reuses the previous balance", async () => {
    const { tick, current } = harness();
    expect(await tick(start)).toBe(0);
    let checks = 0;
    await tick(start + minute, { owner: async () => (++checks === 1 ? owner : "synthetic-b") });
    await tick(start + 2 * minute, {
      direct: async () => {
        throw new Error("private diagnostic");
      },
    });
    await tick(start + 3 * minute, { owner: async () => null });
    expect(current().records).toEqual([
      expect.objectContaining({ kind: "observed", binding: resetBinding(owner) }),
      { kind: "unavailable", checkedAt: start + minute, reason: "changed", binding: null },
      {
        kind: "unavailable",
        checkedAt: start + 2 * minute,
        reason: "client",
        binding: resetBinding(owner),
      },
      { kind: "unavailable", checkedAt: start + 3 * minute, reason: "account", binding: null },
    ]);
    expect(JSON.stringify(current())).not.toMatch(/synthetic|private diagnostic/);
  });

  test("a broken notice cache cannot prevent a verified live observation", async () => {
    const { tick, current } = harness();
    expect(
      await tick(start, {
        source: async () => {
          throw new Error("unreadable");
        },
      })
    ).toBe(1);
    expect(current().records).toMatchObject([{ kind: "observed", observedAt: start }]);
  });

  test("retains full pages on restart and never drops a period at a page boundary", async () => {
    const limit = 1200;
    const { tick, current, pages } = harness(limit);
    for (let i = 0; i < 12; i++) expect(await tick(start + i * minute)).toBe(0);
    expect(current().index).toBeGreaterThan(0);
    const saved: number[] = [];
    for (let i = 0; i <= current().index; i++) {
      const raw = pages.get(i === current().index ? undefined : i);
      if (!raw) throw new Error("Missing archived page");
      expect(raw.length).toBeLessThanOrEqual(limit);
      const page = parseCodexPage(JSON.parse(raw));
      expect(page.index).toBe(i);
      saved.push(...page.records.map((r) => r.checkedAt));
    }
    expect(saved).toEqual(Array.from({ length: 12 }, (_, i) => start + minute * i));
  });

  test("distinguishes invalid, contradictory and old readings from a real zero", async () => {
    const { tick, current, direct } = harness();
    const changes = [
      { matched: false },
      { localPlan: "plus" },
      // Keep both duplicates fresh so only their repeated duration invalidates the reading.
      { direct: [quota(start + 2 * minute), quota(start + 2 * minute)] },
      { direct: [quota(start)] },
      { direct: [quota(start + 10 * minute)] },
    ];
    for (const [i, patch] of changes.entries()) {
      const at = start + minute * i;
      await tick(at, { direct: async () => ({ ...direct(at), ...patch }) });
    }
    expect(current().records.map((r) => r.kind === "unavailable" && r.reason)).toEqual([
      "changed",
      "conflict",
      "invalid",
      "stale",
      "invalid",
    ]);
  });

  test("an exact replay is harmless and conflicting samples cannot replace the earlier value", async () => {
    const { tick, current, direct } = harness();
    await tick(start);
    await tick(start);
    expect(current().records).toHaveLength(1);
    await tick(start, {
      direct: async () => ({ ...direct(start), direct: [quota(start, other)] }),
    });
    expect(current().records).toMatchObject([
      { kind: "observed", windows: [{ resetAt: end }] },
      { kind: "unavailable", reason: "conflict" },
    ]);
  });

  test("the private reader rejects untrusted fields and impossible persisted windows", async () => {
    const { current, tick } = harness();
    await tick(start);
    const page = current();
    const sample = page.records[0];
    if (sample?.kind !== "observed") throw new Error("Missing live observation");
    const first = sample.windows[0];
    for (const change of [
      { diagnostic: "private" },
      { source: "chat" },
      { plan: "unknown plan" },
      { observedAt: start + minute },
      { windows: [first, first] },
      { windows: [{ ...first, resetAt: start - minute }] },
      { windows: [{ ...first, durationMinutes: 300 }] },
    ]) {
      expect(() => parseCodexPage({ ...page, records: [{ ...sample, ...change }] })).toThrow(
        "Invalid Codex observations"
      );
    }
  });

  test("an interrupted rotation cannot fork the sealed history when a smaller sample follows", async () => {
    const { tick, current, pages } = harness(1200);
    expect(await tick(start)).toBe(0);
    const old = current();
    // Simulate a stop after the archive rename and before the new head was installed.
    pages.set(old.index, JSON.stringify(old));
    expect(await tick(start + minute, { direct: async () => null })).toBe(0);
    expect(current().index).toBe(old.index + 1);
    const baseline = old.records[0];
    if (baseline?.kind !== "observed") throw new Error("Missing baseline");
    expect(current().prior).toEqual(baseline);
    expect(current().records).toHaveLength(1);
    expect(pages.get(old.index)).toBe(JSON.stringify(old));
  });

  test("a conflicting archive or a backwards clock cannot rewrite earlier evidence", async () => {
    const { tick, current, pages } = harness();
    expect(await tick(start)).toBe(0);
    const old = current();
    expect(await tick(start - minute)).toBe(1);
    expect(current()).toEqual(old);
    pages.set(0, JSON.stringify({ ...old, index: 1 }));
    expect(await tick(start + minute)).toBe(1);
    expect(current()).toEqual(old);
  });

  test("reports one dated plan and week change across restart, with no invented cause", async () => {
    const { tick, current, direct } = harness();
    await tick(start);
    for (const at of [start + minute, start + 2 * minute]) {
      await tick(at, {
        direct: async () => ({
          ...direct(at),
          plan: "promax",
          localPlan: "promax",
          availableResetCredits: 2,
          direct: [quota(at, other)],
        }),
      });
    }
    const reading = codexObservationView(current(), resetBinding(owner), start + 2 * minute);
    expect(reading.changes).toEqual([
      {
        from: start,
        to: start + minute,
        planChanged: true,
        resetCountChanged: true,
        periods: [{ durationMinutes: WEEK_MINUTES, previousResetAt: end, resetAt: other }],
      },
    ]);
    expect(reading.ageMs).toBe(0);
    expect(reading.reason).toBeNull();
    expect(reading.current?.windows).toEqual([
      { durationMinutes: WEEK_MINUTES, usedPercent: 0, resetAt: other },
    ]);
    expect(JSON.stringify(reading)).not.toContain(resetBinding(owner));
  });

  test("an unknown tier or count is not a downgrade and sign-in breaks comparisons", async () => {
    const { tick, current, direct } = harness();
    await tick(start);
    const at = start + minute;
    await tick(at, {
      direct: async () => ({
        ...direct(at),
        plan: null,
        localPlan: null,
        availableResetCredits: null,
        direct: [quota(at), quota(at, at + minute, 300)],
      }),
    });
    const before = codexObservationView(current(), resetBinding(owner), at);
    expect(before.changes).toEqual([]);
    expect(before.current).toMatchObject({ plan: null, availableResetCredits: null });
    expect(before.current?.windows.map((w) => w.durationMinutes)).toEqual([WEEK_MINUTES, 300]);
    await tick(at + minute, {
      owner: async () => "synthetic-b",
      direct: async () => ({ ...direct(at + minute), direct: [quota(at + minute, other)] }),
    });
    const old = codexObservationView(current(), resetBinding(owner), at + minute);
    expect(old.current).toBeNull();
    expect(old.ageMs).toBeNull();
    expect(old.changes).toEqual([]);
    expect(
      codexObservationView(current(), resetBinding("synthetic-b"), at + minute).changes
    ).toEqual([]);
  });

  test("shows the age of a failed or stale read without offering a balance", async () => {
    const { tick, current } = harness();
    await tick(start);
    const view = (at: number) => codexObservationView(current(), resetBinding(owner), at);
    expect(view(start + 2 * minute)).toMatchObject({
      current: null,
      ageMs: 2 * minute,
      reason: "stale",
    });
    await tick(start + 3 * minute, { direct: async () => null });
    expect(view(start + 4 * minute)).toMatchObject({
      current: null,
      ageMs: 4 * minute,
      reason: "client",
    });
    expect(view(start - minute).current).toBeNull();
  });

  test("compares each field to its own last evidence through missing values and rotation", async () => {
    for (const limit of [1500, 64 * 1024]) {
      const { tick, current, direct } = harness(limit);
      for (let i = 0; i < 10; i++) {
        const at = start + i * minute;
        const plan = i < 2 ? "pro" : i === 9 ? "promax" : null;
        const windows = [quota(at)];
        if (i === 0 || i === 9) windows.push(quota(at, start + (10 + i) * minute, 300));
        expect(
          await tick(at, {
            direct: async () => ({
              ...direct(at),
              plan,
              localPlan: plan,
              direct: windows,
              availableResetCredits: i < 3 ? 0 : i === 9 ? 1 : null,
            }),
          })
        ).toBe(0);
        if (i === 8) {
          const view = codexObservationView(current(), resetBinding(owner), at);
          expect(view.current).toMatchObject({ plan: null, availableResetCredits: null });
          expect(view.current?.windows).toHaveLength(1);
          expect(view.changes).toEqual([]);
        }
      }
      const to = start + 9 * minute;
      const view = codexObservationView(current(), resetBinding(owner), to);
      if (limit === 1500) expect(current().index).toBeGreaterThan(0);
      expect(view.changes).toEqual([
        {
          from: start,
          to,
          planChanged: false,
          resetCountChanged: false,
          periods: [
            {
              durationMinutes: 300,
              previousResetAt: start + 10 * minute,
              resetAt: start + 19 * minute,
            },
          ],
        },
        { from: start + minute, to, planChanged: true, resetCountChanged: false, periods: [] },
        { from: start + 2 * minute, to, planChanged: false, resetCountChanged: true, periods: [] },
      ]);
    }
  });

  test("a carried field cannot contradict or replace a known value on the preceding page", async () => {
    const { tick, current } = harness(1500);
    for (let n = 0; n < 7; n++) expect(await tick(start + n * minute)).toBe(0);
    const page = current();
    const prior = page.prior;
    if (!prior) throw new Error("Expected a rotated page");
    for (const field of [
      { field: "plan", at: prior.observedAt, value: "promax" },
      { field: "credits", at: prior.observedAt - minute, value: 1 },
      { field: "period", at: prior.observedAt, durationMinutes: WEEK_MINUTES, value: other },
    ]) {
      expect(() => parseCodexPage({ ...page, references: [field] })).toThrow(
        "Invalid Codex observations"
      );
    }
  });
});
