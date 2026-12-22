/**
 * Tests for `capacity.promotion` / `capacity.promotions` (mt#5692).
 *
 * The store, clock, environment and MCP transports are injected: nothing here reads a client
 * file, a provider or the real state directory. The scenario is the 21 December 2026 Ultra
 * offer entered exactly as docs/conductor-promotions.md tells an operator to enter it.
 */
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import type { PromotionStore } from "@minsky/domain/capacity/promotion-store";
import type { PromotionEvent } from "@minsky/domain/capacity/promotions";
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

function setup(opts: { transports?: McpServerTransport[]; fail?: boolean } = {}) {
  const mem = memoryStore(opts.fail);
  let now = Date.parse(SEEN) + 60_000;
  const deps: PromotionCommandDeps = {
    env: () => ({}),
    transports: () => new Set(opts.transports ?? []),
    now: () => now,
    store: () => mem.store,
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
