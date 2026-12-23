/**
 * Noticing a usage boost from Claude Code's cached notice (mt#5799).
 *
 * Every state file here is made up. Each case starts from the file's text, so the bounded scan
 * and the pure decision are exercised together, and every instant is injected.
 */
import { describe, expect, test } from "bun:test";
import { CapacitySourceError } from "./collector";
import { readClaudeNoticeLive, signedInClaudeBinding } from "./live";
import { scanClaudeConfig, scanClaudePromotionNotice, type LocalFs } from "./local-sources";
import { detectPromotionNotice, type PromotionNotice } from "./promotion-notice";
import {
  accountBindingFor,
  foldPromotions,
  isolationWindows,
  planPromotionChange,
  promotionChangeSchema,
  promotionRecordSchema,
  type PromotionEntry,
  type PromotionEvent,
} from "./promotions";

const HOUR = 3_600_000;
const START = "2026-12-21T19:00:00Z";
const END = "2027-01-04T00:00:00Z";
const NOW = Date.parse("2026-12-22T16:00:00Z");
const CACHED_AT = NOW - 5 * 60_000;
const DECEMBER = "Up to 2x usage until Jan 3, 4pm PT";
const AUGUST = "+50% weekly limits promo through Aug 31";
const BOOST_ID = "claude-boost-2026-12-21";
const HAND_ID = "ultra-boost-2026-12";
const LIST_KEY = "tengu_rate_limit_promo_notices";
const IDENTITY = {
  oauthAccount: { accountUuid: "account-1", emailAddress: "someone@example.com" },
  cachedUsageUtilization: { accountUuid: "account-1", utilization: { limits: [] } },
};

const item = (text: unknown) => ({ bar: "seven_day", text, variant: "info" });
const datedEntry = (over: Record<string, unknown> = {}) => ({
  from: START,
  to: END,
  label: "2x",
  partialLabel: "Up to 2x",
  notice: "**2x usage** for the holidays. Run `/usage` to see it.",
  grantId: "private-grant-id",
  gap: 2,
  header: {
    light: Array.from({ length: 6 }, () => "light decoration"),
    dark: Array.from({ length: 6 }, () => "dark decoration"),
    motion: [1, 2, 3, 4, 5, 6],
  },
  ...over,
});

interface FileOptions {
  readonly notices?: unknown;
  readonly features?: Record<string, unknown>;
  readonly cachedAt?: unknown;
  readonly cacheKey?: string;
}

/** A made-up, pretty-printed state file: an identity, a usage cache and a feature cache. */
function stateFile(options: FileOptions = {}): string {
  const { cacheKey = "cachedGrowthBookFeatures" } = options;
  const file = {
    ...IDENTITY,
    [cacheKey]: {
      tengu_other_flag: { enabled: true },
      [LIST_KEY]: "notices" in options ? options.notices : [item(DECEMBER)],
      ...(options.features ?? { tengu_code_name: datedEntry() }),
    },
    [`${cacheKey}At`]: "cachedAt" in options ? options.cachedAt : CACHED_AT,
  };
  return JSON.stringify(file, null, 2);
}

const NO_HISTORY: ReadonlyMap<string, PromotionEntry> = new Map();
const detectText = (
  text: string,
  entries: ReadonlyMap<string, PromotionEntry> | null = NO_HISTORY,
  now = NOW
) => detectPromotionNotice(scanClaudePromotionNotice(text), entries, now);

const detect = (
  options: FileOptions = {},
  entries: ReadonlyMap<string, PromotionEntry> | null = NO_HISTORY,
  now = NOW
) => detectText(stateFile(options), entries, now);

function dated(notice: PromotionNotice | null) {
  if (notice?.kind !== "dated") throw new Error(`expected a dated notice, got ${notice?.kind}`);
  return notice;
}

/** Applies changes through the planner the command uses. */
function history(...raws: unknown[]): Map<string, PromotionEntry> {
  const events: PromotionEvent[] = [];
  for (const raw of raws) {
    const change = promotionChangeSchema.parse(raw);
    const plan = planPromotionChange(foldPromotions(events), change, NOW);
    if (plan.kind !== "apply") throw new Error(`not applied: ${JSON.stringify(plan)}`);
    events.push({ seq: events.length + 1, appliedAt: NOW, change: plan.change });
  }
  return foldPromotions(events);
}

const confirm = (id: string, availability = "shown") => ({
  action: "confirm",
  id,
  confirmedAt: NOW,
  availability,
});
const withdraw = (id: string) => ({ action: "withdraw", id });

/** The boost as an operator entered it by hand, under an id of their own. */
const byHand = (over: Record<string, unknown> = {}) => ({
  action: "record",
  record: {
    id: HAND_ID,
    provider: "anthropic",
    plan: "ultra",
    source: "public-announcement",
    observedAt: "2026-12-21T18:29:00-05:00",
    timezone: "America/Los_Angeles",
    start: {
      exact: null,
      notBefore: "2026-12-21T00:00:00+14:00",
      notAfter: "2026-12-22T00:00:00-12:00",
    },
    endsAt: "2027-01-03T16:00:00-08:00",
    terms: {
      kind: "usage-boost",
      maxFactor: 2,
      provenFactor: null,
      pools: null,
      models: null,
      surfaces: null,
      peakExceptions: "unknown",
      meterBasis: "unknown",
    },
    ...over,
  },
});

describe("replaying what Claude Code cached", () => {
  test("the 21 December offer is one dated candidate with everything else unknown", () => {
    const notice = dated(detect());
    expect(notice).toEqual({
      kind: "dated",
      extension: false,
      record: {
        id: BOOST_ID,
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: CACHED_AT,
        timezone: "America/Los_Angeles",
        start: { exact: Date.parse(START), notBefore: null, notAfter: null },
        endsAt: Date.parse(END),
        terms: {
          kind: "usage-boost",
          maxFactor: 2,
          provenFactor: null,
          pools: null,
          models: null,
          surfaces: null,
          peakExceptions: "unknown",
          meterBasis: "unknown",
        },
      },
    });
    expect(promotionRecordSchema.safeParse(notice.record).success).toBe(true);
  });

  test("the August notice is wording only, and its date is never turned into an instant", () => {
    expect(detect({ notices: [item(AUGUST)], features: {} })).toEqual({
      kind: "wording",
      text: AUGUST,
    });
  });

  test("an empty list is nothing, even beside a dated entry", () => {
    expect(detect({ notices: [] })).toBeNull();
  });

  test("an ordinary weekly renewal, with no notice list at all, is nothing", () => {
    const renewal = {
      ...IDENTITY,
      cachedGrowthBookFeatures: { tengu_other_flag: true },
      cachedGrowthBookFeaturesAt: CACHED_AT,
    };
    expect(detectText(JSON.stringify(renewal))).toBeNull();
    expect(detectText(JSON.stringify(IDENTITY))).toBeNull();
  });

  test("the second cache name is read only when the first is missing", () => {
    expect(dated(detect({ cacheKey: "cachedFeatureFlags" })).record.id).toBe(BOOST_ID);
    const both = {
      cachedFeatureFlags: { [LIST_KEY]: [item(AUGUST)] },
      cachedFeatureFlagsAt: CACHED_AT,
      cachedGrowthBookFeatures: { [LIST_KEY]: [] },
      cachedGrowthBookFeaturesAt: CACHED_AT,
    };
    expect(detectText(JSON.stringify(both))).toBeNull();
  });
});

describe("the dated entry", () => {
  test.each([
    ["2x", 2],
    ["1.5x", 1.5],
    ["Up to 2x", 2],
    ["UP TO 3X", 3],
  ])("label %s gives an advertised factor of %d", (label, maxFactor) => {
    const { record } = dated(detect({ features: { a: datedEntry({ label }) } }));
    expect(record.terms).toMatchObject({ maxFactor, provenFactor: null });
  });

  test("decoration well beyond the size seen does not disqualify it", () => {
    const entry = datedEntry({ decoration: "x".repeat(10_000) });
    expect(dated(detect({ features: { a: entry } })).record.id).toBe(BOOST_ID);
  });

  test("is found among two thousand other entries, before or after the notice list", () => {
    const many = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`flag_${i}`, { i }]));
    expect(dated(detect({ features: { ...many, a: datedEntry() } })).record.id).toBe(BOOST_ID);
    const first = {
      cachedGrowthBookFeaturesAt: CACHED_AT,
      cachedGrowthBookFeatures: { a: datedEntry(), ...many, [LIST_KEY]: [item(DECEMBER)] },
    };
    expect(dated(detectText(JSON.stringify(first))).record.id).toBe(BOOST_ID);
  });

  test("more entries than the cap give nothing rather than a guess", () => {
    const many = Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`flag_${i}`, i]));
    expect(detect({ features: { a: datedEntry(), ...many } })).toBeNull();
  });

  const unusable: [string, Record<string, unknown>][] = [
    ["two matching entries", { a: datedEntry(), b: datedEntry({ label: "3x" }) }],
    ["a label that is no factor", { a: datedEntry({ label: "50% off" }) }],
    ["a factor above the record's range", { a: datedEntry({ label: "20x" }) }],
    ["a factor that is no boost", { a: datedEntry({ label: "1x" }) }],
    ["a day that does not exist", { a: datedEntry({ from: "2026-11-31T19:00:00Z" }) }],
    ["a time without a zone", { a: datedEntry({ from: "2026-12-21T19:00:00" }) }],
    ["a date without a time", { a: datedEntry({ to: "2027-01-04" }) }],
    ["reversed dates", { a: datedEntry({ from: END, to: START }) }],
    ["a window over 90 days", { a: datedEntry({ to: "2027-03-21T19:00:01Z" }) }],
    ["text that does not mention usage", { a: datedEntry({ notice: "New themes" }) }],
    ["a missing text", { a: datedEntry({ notice: undefined }) }],
    ["an oversized entry", { a: datedEntry({ decoration: "x".repeat(17_000) }) }],
    ["an oversized field", { a: datedEntry({ notice: `usage ${"x".repeat(2_000)}` }) }],
    ["a list instead of an object", { a: [datedEntry()] }],
  ];
  test.each(unusable)("%s falls back to the wording", (_name, features) => {
    expect(detect({ features })).toEqual({ kind: "wording", text: DECEMBER });
  });

  test("a window of exactly 90 days is accepted", () => {
    const to = "2027-03-21T19:00:00Z";
    const { record } = dated(detect({ features: { a: datedEntry({ to }) } }));
    expect(record.endsAt).toBe(Date.parse(to));
  });

  test("a boost that has ended is ignored, together with its wording", () => {
    const ended = Date.parse(END);
    const cachedAt = ended - HOUR;
    expect(dated(detect({ cachedAt }, NO_HISTORY, ended - 1)).record.id).toBe(BOOST_ID);
    expect(detect({ cachedAt }, NO_HISTORY, ended)).toBeNull();
  });

  test("an ended entry left in the cache does not hide the one now running", () => {
    const old = datedEntry({ from: "2026-08-01T00:00:00Z", to: "2026-09-01T00:00:00Z" });
    expect(dated(detect({ features: { old, a: datedEntry() } })).record.id).toBe(BOOST_ID);
  });

  test("still counts when no list item has readable text", () => {
    expect(dated(detect({ notices: [{ bar: "seven_day" }] })).record.id).toBe(BOOST_ID);
  });
});

describe("malformed or outdated caches", () => {
  test.each([
    ["missing", undefined],
    ["null", null],
    ["in the future", NOW + 1],
    ["25 hours old", NOW - 25 * HOUR],
    ["an ISO text", new Date(CACHED_AT).toISOString()],
    ["not a whole number", CACHED_AT + 0.5],
  ])("a timestamp that is %s gives nothing", (_name, cachedAt) => {
    expect(detect({ cachedAt })).toBeNull();
    expect(detect({ cachedAt, features: {} })).toBeNull();
  });

  test("a timestamp up to a day old counts", () => {
    expect(detect({ cachedAt: NOW - 24 * HOUR })?.kind).toBe("dated");
  });

  test.each([
    ["a text", DECEMBER],
    ["a single item", item(DECEMBER)],
    ["null", null],
    ["oversized", [item("x".repeat(5_000))]],
  ])("a notice list that is %s gives nothing", (_name, notices) => {
    expect(detect({ notices })).toBeNull();
    expect(detect({ notices, features: {} })).toBeNull();
  });
});

describe("what leaves the scan", () => {
  const wording = (...texts: unknown[]) => detect({ notices: texts.map(item), features: {} });

  test("nothing but the text, the timestamp and the window with its factor", () => {
    expect(scanClaudePromotionNotice(stateFile())).toEqual({
      cachedAt: CACHED_AT,
      texts: [DECEMBER],
      dated: [{ from: Date.parse(START), to: Date.parse(END), maxFactor: 2 }],
    });
  });

  test("the wording loses control and formatting characters and extra space", () => {
    const text = " Up\u0000 to\u001b[31m 2x\n\n\tusage\u202e \u200bnow\u2028! ";
    expect(wording(text)).toEqual({ kind: "wording", text: "Up to [31m 2x usage now !" });
  });

  test("the wording is capped at 200 characters without cutting a character in half", () => {
    expect(wording(`${"a".repeat(199)}\u{1f389}tail`)).toEqual({
      kind: "wording",
      text: "a".repeat(199),
    });
  });

  test("the first item with readable text is used; items of another shape are skipped", () => {
    const notices = [null, 7, DECEMBER, item(7), item("  \u0007 "), item(AUGUST), item(DECEMBER)];
    expect(detect({ notices, features: {} })).toEqual({ kind: "wording", text: AUGUST });
    expect(detect({ notices: [null, DECEMBER], features: {} })).toBeNull();
  });
});

describe("a boost the account has already decided", () => {
  const candidate = () => ({ action: "record", record: dated(detect()).record });

  test("recorded and withdrawn: not raised again, and no reading is isolated for it", () => {
    const entries = history(candidate(), withdraw(BOOST_ID));
    expect(detect({}, entries)).toBeNull();
    expect(isolationWindows(entries)).toEqual([]);
  });

  test("recorded and confirmed, either way: not raised again", () => {
    expect(detect({}, history(candidate(), confirm(BOOST_ID)))).toBeNull();
    expect(detect({}, history(candidate(), confirm(BOOST_ID, "not-shown")))).toBeNull();
  });

  test("recorded alone, or unconfirmed again: still raised, so it can be completed", () => {
    expect(dated(detect({}, history(candidate()))).extension).toBe(false);
    const undone = history(candidate(), confirm(BOOST_ID), { action: "unconfirm", id: BOOST_ID });
    expect(detect({}, undone)?.kind).toBe("dated");
  });

  test("entered by hand with the same end and confirmed: not raised", () => {
    expect(detect({}, history(byHand(), confirm(HAND_ID)))).toBeNull();
  });

  test("the same boost with a later end is raised as an extension, under the same id", () => {
    const later = { features: { a: datedEntry({ to: "2027-01-11T00:00:00Z" }) } };
    const own = history(candidate(), confirm(BOOST_ID));
    const again = dated(detect(later, own));
    expect(again).toMatchObject({ extension: true, record: { id: BOOST_ID } });
    const change = promotionChangeSchema.parse({ action: "record", record: again.record });
    expect(planPromotionChange(own, change, NOW)).toMatchObject({
      kind: "apply",
      effect: "update",
    });
    expect(dated(detect(later, history(byHand(), confirm(HAND_ID)))).extension).toBe(true);
  });

  test("another provider's boost, a reset grant or an earlier boost decides nothing", () => {
    const grant = { kind: "reset-grant", count: 1, resetScope: null, models: null, surfaces: null };
    const earlier = {
      start: { exact: "2026-08-01T00:00:00Z", notBefore: null, notAfter: null },
      endsAt: START,
      observedAt: "2026-08-02T00:00:00Z",
    };
    for (const over of [{ provider: "openai" }, { terms: grant }, earlier]) {
      const entries = history(byHand(over), withdraw(HAND_ID));
      expect(dated(detect({}, entries)).extension).toBe(false);
    }
  });

  test("an unreadable history raises no request; plain wording still shows", () => {
    expect(detect({}, null)).toBeNull();
    expect(detect({ features: {} }, null)).toEqual({ kind: "wording", text: DECEMBER });
  });
});

describe("reading it from this machine", () => {
  const ACCOUNT = "AABBCCDD-0000-4444-8333-000000000001";
  const files = (tree: Record<string, string>): LocalFs => ({
    readdir: async () => [],
    read: async (path) => {
      const text = tree[path];
      if (text === undefined) throw new CapacitySourceError("unavailable", true);
      return { text, coversFile: true };
    },
  });

  test("reads the notice from the state file Claude Code itself uses", async () => {
    const home = "/mock/home";
    const inHome = files({ [`${home}/.claude.json`]: stateFile() });
    expect((await readClaudeNoticeLive({ home, env: {}, fs: inHome }))?.cachedAt).toBe(CACHED_AT);
    const moved = { home, env: { CLAUDE_CONFIG_DIR: "/mock/config" } };
    const inConfig = files({ "/mock/config/.claude.json": stateFile() });
    expect((await readClaudeNoticeLive({ ...moved, fs: inConfig }))?.cachedAt).toBe(CACHED_AT);
    await expect(readClaudeNoticeLive({ ...moved, fs: inHome })).rejects.toThrow("unavailable");
  });

  test("a read that never returns is given up at the deadline", async () => {
    const stuck: LocalFs = { readdir: async () => [], read: () => new Promise(() => {}) };
    const options = { home: "/mock/home", env: {}, fs: stuck, deadlineMs: 100 };
    await expect(readClaudeNoticeLive(options)).rejects.toMatchObject({ code: "unavailable" });
    await expect(signedInClaudeBinding(options)).rejects.toMatchObject({ code: "unavailable" });
  }, 2_000);

  test("the signed-in account's binding is the derived token, never the identifier", async () => {
    const bindingOf = (accountUuid: unknown) =>
      signedInClaudeBinding({
        home: "/mock/home",
        env: {},
        fs: files({
          "/mock/home/.claude.json": JSON.stringify({ oauthAccount: { accountUuid } }),
        }),
      });
    // The collector names the account by its lowercase identifier.
    expect(await bindingOf(ACCOUNT)).toBe(accountBindingFor("anthropic", ACCOUNT.toLowerCase()));
    expect(await bindingOf("not-an-account")).toBeNull();
    expect(await bindingOf(7)).toBeNull();
  });
});

describe("the capacity reading beside the notice", () => {
  const expected = {
    accountUuid: IDENTITY.oauthAccount.accountUuid,
    usageCache: IDENTITY.cachedUsageUtilization,
  };

  test("is the same whatever the notice part holds", () => {
    const parts: FileOptions[] = [
      {},
      { notices: null, cachedAt: null },
      { notices: { deep: [[[]]] }, features: { a: "\u0000", b: datedEntry({ from: 7 }) } },
      { notices: [item("x".repeat(100_000))], cachedAt: {} },
      { features: { a: datedEntry(), b: datedEntry() } },
    ];
    for (const part of parts) expect(scanClaudeConfig(stateFile(part))).toEqual(expected);
  });

  test("is the same when the notice scan refuses its part outright", () => {
    const twice = stateFile().replace(
      '"tengu_other_flag"',
      `"${LIST_KEY}": [], "tengu_other_flag"`
    );
    expect(() => scanClaudePromotionNotice(twice)).toThrow();
    expect(scanClaudeConfig(twice)).toEqual(expected);
  });
});

describe("a boost that has not started", () => {
  test("is quoted but not asked about until it starts", () => {
    const before = Date.parse(START) - HOUR;
    const source = { cachedAt: before - HOUR };
    expect(detect(source, NO_HISTORY, before)).toMatchObject({ kind: "wording", text: DECEMBER });
    expect(dated(detect(source, NO_HISTORY, Date.parse(START))).record.id).toBe(BOOST_ID);
  });
});

describe("a boost with a known later start", () => {
  const before = Date.parse(START) - HOUR;
  const source = { cachedAt: before - HOUR };

  test("says when it starts", () => {
    expect(detect(source, NO_HISTORY, before)).toEqual({
      kind: "wording",
      text: DECEMBER,
      startsAt: Date.parse(START),
    });
  });

  test("is not quoted once the account has decided on it", () => {
    expect(detect(source, history(byHand(), confirm(HAND_ID)), before)).toBeNull();
    expect(detect(source, history(byHand(), withdraw(HAND_ID)), before)).toBeNull();
    expect(detect(source, history(byHand(), confirm(HAND_ID, "not-shown")), before)).toBeNull();
  });
});
