import { describe, expect, test } from "bun:test";
import {
  createStudyVerifier,
  type StudyPermit,
  type StudyServices,
  type StudyView,
} from "./study-verifier";

const origin = 4_200;
const refused = { outcome: "inconclusive" } as const;
const matched = { inventory_matches: true, eligible_matches: true };
const approved: StudyPermit = {
  study: "frozen-test",
  permit: "permit-1",
  owner: "observer",
  project: "violet",
  source: "scratch",
  indexRevision: "revision-A",
  recipe: "memory-fixture-v1",
  cutoffUs: 1_000_020,
  latestMs: 999,
  inventory: "a".repeat(64),
  eligible: "b".repeat(64),
  issuedMs: origin - 1,
  expiresMs: origin + 30,
  limitMs: 15,
};

function stand() {
  const calls: string[] = [];
  const pin = { ...approved };
  const view: StudyView = {
    source: pin.source,
    indexRevision: pin.indexRevision,
    complete: true,
    readOnly: true,
    isolation: "repeatable-read",
    async compare() {
      calls.push("compare");
      return [matched];
    },
    async rollback() {
      calls.push("rollback");
      return true;
    },
    async release() {
      calls.push("release");
      return true;
    },
  };
  let fire: (() => void) | undefined;
  const services: StudyServices = {
    now: () => origin,
    arm: (delay, cancel) => {
      fire = cancel;
      calls.push(`arm:${delay}`);
      return () => {
        fire = undefined;
      };
    },
    authority: () => ({ caller: pin.owner, registered: pin }),
    source: () => ({ source: pin.source, indexRevision: pin.indexRevision, complete: true }),
    async claim() {
      calls.push("claim");
      return "claimed";
    },
    async begin() {
      calls.push("begin");
      return view;
    },
  };
  return {
    services,
    calls,
    view,
    pin,
    expire() {
      fire?.();
    },
    run: () => createStudyVerifier(approved, services)(),
  };
}

describe("A controller observes at most one independently authorized comparison", () => {
  test("a valid observation follows a durable use, rollback and release", async () => {
    const t = stand();
    const report = await t.run();
    expect(report).toEqual({
      phase: "compared",
      rollback: true,
      release: true,
      verdict: matched,
    });
    expect(t.calls).toEqual(["arm:15", "claim", "begin", "compare", "rollback", "release"]);
  });

  test("any change to the independent registration refuses the call before a claim", async () => {
    for (const field of Object.keys(approved)) {
      const t = stand();
      const value = t.pin[field as keyof StudyPermit];
      Reflect.set(t.pin, field, typeof value === "number" ? value + 1 : `${value}-changed`);
      expect((await t.run()).verdict).toEqual(refused);
      expect(t.calls).toEqual([]);
    }
  });

  test("the controller copies the expected binding rather than trusting a changing object", async () => {
    const t = stand();
    const check = createStudyVerifier(t.pin, t.services);
    t.pin.owner = "changed";
    expect((await check()).phase).toBe("refused");
    expect(t.calls).toEqual([]);
  });

  test("no authority, other owner, future, expired or invalid time, or withheld scope", async () => {
    const bad: Partial<StudyServices>[] = [
      { authority: () => undefined },
      { authority: () => ({ caller: "someone else", registered: approved }) },
      { now: () => approved.issuedMs - 1 },
      { now: () => approved.expiresMs },
      { now: () => NaN },
      { now: () => Infinity },
      { source: () => ({ ...approved, complete: false }) },
      { source: () => ({ source: "wrong", indexRevision: "revision-A", complete: true }) },
    ];
    for (const change of bad) {
      const t = stand();
      Object.assign(t.services, change);
      expect((await t.run()).phase).toBe("refused");
      expect(t.calls).toEqual([]);
    }
  });

  test("a missing or uncertain spend can never start a comparison", async () => {
    for (const mode of ["used", "uncertain", "lost"] as const) {
      const t = stand();
      t.services.claim = async () => {
        if (mode === "lost") throw new Error("PRIVATE-SOURCE");
        return mode;
      };
      const result = await t.run();
      expect(result.verdict).toEqual(refused);
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      expect(t.calls).not.toContain("begin");
    }
  });

  test("a queued operation rechecks access before opening and again before reading", async () => {
    for (const revokedAt of ["claim", "begin", "compare", "release"]) {
      const t = stand();
      t.services.authority = () =>
        t.calls.includes(revokedAt) ? undefined : { caller: t.pin.owner, registered: t.pin };
      const report = await t.run();
      expect(report.verdict).toEqual(refused);
      expect(t.calls.includes("begin")).toBe(revokedAt !== "claim");
      expect(t.calls.includes("compare")).toBe(["compare", "release"].includes(revokedAt));
      if (t.calls.includes("begin")) expect(t.calls.slice(-2)).toEqual(["rollback", "release"]);
    }
  });

  test("an untrusted transaction never reads, but still rolls back and releases", async () => {
    for (const patch of [
      { readOnly: false },
      { complete: false },
      { isolation: "read-committed" },
      { indexRevision: "future" },
      { source: "unrelated" },
    ]) {
      const t = stand();
      Object.assign(t.view, patch);
      expect((await t.run()).verdict).toEqual(refused);
      expect(t.calls).not.toContain("compare");
      expect(t.calls.slice(-2)).toEqual(["rollback", "release"]);
    }
  });

  test("only a single exact boolean pair is evidence, including a genuine mismatch", async () => {
    const mismatch = { ...matched, eligible_matches: false };
    for (const output of [
      undefined,
      null,
      [],
      matched,
      [null],
      [matched, matched],
      [{ inventory_matches: true }],
      [{ ...matched, inventory_matches: 1 }],
      [{ ...matched, eligible_matches: null }],
      [{ ...matched, leak: "PRIVATE" }],
      [mismatch],
    ]) {
      const t = stand();
      t.view.compare = async () => output;
      const report = await t.run();
      expect(report.verdict).toEqual(
        Array.isArray(output) && output[0] === mismatch ? mismatch : refused
      );
      expect(t.calls.slice(-2)).toEqual(["rollback", "release"]);
    }
  });

  test("exceptions in the read or either cleanup step return no details or agreement", async () => {
    for (const method of ["compare", "rollback", "release"] as const) {
      const t = stand();
      t.view[method] = async () => {
        t.calls.push(method);
        throw new Error("PRIVATE-IDENTIFIER");
      };
      const report = await t.run();
      expect(report.verdict).toEqual(refused);
      expect(JSON.stringify(report)).not.toContain("PRIVATE");
      expect(t.calls.slice(-2)).toEqual(["rollback", "release"]);
      expect(report.rollback).toBe(method !== "rollback");
      expect(report.release).toBe(method !== "release");
    }
  });

  test("a false receipt, including loss after a successful read, invalidates both answers", async () => {
    for (const method of ["rollback", "release"] as const) {
      const t = stand();
      t.view[method] = async () => false;
      expect((await t.run()).verdict).toEqual(refused);
    }
  });

  test("the earlier deadline wins and a late response cannot become a result", async () => {
    const t = stand();
    const now = approved.expiresMs - 3;
    t.services.now = () => now;
    const ready = Promise.withResolvers<void>();
    const late = Promise.withResolvers<unknown>();
    const cleaned = Promise.withResolvers<void>();
    let control: AbortSignal | undefined;
    let deadline: number | undefined;
    t.services.begin = async (_, budget) => {
      control = budget.signal;
      deadline = budget.deadlineMs;
      return t.view;
    };
    t.view.compare = async () => {
      ready.resolve();
      return late.promise;
    };
    t.view.release = async () => {
      cleaned.resolve();
      return true;
    };
    const pending = t.run();
    await ready.promise;
    t.expire();
    const stopped = await pending;
    expect(control?.aborted).toBe(true);
    expect(deadline).toBe(approved.expiresMs);
    expect(t.calls[0]).toBe("arm:3");
    expect(stopped.verdict).toEqual(refused);
    expect(stopped.release).toBeNull();
    late.resolve([matched]);
    await cleaned.promise;
    expect(t.calls).toContain("rollback");
    expect(stopped.release).toBeNull();
  });

  test("late responses and cancellation errors never reopen the controller after timeout", async () => {
    for (const reject of [true, false]) {
      const t = stand();
      const entered = Promise.withResolvers<void>();
      const late = Promise.withResolvers<unknown>();
      const cleaned = Promise.withResolvers<void>();
      const probes: string[] = [];
      const { source, authority, now } = t.services;
      t.services.begin = async (_, budget) => {
        budget.signal.addEventListener("abort", () => {
          if (reject) late.reject(new Error("PRIVATE-QUERY-CANCELLED"));
        });
        return t.view;
      };
      t.view.compare = () => {
        entered.resolve();
        return late.promise;
      };
      t.view.release = async () => {
        cleaned.resolve();
        return true;
      };
      const running = t.run();
      await entered.promise;
      t.services.source = () => {
        probes.push("source");
        return source();
      };
      t.services.authority = () => {
        probes.push("authority");
        return authority();
      };
      t.services.now = () => {
        probes.push("now");
        return now();
      };
      t.expire();
      const result = await running;
      expect(result.verdict).toEqual(refused);
      expect(result.release).toBeNull();
      if (!reject) late.resolve([matched]);
      await cleaned.promise;
      // Let the detached observer finish and the runtime report any unhandled rejection.
      await Bun.sleep(0);
      expect(t.calls).toContain("rollback");
      expect(result.release).toBeNull();
      expect(probes).toEqual([]);
    }
  });

  test("invalid approval or clock regression cannot qualify an observation", async () => {
    for (const changed of [
      { limitMs: 0 },
      { cutoffUs: 0 },
      { inventory: "missing" },
      { recipe: "caller-chosen" },
      { issuedMs: 1.5 },
      { expiresMs: Number.MAX_VALUE },
    ]) {
      const t = stand();
      Object.assign(t.pin, changed);
      expect((await createStudyVerifier(t.pin, t.services)()).verdict).toEqual(refused);
      expect(t.calls).toEqual([]);
    }
    const t = stand();
    t.services.now = () => (t.calls.includes("claim") ? origin - 1 : origin);
    expect((await t.run()).verdict).toEqual(refused);
    expect(t.calls).not.toContain("begin");
  });

  test("an expired or changed source cannot be used after a valid start", async () => {
    for (const cause of ["source", "clock", "visibility"]) {
      const t = stand();
      if (cause === "clock") {
        t.services.now = () => (t.calls.includes("compare") ? origin + approved.limitMs : origin);
      } else {
        t.services.source = () => ({
          source: t.calls.includes("compare") && cause === "source" ? "next" : approved.source,
          indexRevision: approved.indexRevision,
          complete: !(t.calls.includes("compare") && cause === "visibility"),
        });
      }
      expect((await t.run()).verdict).toEqual(refused);
      expect(t.calls.slice(-3)).toEqual(["compare", "rollback", "release"]);
    }
  });

  test("a disconnected controller cannot start a queued read", async () => {
    const t = stand();
    const controller = new AbortController();
    t.services.claim = async () => {
      controller.abort(new Error("PRIVATE"));
      return "claimed";
    };
    const result = await createStudyVerifier(approved, t.services)(controller.signal);
    expect(result.verdict).toEqual(refused);
    expect(t.calls).not.toContain("begin");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  test("a disconnect during admission or final cleanup cannot qualify a result", async () => {
    const early = stand();
    const before = new AbortController();
    early.services.authority = () => {
      before.abort();
      return { caller: approved.owner, registered: approved };
    };
    const start = await createStudyVerifier(approved, early.services)(before.signal);

    const late = stand();
    const after = new AbortController();
    late.services.arm = () => () => after.abort();
    const end = await createStudyVerifier(approved, late.services)(after.signal);
    expect([start.verdict, end.verdict]).toEqual([refused, refused]);
    expect(early.calls).toEqual([]);
    expect(late.calls.slice(-3)).toEqual(["compare", "rollback", "release"]);
  });

  test("a failed cancellation receipt never escapes as an error or accepted result", async () => {
    const t = stand();
    t.services.arm = () => () => {
      throw new Error("PRIVATE-TIMER");
    };
    const report = await t.run();
    expect(report.verdict).toEqual(refused);
    expect(report.release).toBe(true);
    expect(JSON.stringify(report)).not.toContain("PRIVATE");
  });

  test("the approval must still hold at return, after the timer is retired", async () => {
    for (const cause of ["withdrawn", "expired"]) {
      const t = stand();
      t.services.arm = () => () => {
        if (cause === "withdrawn") t.services.authority = () => undefined;
        else t.services.now = () => approved.expiresMs;
      };
      const report = await t.run();
      expect(report.verdict).toEqual(refused);
      expect(report.rollback).toBe(true);
      expect(report.release).toBe(true);
    }
  });

  test("a source check that outlasts approval cannot start the read", async () => {
    const t = stand();
    t.services.source = () => {
      if (t.calls.includes("claim")) t.services.now = () => approved.expiresMs;
      return { source: approved.source, indexRevision: approved.indexRevision, complete: true };
    };
    expect((await t.run()).verdict).toEqual(refused);
    expect(t.calls).not.toContain("begin");
  });

  test("a future reference and ambiguous identifiers cannot qualify as a registration", async () => {
    const t = stand();
    const check = createStudyVerifier({ ...t.pin, owner: " observer " }, t.services);
    expect((await check()).phase).toBe("refused");
    expect(t.calls).toEqual([]);
    t.pin.cutoffUs = (approved.issuedMs + 1) * 1000;
    expect((await createStudyVerifier(t.pin, t.services)()).phase).toBe("refused");
    expect(t.calls).toEqual([]);
  });

  test("one verifier latches an uncertain claim even if the collaborator changes", async () => {
    const t = stand();
    const check = createStudyVerifier(t.pin, t.services);
    t.services.claim = async () => "uncertain";
    expect((await check()).phase).toBe("claiming");
    t.services.claim = async () => "claimed";
    expect((await check()).verdict).toEqual(refused);
    expect(t.calls).not.toContain("begin");
  });

  test("a repeated or competing observation cannot reuse a spent permit", async () => {
    const t = stand();
    const claimed = new Set<string>();
    t.services.claim = async (binding) => {
      if (claimed.has(binding.permit)) return "used";
      claimed.add(binding.permit);
      return "claimed";
    };
    const attempts = await Promise.all([t.run(), t.run()]);
    expect(attempts.map((a) => a.verdict)).toEqual([matched, refused]);
    expect((await t.run()).verdict).toEqual(refused);
    expect(t.calls.filter((x) => x === "compare")).toHaveLength(1);
  });
});
