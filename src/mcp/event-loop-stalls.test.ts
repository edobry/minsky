import { describe, expect, test } from "bun:test";
import {
  ActivityLedger,
  STALL_THRESHOLD_MS,
  createStallDetector,
  formatStall,
  type EventLoopStall,
} from "./event-loop-stalls";

const INSTALL = "session.start";
const WAIT = "session.pr.wait-for-review";

/** A detector on a clock the test moves by hand. */
function setup() {
  const clock = { nowMs: 0, cpuMs: 0 };
  const stalls: EventLoopStall[] = [];
  const ledger = new ActivityLedger(() => clock.nowMs);
  const check = createStallDetector({
    ledger,
    report: (stall) => stalls.push(stall),
    nowMs: () => clock.nowMs,
    cpuMs: () => clock.cpuMs,
  });
  const checkAfter = (elapsedMs: number, cpuMs = 0) => {
    clock.nowMs += elapsedMs;
    clock.cpuMs += cpuMs;
    check();
  };
  return { clock, stalls, ledger, checkAfter };
}

describe("createStallDetector", () => {
  test("reports nothing while checks run on time or a little late", () => {
    const { stalls, checkAfter } = setup();

    checkAfter(250);
    checkAfter(250 + STALL_THRESHOLD_MS - 1);

    expect(stalls).toEqual([]);
  });

  test("reports how long the loop was held, the CPU used and what was running", () => {
    const { clock, stalls, ledger, checkAfter } = setup();
    ledger.begin(WAIT);
    checkAfter(250, 40);
    clock.nowMs += 100;
    ledger.begin(INSTALL);

    checkAfter(26_150, 12);

    expect(stalls).toEqual([
      {
        stalledMs: 26_000,
        cpuMs: 12,
        activities: [
          { name: INSTALL, elapsedMs: 26_150 },
          { name: WAIT, elapsedMs: 26_500 },
        ],
      },
    ]);
  });

  test("names work that blocked the loop and ended before the check could run", () => {
    const { clock, stalls, ledger, checkAfter } = setup();
    const end = ledger.begin(INSTALL);
    clock.nowMs += 3_000;
    end();

    checkAfter(0);

    expect(stalls[0]?.activities).toEqual([{ name: INSTALL, elapsedMs: 3_000 }]);
  });

  test("does not blame a later stall on work that ended before it", () => {
    const { stalls, ledger, checkAfter } = setup();
    ledger.begin(INSTALL)();
    checkAfter(250);

    checkAfter(5_000);

    expect(stalls).toHaveLength(1);
    expect(stalls[0]?.activities).toEqual([]);
  });

  test("measures each stall from the check before it", () => {
    const { stalls, checkAfter } = setup();

    checkAfter(2_250, 1_900);
    checkAfter(250, 10);
    checkAfter(3_250, 5);

    expect(stalls.map(({ stalledMs, cpuMs }) => ({ stalledMs, cpuMs }))).toEqual([
      { stalledMs: 2_000, cpuMs: 1_900 },
      { stalledMs: 3_000, cpuMs: 5 },
    ]);
  });
});

describe("ActivityLedger", () => {
  test("tracks a job until it settles, also when it fails", async () => {
    const ledger = new ActivityLedger(() => 0);

    const failure = await ledger
      .track("startup-transcript-ingest", () => Promise.reject(new Error("no database")))
      .catch((error: unknown) => error);

    expect(failure).toEqual(new Error("no database"));
    expect(ledger.collect()).toEqual([{ name: "startup-transcript-ingest", elapsedMs: 0 }]);
    expect(ledger.collect()).toEqual([]);
  });

  test("keeps a bounded number of finished activities when nothing collects them", () => {
    const ledger = new ActivityLedger(() => 0);

    for (let i = 0; i < 500; i++) ledger.begin(`call-${i}`)();

    const names = ledger.collect().map(({ name }) => name);
    expect(names).toHaveLength(100);
    expect(names).toContain("call-499");
  });
});

describe("formatStall", () => {
  test("is one line, however much was running", () => {
    const activities = Array.from({ length: 14 }, (_, i) => ({ name: `tool.${i}`, elapsedMs: i }));

    const line = formatStall({ stalledMs: 1_500, cpuMs: 0, activities }, new Date(0));

    expect(line).not.toContain("\n");
    expect(line).toContain("1970-01-01T00:00:00.000Z");
    expect(line).toContain("tool.9");
    expect(line).not.toContain("tool.10");
    expect(line).toContain("4 more");
  });
});
