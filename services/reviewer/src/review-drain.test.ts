import { describe, expect, test } from "bun:test";
import { ReviewDrain, providerDeadline } from "./review-drain";

describe("ReviewDrain", () => {
  test("tracks detached work registered by an admitted review", async () => {
    const drain = new ReviewDrain();
    const saved = Promise.withResolvers<void>();
    const review = drain.review(async () => {
      await Promise.resolve();
      drain.follow(saved.promise);
    });
    const stop = drain.close(5000);
    expect(drain.closed).toBe(true);
    await review;
    expect(drain.inflightCount).toBe(0);
    expect(drain.pending).toBe(1);
    saved.resolve();
    expect(await stop).toBe("drained");
  });

  test("interrupts only the stalled app's provider on deadline and rejects late launches", async () => {
    const drain = new ReviewDrain();
    const other = new ReviewDrain();
    const active = Promise.withResolvers<void>();
    const killed: string[] = [];
    const launch = (name: string) => async () => {
      await Promise.resolve();
      providerDeadline()?.addEventListener("abort", () => killed.push(name));
      await active.promise;
    };
    const first = drain.review(launch("first"));
    const second = other.review(launch("second"));
    try {
      expect(await drain.close(1)).toBe("timed_out");
      expect(killed).toEqual(["first"]);
      await expect(drain.review(launch("late"))).rejects.toThrow("interrupted");
    } finally {
      active.resolve();
      await Promise.all([first, second]);
    }
  });

  test("a hold starts no more reviews, but lets the running ones and other work go on", async () => {
    const work = new ReviewDrain();
    const running = Promise.withResolvers<string>();
    const review = work.review(() => running.promise);
    expect(work.startsReviews).toBe(true);

    work.hold();
    expect(work.startsReviews).toBe(false);
    // Requests are still admitted, so that they can be recorded.
    expect(work.closed).toBe(false);
    expect(work.inflightCount).toBe(1);

    running.resolve("done");
    expect(await review).toBe("done");
    expect(work.busyCount).toBe(0);
  });

  test("a shutdown starts no more reviews either", async () => {
    const work = new ReviewDrain();
    await work.close(1_000);
    expect(work.startsReviews).toBe(false);
  });
});
