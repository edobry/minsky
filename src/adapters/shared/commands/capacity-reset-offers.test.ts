/**
 * Tests for `capacity.reset-offers`. The store, the clock, the signed-in account and the MCP
 * transports are injected, and every page text is made up.
 */
import { describe, expect, test } from "bun:test";
import {
  USAGE_PAGE_SOURCE,
  usesBetween,
  type ResetOfferReading,
  type ResetUse,
} from "@minsky/domain/capacity/reset-offer-reading";
import type { ResetOfferStore } from "@minsky/domain/capacity/reset-offer-reading-store";
import type { McpServerTransport } from "../../../mcp/transport-locality";
import { withStoredResetOffers } from "@minsky/domain/capacity/reset-offer-assessment";
import { resetOffersFromLocal, type ResetOffersCommandDeps } from "./capacity-reset-offers";

const PRIVATE_PATH = "/a/private/path";
const A = "0123456789abcdef";
const NOW = Date.parse("2026-12-24T05:00:00Z");
const HOUR = 3_600_000;
const CLI = "cli";
const KIND = "reset-offers";

const page = (...section: string[]): string =>
  ["Usage", "This week", "37%", "Limit resets", ...section, "Usage credits"].join("\n");
const ONE = page("Fable weekly limit reset", "Expires Mar 8, 2027", "Use reset");
const NONE = page(
  "No resets right now",
  "When you get one, it shows up here with its expiry date."
);

/** Keeps readings in memory and finds uses the way the file store does. */
function memoryStore(): ResetOfferStore & { readonly readings: ResetOfferReading[] } {
  const readings: ResetOfferReading[] = [];
  const uses: ResetUse[] = [];
  const lastKnown = () => {
    const found = readings.findLast((r) => r.kind === "known");
    return found?.kind === "known" ? found : null;
  };
  return {
    readings,
    async view() {
      return { latest: readings.at(-1) ?? null, lastKnown: lastKnown(), uses: [...uses] };
    },
    async record(_binding, reading) {
      const prior = lastKnown();
      const found = reading.kind === "known" && prior !== null ? usesBetween(prior, reading) : [];
      readings.push(reading);
      uses.push(...found);
      return { outcome: "added", uses: found };
    },
  };
}

function setup(
  opts: {
    transports?: McpServerTransport[];
    signedIn?: () => Promise<string | null>;
    store?: () => ResetOfferStore;
  } = {}
) {
  const store = memoryStore();
  const clock = { now: NOW };
  const deps: ResetOffersCommandDeps = {
    env: () => ({}),
    transports: () => new Set(opts.transports ?? []),
    now: () => clock.now,
    store: opts.store ?? (() => store),
    signedInBinding: opts.signedIn ?? (async () => A),
  };
  return { store, clock, deps };
}

describe("capacity.reset-offers", () => {
  test("the page's line for no resets is stored and reported as a known zero", async () => {
    const t = setup();

    const result = await resetOffersFromLocal({ pageText: NONE }, t.deps, CLI);

    expect(result).toMatchObject({
      kind: KIND,
      accountBinding: A,
      read: { reading: { kind: "known", offers: [] }, stored: "added", newUses: [] },
      report: { status: "current", reading: { count: 0, ageMs: 0, stale: false } },
    });
    expect(t.store.readings).toEqual([
      { kind: "known", readAt: NOW, source: USAGE_PAGE_SOURCE, offers: [] },
    ]);
  });

  test("one offer and then none: the second read returns a use with the window", async () => {
    const t = setup();
    await resetOffersFromLocal({ pageText: ONE }, t.deps, CLI);
    t.clock.now = NOW + 2 * HOUR;

    const result = await resetOffersFromLocal({ pageText: NONE }, t.deps, CLI);

    const use = {
      scope: { kind: "model", model: "fable" },
      count: 1,
      cause: "used",
      after: NOW,
      before: NOW + 2 * HOUR,
    };
    expect(result).toMatchObject({ read: { newUses: [use] }, report: { uses: [use] } });
  });

  test("nothing passed: the stored reading is reported with its age, stale past the limit", async () => {
    const t = setup();
    expect(await resetOffersFromLocal({}, t.deps, CLI)).toMatchObject({
      kind: KIND,
      report: { status: "never-read", reading: null },
    });
    await resetOffersFromLocal({ pageText: ONE }, t.deps, CLI);
    t.clock.now = NOW + 7 * HOUR;

    const later = await resetOffersFromLocal({}, t.deps, CLI);

    expect(later).not.toHaveProperty("read");
    expect(later).toMatchObject({
      report: { status: "stale", reading: { ageMs: 7 * HOUR, stale: true, count: 1 } },
    });
    expect(t.store.readings).toHaveLength(1);
  });

  test("a page that could not be read is unknown with the reason, beside the earlier reading", async () => {
    const t = setup();
    await resetOffersFromLocal({ pageText: ONE }, t.deps, CLI);
    t.clock.now = NOW + HOUR;

    const result = await resetOffersFromLocal({ failure: "signed-out" }, t.deps, CLI);

    expect(result).toMatchObject({
      read: { reading: { kind: "unknown", reason: "signed-out" } },
      report: {
        status: "unknown",
        lastAttempt: { reason: "signed-out", ageMs: 0 },
        reading: { ageMs: HOUR, count: 1 },
      },
    });
  });

  test("a text without the part is stored as unknown, never as zero", async () => {
    const t = setup();
    const result = await resetOffersFromLocal({ pageText: "Usage\nThis week" }, t.deps, CLI);
    expect(result).toMatchObject({
      read: { reading: { kind: "unknown", reason: "section-missing" } },
      report: { status: "unknown", reading: null },
    });
  });

  test("a dry run reads the text and stores nothing", async () => {
    const t = setup();
    const result = await resetOffersFromLocal({ pageText: ONE, dryRun: true }, t.deps, CLI);
    expect(result).toMatchObject({
      read: { reading: { kind: "known" }, stored: "not-stored" },
      report: { status: "never-read" },
    });
    expect(t.store.readings).toEqual([]);
  });

  test("a caller this process cannot vouch for gets nothing and stores nothing", async () => {
    const refuse = () => {
      throw new Error("the store was opened for an untrusted caller");
    };
    const remote = setup({ transports: ["http"], store: refuse });
    expect(await resetOffersFromLocal({ pageText: ONE }, remote.deps, "mcp")).toMatchObject({
      kind: "unknown",
      reason: "untrusted-caller",
    });
    const stdio = setup({ transports: ["stdio"] });
    expect(await resetOffersFromLocal({ pageText: NONE }, stdio.deps, "mcp")).toMatchObject({
      kind: KIND,
    });
  });

  test("both inputs at once, or a time later than now, are refused", async () => {
    const t = setup();
    const both = { pageText: NONE, failure: "unreachable" } as const;
    expect(await resetOffersFromLocal(both, t.deps, CLI)).toMatchObject({
      reason: "invalid-request",
    });
    const ahead = { pageText: NONE, readAt: NOW + HOUR };
    expect(await resetOffersFromLocal(ahead, t.deps, CLI)).toMatchObject({
      reason: "invalid-request",
    });
    expect(t.store.readings).toEqual([]);
  });

  test("an account that cannot be named, or a store that cannot be opened, is an explicit unknown", async () => {
    const unnamed = setup({ signedIn: async () => null });
    expect(await resetOffersFromLocal({ pageText: NONE }, unnamed.deps, CLI)).toMatchObject({
      reason: "account-not-verified",
    });
    const failing = setup({
      signedIn: async () => {
        throw new Error(PRIVATE_PATH);
      },
    });
    expect(await resetOffersFromLocal({ pageText: NONE }, failing.deps, CLI)).toMatchObject({
      reason: "account-not-verified",
    });
    const broken = setup({
      store: () => {
        throw new Error(PRIVATE_PATH);
      },
    });
    const result = await resetOffersFromLocal({ pageText: NONE }, broken.deps, CLI);
    expect(result).toMatchObject({ kind: "unknown", reason: "store-unavailable" });
    expect(JSON.stringify(result)).not.toContain("/a/");
  });
});

describe("withStoredResetOffers", () => {
  const assessment = { kind: "assessment", provider: "anthropic", resets: { accountBinding: A } };

  test("a Claude assessment that names its account gets the stored reading and its age", async () => {
    const store = memoryStore();
    await store.record(A, {
      kind: "known",
      readAt: NOW - HOUR,
      source: USAGE_PAGE_SOURCE,
      offers: [],
    });
    const asked: string[] = [];
    const lookup = async (binding: string) => {
      asked.push(binding);
      return store.view(binding);
    };

    const result = await withStoredResetOffers(assessment, lookup, NOW);

    expect(asked).toEqual([A]);
    expect(result).toMatchObject({
      kind: "assessment",
      resetOffers: { status: "current", reading: { count: 0, ageMs: HOUR, stale: false } },
    });
  });

  test("without a lookup, an account or Claude, nothing is read or added", async () => {
    const never = async () => {
      throw new Error("the store was read");
    };
    expect(await withStoredResetOffers(assessment, undefined, NOW)).toBe(assessment);
    const unnamed = { kind: "assessment", provider: "anthropic" };
    expect(await withStoredResetOffers(unnamed, never, NOW)).toBe(unnamed);
    const codex = { ...assessment, provider: "openai" };
    expect(await withStoredResetOffers(codex, never, NOW)).toBe(codex);
  });

  test("a store that cannot be read is reported, and does not fail the assessment", async () => {
    const failing = async () => {
      throw new Error(PRIVATE_PATH);
    };
    expect(await withStoredResetOffers(assessment, failing, NOW)).toMatchObject({
      kind: "assessment",
      resetOffers: { status: "unavailable", reading: null },
    });
  });
});
