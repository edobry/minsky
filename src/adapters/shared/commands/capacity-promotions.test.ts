/**
 * Tests for `capacity.promotion` / `capacity.promotions` (mt#5692).
 *
 * The store, clock, environment and MCP transports are injected: nothing here reads a client
 * file, a provider or the real state directory. The scenario is the 21 December 2026 Ultra
 * offer as first seen, before its official terms were read: every unstated fact is unknown.
 */
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import type { PromotionStore } from "@minsky/domain/capacity/promotion-store";
import type { PromotionNoticeSource } from "@minsky/domain/capacity/promotion-notice";
import { promotionRecordSchema, type PromotionEvent } from "@minsky/domain/capacity/promotions";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_PROMOTION_COMMAND_ID,
  CAPACITY_PROMOTIONS_COMMAND_ID,
  registerCapacityPromotionCommands,
  type PromotionCommandDeps,
} from "./capacity-promotions";
import type { McpServerTransport } from "../../../mcp/transport-locality";

const A = "0123456789abcdef";
const B = "fedcba9876543210";
const SEEN = "2026-12-21T18:29:00-05:00";
const RENEWAL = "2026-12-22T02:00:00-05:00";
const NEXT_RENEWAL = "2026-12-29T02:00:00-05:00";
const BOOST_ID = "ultra-boost-2026-12";
const GRANT_ID = "ultra-reset-2026-12";

const boost = {
  id: BOOST_ID,
  provider: "anthropic",
  plan: "ultra",
  source: "public-announcement",
  observedAt: SEEN,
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
};
const grant = {
  id: GRANT_ID,
  provider: "anthropic",
  plan: "ultra",
  source: "operator-observed",
  observedAt: SEEN,
  timezone: "America/New_York",
  start: { exact: null, notBefore: null, notAfter: SEEN },
  endsAt: "2026-12-25T02:59:00-05:00",
  terms: { kind: "reset-grant", count: 1, resetScope: null, models: null, surfaces: null },
};

/** In-memory store with the same per-binding, append-only contract as the file store. */
function memoryStore(fail = false) {
  const byBinding = new Map<string, PromotionEvent[]>();
  let reads = 0;
  const store: PromotionStore = {
    async events(binding) {
      reads++;
      if (fail) throw new Error("/private/path/promotions.sqlite: EACCES");
      return [...(byBinding.get(binding) ?? [])];
    },
    async everything() {
      return { events: byBinding, marks: [] };
    },
    async apply(binding, now, decide) {
      if (fail) throw new Error("/private/path/promotions.sqlite: EACCES");
      const events = byBinding.get(binding) ?? [];
      const { value, change } = decide([...events]);
      if (change !== null) {
        byBinding.set(binding, [...events, { seq: events.length + 1, appliedAt: now, change }]);
      }
      return value;
    },
    async mark() {
      return 0;
    },
  };
  return { store, byBinding, reads: () => reads };
}

function setup(
  opts: {
    transports?: McpServerTransport[];
    fail?: boolean;
    claudeNotice?: PromotionCommandDeps["claudeNotice"];
  } = {}
) {
  const mem = memoryStore(opts.fail);
  let now = Date.parse(SEEN) + 60_000;
  const deps: PromotionCommandDeps = {
    env: () => ({}),
    transports: () => new Set(opts.transports ?? []),
    now: () => now,
    store: () => mem.store,
    ...(opts.claudeNotice === undefined ? {} : { claudeNotice: opts.claudeNotice }),
  };
  const registry = createSharedCommandRegistry();
  registerCapacityPromotionCommands(registry, () => deps);
  const run = async (id: string, params: Record<string, unknown>, iface = "cli") => {
    const cmd = registry.getCommand(id);
    if (!cmd) throw new Error(`missing ${id}`);
    return (await cmd.execute(params as any, { interface: iface } as any)) as any;
  };
  return { ...mem, run, setNow: (t: number) => (now = t) };
}

describe("registration", () => {
  test("registers a mutating change and a read-only readback under observability", () => {
    const registry = createSharedCommandRegistry();
    registerCapacityPromotionCommands(registry, () => {
      throw new Error("deps are built only when a command executes");
    });
    expect(registry.getCommand(CAPACITY_PROMOTION_COMMAND_ID)?.category).toBe(
      CommandCategory.OBSERVABILITY
    );
    expect(registry.getCommand(CAPACITY_PROMOTIONS_COMMAND_ID)?.name).toBe("promotions");
    expect(classifyTool(CAPACITY_PROMOTION_COMMAND_ID)).toBe("mutates");
    expect(classifyTool(CAPACITY_PROMOTIONS_COMMAND_ID)).toBe("reads");
  });
});

describe("capacity.promotion", () => {
  test("previews by default and writes nothing; --execute applies", async () => {
    const t = setup();
    const preview = await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "record",
      accountBinding: A,
      record: boost,
    });
    expect(preview.kind).toBe("preview");
    expect(preview.plan).toMatchObject({ kind: "apply", effect: "create" });
    expect(preview.after.boosts[0]).toMatchObject({ confidence: "candidate", usableFactor: null });
    expect(preview.next).toContain("--execute");
    expect(t.byBinding.size).toBe(0);

    const applied = await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "record",
      accountBinding: A,
      record: boost,
      execute: true,
    });
    expect(applied.kind).toBe("applied");
    expect(applied.reverse).toContain("withdraw");
    expect(t.byBinding.get(A)).toHaveLength(1);

    const again = await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "record",
      accountBinding: A,
      record: boost,
      execute: true,
    });
    expect(again).toMatchObject({ kind: "not-applied", plan: { kind: "unchanged" } });
    expect(t.byBinding.get(A)).toHaveLength(1);
  });

  test("free text or a zone-less instant is refused without echoing the value", async () => {
    const t = setup();
    const result = await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "record",
      accountBinding: A,
      record: { ...boost, note: "SECRET popup text", endsAt: "2027-01-03T16:00:00" },
      execute: true,
    });
    expect(result.kind).toBe("invalid");
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(t.byBinding.size).toBe(0);
  });

  test("a confirm without its facts is invalid", async () => {
    const t = setup();
    const result = await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "confirm",
      accountBinding: A,
      id: GRANT_ID,
    });
    expect(result.kind).toBe("invalid");
  });

  test("an HTTP-serving process is refused before the store is touched", async () => {
    const t = setup({ transports: ["http"] });
    const result = await t.run(
      CAPACITY_PROMOTION_COMMAND_ID,
      { action: "record", accountBinding: A, record: boost, execute: true },
      "mcp"
    );
    expect(result).toMatchObject({ kind: "unknown", reason: "untrusted-caller" });
    expect(t.reads()).toBe(0);
    expect(t.byBinding.size).toBe(0);
  });

  test("a store failure is an explicit unknown that leaks no path", async () => {
    const t = setup({ fail: true });
    const result = await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "record",
      accountBinding: A,
      record: boost,
    });
    expect(result).toMatchObject({ kind: "unknown", reason: "store-unavailable" });
    expect(JSON.stringify(result)).not.toContain("/private");
  });
});

describe("a boost Claude Code announces (mt#5799)", () => {
  const WORDING = "Up to 2x usage until Jan 3, 4pm PT";
  const DATED: PromotionNoticeSource = {
    cachedAt: Date.parse(SEEN),
    texts: [WORDING],
    dated: [
      {
        from: Date.parse("2026-12-21T19:00:00Z"),
        to: Date.parse("2027-01-04T00:00:00Z"),
        maxFactor: 2,
      },
    ],
  };

  /** A machine signed in as `signedIn`, counting how often its cached notice is read. */
  function announcing(
    source: PromotionNoticeSource | null | "throws",
    signedIn: string | null = A
  ) {
    let looked = 0;
    const t = setup({
      claudeNotice: {
        signedInBinding: async () => signedIn,
        read: async () => {
          looked++;
          if (source === "throws") throw new Error("malformed");
          return source;
        },
      },
    });
    const read = (params: Record<string, unknown> = {}) =>
      t.run(CAPACITY_PROMOTIONS_COMMAND_ID, { accountBinding: A, ...params });
    return { ...t, read, looked: () => looked };
  }

  /** What the shell and the CLI make of a pasted command, for the quoting these commands use. */
  function paste(command: string): Record<string, unknown> {
    const words = [...command.matchAll(/'([^']*)'|([^\s']+)/g)].map((m) => m[1] ?? m[2] ?? "");
    const [program, category, group, name, action, ...flags] = words;
    expect([program, category, group, name]).toEqual([
      "minsky",
      "observability",
      "capacity",
      "promotion",
    ]);
    const params: Record<string, unknown> = { action };
    for (let i = 0; i < flags.length; i += 2) {
      const key = (flags[i] ?? "").replace(/^--/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase());
      params[key] = key === "record" ? JSON.parse(flags[i + 1] ?? "") : flags[i + 1];
    }
    return params;
  }

  test("comes with a complete record and with commands that only preview", async () => {
    const t = announcing(DATED);
    const result = await t.read();
    expect(result.notice).toMatchObject({
      kind: "dated",
      extension: false,
      record: {
        id: "claude-boost-2026-12-21",
        source: "operator-observed",
        start: { exact: "2026-12-21T19:00:00.000Z" },
        endsAt: "2027-01-04T00:00:00.000Z",
        terms: { maxFactor: 2, provenFactor: null, pools: null, meterBasis: "unknown" },
      },
    });
    expect(result.noticeOmitted).toBeUndefined();
    expect(promotionRecordSchema.safeParse(result.notice.record).success).toBe(true);
    expect(result.notice.next).toContain("--execute");
    const commands = [...result.notice.ifYes, ...result.notice.ifNo];
    expect(commands).toHaveLength(4);
    for (const command of commands) {
      expect(command).not.toContain("--execute");
      expect(paste(command).accountBinding).toBe(A);
    }
    expect(paste(commands[0]).record).toEqual(result.notice.record);
    expect(t.byBinding.size).toBe(0);
  });

  test.each([
    ["ifYes", "confirm", "shown"],
    ["ifNo", "withdraw", "unconfirmed"],
  ])("%s works as pasted: record, then %s", async (answer, effect, availability) => {
    const t = announcing(DATED);
    const [record, decide] = (await t.read()).notice[answer].map(paste);
    // A minute passes before anyone pastes.
    t.setNow(Date.parse(SEEN) + 120_000);
    const preview = await t.run(CAPACITY_PROMOTION_COMMAND_ID, record);
    expect(preview).toMatchObject({ kind: "preview", plan: { kind: "apply", effect: "create" } });
    expect(t.byBinding.size).toBe(0);
    await t.run(CAPACITY_PROMOTION_COMMAND_ID, { ...record, execute: true });
    // Recorded alone is no answer yet.
    expect((await t.read()).notice.kind).toBe("dated");

    expect(await t.run(CAPACITY_PROMOTION_COMMAND_ID, decide)).toMatchObject({
      kind: "preview",
      plan: { kind: "apply", effect },
      after: { boosts: [{ availability }] },
    });
    await t.run(CAPACITY_PROMOTION_COMMAND_ID, { ...decide, execute: true });
    expect(await t.read()).toMatchObject({ noticeOmitted: "nothing-new" });
  });

  test("a decided boost that now ends later is an extension of the same record", async () => {
    const later = DATED.dated.map((entry) => ({ ...entry, to: Date.UTC(2027, 0, 11) }));
    const t = announcing({ ...DATED, dated: later });
    for (const params of [
      { action: "record", record: boost },
      { action: "withdraw", id: BOOST_ID },
    ]) {
      await t.run(CAPACITY_PROMOTION_COMMAND_ID, { accountBinding: A, ...params, execute: true });
    }
    expect((await t.read()).notice).toMatchObject({ kind: "dated", extension: true });
  });

  test("no to an extension keeps the confirmed boost and is not asked again", async () => {
    const later = DATED.dated.map((entry) => ({ ...entry, to: Date.UTC(2027, 0, 11) }));
    const t = announcing({ ...DATED, dated: later });
    // Saved from the earlier notice, so under the id the notice gives it.
    const id = "claude-boost-2026-12-21";
    for (const params of [
      { action: "record", record: { ...boost, id } },
      { action: "confirm", id, confirmedAt: SEEN, availability: "shown" },
    ]) {
      await t.run(CAPACITY_PROMOTION_COMMAND_ID, { accountBinding: A, ...params, execute: true });
    }
    const { notice } = await t.read();
    expect(notice).toMatchObject({ kind: "dated", extension: true });
    for (const command of notice.ifNo.map(paste)) {
      await t.run(CAPACITY_PROMOTION_COMMAND_ID, { ...command, execute: true });
    }
    const after = await t.read();
    expect(after.noticeOmitted).toBe("nothing-new");
    expect(after.promotions.boosts.find((b: any) => b.id === id)).toMatchObject({
      status: "start-unverified",
      availability: "shown",
    });
  });

  test("before the boost starts, says when it starts and offers no commands", async () => {
    const source = { ...DATED, cachedAt: Date.parse("2026-12-21T17:30:00Z") };
    const early = announcing(source);
    early.setNow(Date.parse("2026-12-21T18:00:00Z"));
    const { notice } = await early.read();
    expect(Object.keys(notice).sort()).toEqual(["kind", "next", "startsAt", "text"]);
    expect(notice.next).toContain("2026-12-21T19:00:00.000Z");
    expect(notice.next).toContain("recorded then");
    expect(notice.next).not.toContain("No exact times");
    expect(early.byBinding.size).toBe(0);
  });

  test("wording alone is quoted, with no record and no commands", async () => {
    const { notice } = await announcing({ ...DATED, dated: [] }).read();
    expect(Object.keys(notice).sort()).toEqual(["kind", "next", "text"]);
    expect(notice).toMatchObject({ kind: "wording", text: WORDING });
  });

  test("is left out for any other account, without reading the notice", async () => {
    for (const signedIn of [B, null]) {
      const t = announcing(DATED, signedIn);
      const result = await t.read();
      expect(result.kind).toBe("promotions");
      expect(result.notice).toBeUndefined();
      expect(result.noticeOmitted).toBe("account-not-verified");
      expect(t.looked()).toBe(0);
    }
    const unreadable = setup({
      claudeNotice: {
        signedInBinding: async () => {
          throw new Error("/private/.claude.json: EACCES");
        },
        read: async () => DATED,
      },
    });
    const result = await unreadable.run(CAPACITY_PROMOTIONS_COMMAND_ID, { accountBinding: A });
    expect(result.noticeOmitted).toBe("account-not-verified");
    expect(JSON.stringify(result)).not.toContain("/private");
  });

  test("no notice, or one that cannot be read, is nothing new", async () => {
    for (const source of [null, "throws"] as const) {
      const result = await announcing(source).read();
      expect(result).toMatchObject({ kind: "promotions", noticeOmitted: "nothing-new" });
      expect(result.notice).toBeUndefined();
    }
  });

  test("a replay of another instant leaves out what is announced now", async () => {
    const t = announcing(DATED);
    expect((await t.read({ at: Date.parse(SEEN) })).noticeOmitted).toBe("replay");
    expect(t.looked()).toBe(0);
  });

  test("an unreadable history keeps its answer, and a refused caller reads nothing", async () => {
    let looked = 0;
    const look = async () => {
      looked++;
      return null;
    };
    const claudeNotice = { signedInBinding: look, read: look };
    const failed = setup({ fail: true, claudeNotice });
    expect(await failed.run(CAPACITY_PROMOTIONS_COMMAND_ID, { accountBinding: A })).toMatchObject({
      kind: "unknown",
      reason: "store-unavailable",
    });
    const remote = setup({ transports: ["http"], claudeNotice });
    expect(
      await remote.run(CAPACITY_PROMOTIONS_COMMAND_ID, { accountBinding: A }, "mcp")
    ).toMatchObject({ kind: "unknown", reason: "untrusted-caller" });
    expect(looked).toBe(0);
  });
});

describe("21 December Ultra offer through the commands", () => {
  test("record, confirm, read back at the renewal, and isolate the other account", async () => {
    const t = setup();
    for (const record of [boost, grant]) {
      await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
        action: "record",
        accountBinding: A,
        record,
        execute: true,
      });
    }
    await t.run(CAPACITY_PROMOTION_COMMAND_ID, {
      action: "confirm",
      accountBinding: A,
      id: GRANT_ID,
      confirmedAt: SEEN,
      availability: "shown",
      execute: true,
    });

    t.setNow(Date.parse(RENEWAL) - 60_000);
    const before = await t.run(CAPACITY_PROMOTIONS_COMMAND_ID, {
      accountBinding: A,
      nextRenewalAt: RENEWAL,
    });
    expect(before.promotions.grants[0]).toMatchObject({
      availability: "shown",
      expiresAtLocal: "2026-12-25 02:59 EST",
    });
    expect(before.promotions.boosts[0]).toMatchObject({
      endsAtLocal: "2027-01-03 16:00 PST",
      maxFactor: 2,
      usableFactor: null,
    });

    t.setNow(Date.parse(RENEWAL) + 60_000);
    const after = await t.run(CAPACITY_PROMOTIONS_COMMAND_ID, {
      accountBinding: A,
      nextRenewalAt: NEXT_RENEWAL,
      history: true,
    });
    expect(after.promotions.grants[0]).toMatchObject({
      status: "active",
      availability: "needs-reconfirmation",
      beforeNextRenewal: true,
    });
    expect(after.history).toHaveLength(3);

    // A replay sees only what had been entered by then.
    const replay = await t.run(CAPACITY_PROMOTIONS_COMMAND_ID, {
      accountBinding: A,
      at: Date.parse(SEEN),
    });
    expect(replay.promotions.boosts).toEqual([]);

    const other = await t.run(CAPACITY_PROMOTIONS_COMMAND_ID, { accountBinding: B });
    expect(other.promotions).toMatchObject({ boosts: [], grants: [] });
  });
});
