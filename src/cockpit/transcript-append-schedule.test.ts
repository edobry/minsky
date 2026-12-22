import { describe, expect, test } from "bun:test";

import { TranscriptAppendSchedule } from "./transcript-append-schedule";

/** A clock whose timers run only when a test moves it. */
class Clock {
  nowMs = 0;
  private timers: Array<{ at: number; run: () => Promise<void> }> = [];
  readonly now = (): number => this.nowMs;
  readonly startTimer = (run: () => Promise<void>, ms: number): (() => void) => {
    const timer = { at: this.nowMs + ms, run };
    this.timers.push(timer);
    return () => void (this.timers = this.timers.filter((other) => other !== timer));
  };
  async pass(seconds: number): Promise<void> {
    this.nowMs += seconds * 1_000;
    const over = this.timers.filter(({ at }) => at <= this.nowMs);
    this.timers = this.timers.filter(({ at }) => at > this.nowMs);
    await Promise.all(over.map(({ run }) => run()));
  }
}

function setUp(append?: (chat: string) => Promise<void>) {
  const clock = new Clock();
  const appends: string[] = [];
  const schedule = new TranscriptAppendSchedule(
    async (chat) => {
      appends.push(`${chat} at ${clock.nowMs / 1_000} s`);
      await append?.(chat);
    },
    clock.startTimer,
    clock.now
  );
  return { clock, appends, schedule };
}

describe("TranscriptAppendSchedule", () => {
  test("appends once a chat has been quiet for a minute", async () => {
    const { clock, appends, schedule } = setUp();
    schedule.linesStored("a");
    await clock.pass(50);
    schedule.linesStored("a");
    await clock.pass(50);
    expect(appends).toEqual([]);

    await clock.pass(10);
    expect(appends).toEqual(["a at 110 s"]);
    await clock.pass(600);
    expect(appends).toHaveLength(1);
  });

  test("appends after five minutes at the latest, and starts anew after it", async () => {
    const { clock, appends, schedule } = setUp();
    for (let second = 0; second < 600; second += 10) {
      schedule.linesStored("busy");
      await clock.pass(10);
    }
    expect(appends).toEqual(["busy at 300 s", "busy at 600 s"]);
  });

  test("appends one chat after the other, also when one fails", async () => {
    let running = 0;
    let most = 0;
    const { clock, appends, schedule } = setUp(async (chat) => {
      most = Math.max(most, ++running);
      await Promise.resolve();
      running--;
      if (chat === "a") throw new Error("the database is away");
    });
    for (const chat of ["a", "b", "c"]) schedule.linesStored(chat);
    await clock.pass(60);

    expect(appends).toHaveLength(3);
    expect(most).toBe(1);
  });

  test("gives up an append that hangs, and goes on with the next chat", async () => {
    const { clock, appends, schedule } = setUp(async (chat) => {
      if (chat === "hangs") await new Promise<never>(() => {});
    });
    schedule.linesStored("hangs");
    schedule.linesStored("next");
    void clock.pass(60);
    await Bun.sleep(0);
    expect(appends).toEqual(["hangs at 60 s"]);

    await clock.pass(300);
    await Bun.sleep(0);
    expect(appends).toEqual(["hangs at 60 s", "next at 360 s"]);
  });

  test("appends nothing after it was stopped", async () => {
    const { clock, appends, schedule } = setUp();
    schedule.linesStored("a");
    schedule.stop();
    await clock.pass(600);
    expect(appends).toEqual([]);
  });
});
