import { expect, test } from "bun:test";
import { parseCodexPage } from "./codex-observation";
import { readStoredAccounts } from "./service-pace-inputs";
import { checksForClaude, checksForCodex } from "./service-pace-sources";
import { SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";

const claude = "b".repeat(16);
const codex = "a".repeat(64);
const now = Date.UTC(2026, 11, 29, 7);
const resetAt = now + 6 * 86_400_000;
const observed = parseCodexPage({
  index: 0,
  prior: null,
  references: [],
  records: [
    {
      kind: "observed",
      binding: codex,
      checkedAt: now,
      observedAt: now,
      plan: "promax",
      source: "codex-app-server",
      availableResetCredits: 0,
      windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 0, resetAt }],
    },
  ],
});

const readers = {
  claudeOwner: async () => claude,
  codexOwner: async () => codex,
  observations: async () => observed,
  plans: async () => [],
};

test("one account can switch while the other provider keeps a verified weekly zero", async () => {
  let active = claude;
  const result = await readStoredAccounts({
    ...readers,
    claudeOwner: async () => active,
    plans: async (subject) => {
      expect(subject).toBe(claude);
      active = "c".repeat(16);
      return [];
    },
  });
  expect(result.claude).toBeNull();
  if (!result.codex) throw new Error("missing unaffected Codex observation");
  const checks = checksForCodex({ ...result.codex, now });
  expect(checks).toHaveLength(1);
  expect(checks[0]?.reading?.usedPercent).toBe(0);
  expect(checks[0]?.allowance.durationMinutes).toBe(WEEK_MINUTES);
});

test("a missing plan cannot be read as no reservations and a changed Codex account cannot borrow a prior reading", async () => {
  let active = codex;
  const result = await readStoredAccounts({
    ...readers,
    codexOwner: async () => active,
    observations: async () => {
      active = "e".repeat(64);
      return observed;
    },
    plans: async () => {
      throw new Error("private test detail");
    },
  });
  expect(result.codex).toBeNull();
  if (!result.claude) throw new Error("missing Claude identity");
  expect(result.claude.plans).toBeNull();
  const checks = checksForClaude({
    ...result.claude,
    now,
    readings: [
      {
        limitId: "claude",
        scope: SHARED_SCOPE,
        durationMinutes: WEEK_MINUTES,
        observedAt: now,
        receivedAt: now,
        usedPercent: 0,
        resetAt,
      },
    ],
  });
  expect(checks[0]?.holds).toContain("plan-unavailable");
  expect(JSON.stringify(result)).not.toContain("private test detail");
});

test("the reader skips both private stores on absent or invalid owner proof", async () => {
  let reads = 0;
  const result = await readStoredAccounts({
    claudeOwner: async () => "model",
    codexOwner: async () => null,
    observations: async () => {
      reads++;
      return observed;
    },
    plans: async () => {
      reads++;
      return [];
    },
  });
  expect(result).toEqual({ claude: null, codex: null });
  expect(reads).toBe(0);
});

test("a failed Codex cache does not swallow a good independently checked Claude plan history", async () => {
  const result = await readStoredAccounts({
    ...readers,
    observations: async () => {
      throw new Error("unavailable cache");
    },
  });
  expect(result.codex).toBeNull();
  expect(result.claude).toEqual({ owner: claude, plans: [] });
});

test("promotion history belongs to the rechecked owner and failure is distinct from no terms", async () => {
  let active = claude;
  const sources = {
    ...readers,
    claudeOwner: async () => active,
    promotions: async (owner: string) => {
      expect(owner).toBe(claude);
      active = "c".repeat(16);
      return [];
    },
  };
  expect((await readStoredAccounts(sources)).claude).toBeNull();
  active = claude;
  const failed = await readStoredAccounts({
    ...sources,
    promotions: async () => {
      throw new Error("private history");
    },
  });
  expect(failed.claude?.promotionEvents).toBeNull();
  expect(failed.codex?.owner).toBe(codex);
  expect(
    (await readStoredAccounts({ ...sources, promotions: async () => [] })).claude?.promotionEvents
  ).toEqual([]);
});

test("an owner change during an indexed read cannot publish a cursor for the replacement account", async () => {
  let active = claude;
  const saved: string[] = [];
  const result = await readStoredAccounts(
    {
      ...readers,
      claudeOwner: async () => active,
      promotions: async (_owner, index) => {
        index?.save("unverified");
        active = "c".repeat(16);
        return [];
      },
    },
    { now, load: () => undefined, save: (value) => saved.push(value) }
  );
  expect(result.claude).toBeNull();
  expect(result.codex?.owner).toBe(codex);
  expect(saved).toEqual([]);
});
