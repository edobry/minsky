/**
 * Offer store boundary tests (mt#5592): the enum-only privacy contract is enforced by the store
 * itself, so a caller cannot put a command, path or raw identifier into a stored fact.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildOffer, deliveredEvent, type OfferEvent } from "./delegation-offer";
import { SqliteOfferStore } from "./delegation-offer-store";

const DEC = "dec_0123456789abcdef01234567";
const AT = Date.UTC(2026, 11, 21, 12, 0, 0);

const offer = buildOffer({
  advice: {
    kind: "recommendation",
    summary: "s",
    decision: { kind: "assign", account: "claude", model: "opus" },
    reasons: ["fits"],
    nextCheck: { at: AT, reason: "evidence-expires" },
  },
  capture: { capture: "pending", decisionId: DEC },
  kind: "review",
  size: "s",
});
const valid = (): Extract<OfferEvent, { type: "delivered" }> =>
  deliveredEvent({ ...offer, decisionId: DEC }, "sup-a", AT);

/** A delivered event whose fact `field` carries a value the closed schema must refuse. */
const poisoned = (field: string, value: unknown): OfferEvent => {
  const e = valid();
  return { ...e, facts: { ...e.facts, [field]: value } } as OfferEvent;
};

describe("SqliteOfferStore privacy boundary", () => {
  const fresh = () => new SqliteOfferStore(new Database(":memory:"));

  test("a well-formed event is recorded and read back unchanged", () => {
    const store = fresh();
    expect(store.append(valid())).toBe("recorded");
    expect(store.all()).toEqual({ events: [valid()], corrupt: 0 });
  });

  test("a command, path or raw identifier in any fact is refused, and nothing is stored", () => {
    const store = fresh();
    const hostile: [string, unknown][] = [
      ["account", "rm -rf /"],
      ["account", "d4f8e1c2-0000-4444-8333-000000000001"],
      ["model", "../../etc/passwd"],
      ["model", "Opus With Spaces"],
      ["model", `x${"a".repeat(60)}`],
      ["reasons", ["fits", "bun scripts/run-worker-interval.ts -- claude -p"]],
      ["binding", "/Users/someone/.config"],
      ["nextCheckReason", "free text about the worker"],
      ["recommendation", "assign everything"],
      ["pin", "claude/opus"],
      ["demand", "all/300=5"],
      ["request", "not-a-digest"],
      ["kind", "something else"],
      ["size", "huge"],
      ["headroom", "plenty"],
      ["headroom", 12.5],
    ];
    for (const [field, value] of hostile) {
      expect(store.append(poisoned(field, value))).toBe("refused-invalid");
    }
    expect(store.all().events).toHaveLength(0);
  });

  test("an unknown extra fact, a bad id, supervisor, key or choice is refused", () => {
    const store = fresh();
    const e = valid();
    expect(
      store.append({ ...e, facts: { ...e.facts, command: "x" } } as unknown as OfferEvent)
    ).toBe("refused-invalid");
    expect(store.append({ ...e, decisionId: "dec_x" })).toBe("refused-invalid");
    expect(store.append({ ...e, supervisor: "has space" })).toBe("refused-invalid");
    expect(store.append({ ...e, key: "nothex" })).toBe("refused-invalid");
    expect(store.append({ ...e, choices: ["adopt", "launch"] } as unknown as OfferEvent)).toBe(
      "refused-invalid"
    );
    expect(
      store.append({
        type: "acknowledged",
        decisionId: DEC,
        supervisor: "a",
        key: e.key,
        at: AT,
        choice: "delete",
      } as unknown as OfferEvent)
    ).toBe("refused-invalid");
    expect(store.all().events).toHaveLength(0);
  });

  test("a stored row that violates the contract is counted as corrupt and never trusted", () => {
    const db = new Database(":memory:");
    const store = new SqliteOfferStore(db);
    store.append(valid());
    const bad = { ...valid(), facts: { ...valid().facts, account: "rm -rf /" } };
    db.query("INSERT INTO delegation_offer_event (body) VALUES (?)").run(JSON.stringify(bad));
    const read = store.all();
    expect(read.events).toHaveLength(1);
    expect(read.corrupt).toBe(1);
  });

  test("update decides from exactly the stored history, and an empty decision writes nothing", () => {
    const store = fresh();
    let seen = -1;
    expect(
      store.update((existing) => {
        seen = existing.length;
        return valid();
      })
    ).toBe("recorded");
    expect(seen).toBe(0);
    let second = -1;
    expect(
      store.update((existing) => {
        second = existing.length;
        return null;
      })
    ).toBe("skipped");
    expect(second).toBe(1);
    expect(store.all().events).toHaveLength(1);
  });

  test("past the bound an append is refused, never pruned", () => {
    const store = new SqliteOfferStore(new Database(":memory:"), 1);
    expect(store.append(valid())).toBe("recorded");
    expect(store.append({ ...valid(), at: AT + 1 })).toBe("refused-full");
    expect(store.all().events).toHaveLength(1);
  });
});
