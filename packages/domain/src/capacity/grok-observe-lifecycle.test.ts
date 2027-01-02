import { describe, expect, test } from "bun:test";
import {
  acquireGrokRead,
  emptyGrokLifecycle,
  finishGrokRead,
  type GrokLifecycleState,
} from "./grok-observe-lifecycle";

describe("Grok owned read lifecycle", () => {
  test("a healthy sample releases the next observation after cleanup", () => {
    const started = acquireGrokRead(emptyGrokLifecycle(), 1_000);
    expect(started.allowed).toBe(true);
    const done = finishGrokRead(started.state, {
      clientExited: true,
      helperAlive: false,
      interrupted: false,
    });
    expect(done.cleanup).toBe("witnessed");
    expect(acquireGrokRead(done.state, 2_000).allowed).toBe(true);
  });

  test("a surviving helper after client return blocks the next acquisition", () => {
    const started = acquireGrokRead(emptyGrokLifecycle(), 1_000);
    const lingering = finishGrokRead(started.state, {
      clientExited: true,
      helperAlive: true,
      interrupted: false,
    });
    expect(lingering.cleanup).toBe("pending");
    const next = acquireGrokRead(lingering.state, 2_000);
    expect(next.allowed).toBe(false);
    expect(next.spawned).toBe(false);
  });

  test("a second request during uncertainty does not start another process", () => {
    const started = acquireGrokRead(emptyGrokLifecycle(), 1_000);
    const again = acquireGrokRead(started.state, 1_100);
    expect(again.allowed).toBe(false);
    expect(again.spawned).toBe(false);
    expect(again.state.attemptId).toBe(started.state.attemptId);
  });

  test("an interrupted read without a cleanup witness stays unavailable", () => {
    const started = acquireGrokRead(emptyGrokLifecycle(), 1_000);
    const interrupted = finishGrokRead(started.state, {
      clientExited: false,
      helperAlive: null,
      interrupted: true,
    });
    expect(interrupted.cleanup).toBe("missing");
    expect(acquireGrokRead(interrupted.state, 2_000).allowed).toBe(false);
  });

  test("delayed shutdown still owns the attempt until the helper is gone", () => {
    const started = acquireGrokRead(emptyGrokLifecycle(), 1_000);
    const waiting = finishGrokRead(started.state, {
      clientExited: true,
      helperAlive: true,
      interrupted: false,
    });
    const later: GrokLifecycleState = waiting.state;
    const cleared = finishGrokRead(later, {
      clientExited: true,
      helperAlive: false,
      interrupted: false,
    });
    expect(cleared.cleanup).toBe("witnessed");
    expect(acquireGrokRead(cleared.state, 50_000).allowed).toBe(true);
  });

  test("restart with a pending attempt does not launch a second client", () => {
    const pending = acquireGrokRead(emptyGrokLifecycle(), 1_000).state;
    const restarted = acquireGrokRead(pending, 9_000);
    expect(restarted.allowed).toBe(false);
    expect(restarted.spawned).toBe(false);
  });
});
