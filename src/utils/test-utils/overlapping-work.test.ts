import { describe, expect, test } from "bun:test";
import { overlappingWork } from "./overlapping-work";

/** Work that ends when the test says so, and records its start in `started`. */
function controlled(started: string[], name: string) {
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  const task = async () => {
    started.push(name);
    await ended;
    return name;
  };
  return { task, end: () => end() };
}

/** Let work that can start or end now do so. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const overlap = overlappingWork(3);

describe("overlappingWork", () => {
  test("starts nothing before a result is asked for, then as much as the limit allows", async () => {
    const started: string[] = [];
    const [a, b, c] = ["a", "b", "c"].map((name) => controlled(started, name));
    if (!a || !b || !c) throw new Error("unreachable");
    const results = [overlap(a.task, 2), overlap(b.task), overlap(c.task)];
    await settled();
    expect(started).toEqual([]);

    const first = results[0]?.();
    await settled();
    // `a` counts for two processes, so `c` has to wait for one of the others.
    expect(started).toEqual(["a", "b"]);
    b.end();
    await settled();
    expect(started).toEqual(["a", "b", "c"]);

    a.end();
    c.end();
    expect(await first).toBe("a");
    expect(await Promise.all(results.map((result) => result()))).toEqual(["a", "b", "c"]);
    expect(started).toEqual(["a", "b", "c"]);
  });

  test("starts the work that a test is waiting for first", async () => {
    const started: string[] = [];
    const [a, b] = ["a", "b"].map((name) => controlled(started, name));
    if (!a || !b) throw new Error("unreachable");
    const early = overlap(a.task, 3);
    const late = overlap(b.task, 3);
    const result = late();
    b.end();
    a.end();
    expect(await result).toBe("b");
    expect(await early()).toBe("a");
    expect(started).toEqual(["b", "a"]);
  });

  test("a failure reaches the caller that asks for the result, and frees its place", async () => {
    const failing = overlap(() => {
      throw new Error("did not start");
    }, 3);
    const next = overlap(async () => "ran", 3);
    expect(await next()).toBe("ran");
    await settled();
    await expect(failing()).rejects.toThrow("did not start");
  });

  test("rejects work that could never start", () => {
    expect(() => overlap(async () => "never", 4)).toThrow("exceed the limit");
  });
});
