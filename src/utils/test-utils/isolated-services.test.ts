import { describe, expect, test } from "bun:test";
import { stopIsolatedChildren } from "./isolated-services";

const KILL = "SIGKILL";

/** An exit is delivered only once. Fail immediately if cleanup waits for a past one. */
class ControlledChild {
  readonly signals: string[] = [];
  readonly signaled = Promise.withResolvers<void>();
  private listener?: () => void;

  constructor(private readonly live: Set<ControlledChild>) {
    live.add(this);
  }

  on(event: "exit", listener: () => void): void {
    if (!this.live.has(this)) throw new Error(`Subscribed to ${event} after the child exited`);
    this.listener = listener;
  }

  kill(signal: string): boolean {
    this.signals.push(signal);
    this.signaled.resolve();
    return this.live.has(this);
  }

  exit(): void {
    this.live.delete(this);
    this.listener?.();
  }
}

function fixture() {
  const live = new Set<ControlledChild>();
  const remainingAtRemoval: number[] = [];
  return {
    start: () => new ControlledChild(live),
    stop: () => stopIsolatedChildren(live, () => remainingAtRemoval.push(live.size)),
    remainingAtRemoval,
  };
}

describe("stopping isolated services", () => {
  // mt#6671: the second child can exit while stop is still waiting on the first.
  test("does not wait for or signal a child that left during another child's shutdown", async () => {
    const services = fixture();
    const first = services.start();
    const second = services.start();

    const stopped = services.stop();
    await first.signaled.promise;
    second.exit();
    expect(services.remainingAtRemoval).toEqual([]);
    first.exit();
    await stopped;

    expect(first.signals).toEqual([KILL]);
    expect(second.signals).toEqual([]);
    expect(services.remainingAtRemoval).toEqual([0]);
  });

  test("waits for each live child to exit before removing its home", async () => {
    const services = fixture();
    const first = services.start();
    const second = services.start();

    const stopped = services.stop();
    await first.signaled.promise;
    expect(second.signals).toEqual([]);
    first.exit();
    await second.signaled.promise;
    expect(services.remainingAtRemoval).toEqual([]);
    second.exit();
    await stopped;

    expect(first.signals).toEqual([KILL]);
    expect(second.signals).toEqual([KILL]);
    expect(services.remainingAtRemoval).toEqual([0]);
  });

  test("leaves an already exited child alone, including on repeated cleanup", async () => {
    const services = fixture();
    const gone = services.start();
    gone.exit();

    await services.stop();
    await services.stop();

    expect(gone.signals).toEqual([]);
    expect(services.remainingAtRemoval).toEqual([0, 0]);
  });
});
