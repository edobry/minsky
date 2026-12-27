import { describe, expect, test } from "bun:test";
import { beginFallback, readFallbackSetup, type FallbackFiles } from "./fallback";

const id = "850e7ec7-2bc9-4d43-bb18-ce9ca0a04d5b";
const dir = "/mock/worker";
const source = "ordinary";
const ready = { source, ready: true, reason: "image" } as const;
const invalid = { source, ready: false, reason: "verification" } as const;

function receipt() {
  const files = new Map<string, string>();
  const storage: FallbackFiles = {
    read: (path) => files.get(path),
    create(path, text) {
      if (files.has(path)) throw new Error("Existing state");
      files.set(path, text);
    },
    replace(path, expected, next) {
      if (files.get(path) !== JSON.stringify(expected)) throw new Error("Changed state");
      files.set(path, JSON.stringify(next));
    },
  };
  return storage;
}

describe("ordinary fallback setup", () => {
  test("leaves a legacy checkout alone, including when another copy has a receipt", () => {
    const files = receipt();
    beginFallback(id, dir, files);
    expect(readFallbackSetup(id, "/other", files)).toBeUndefined();
  });

  test("a retry sees only the recorded outcome for its own copy", () => {
    const files = receipt();
    const finish = beginFallback(id, dir, files);
    expect(readFallbackSetup(id, dir, files)).toEqual({ source, ready: false, reason: "pending" });
    finish(ready);
    expect(readFallbackSetup(id, dir, files)).toEqual(ready);
    expect(readFallbackSetup("other", dir, files)).toEqual(invalid);
    expect(() => finish(ready)).toThrow("Changed state");
  });

  test("never reports malformed or unreadable state as ready or as a legacy checkout", () => {
    for (const read of [
      () => "{",
      () => JSON.stringify({ id, ...ready, ready: "yes" }),
      () => JSON.stringify({ id, ...ready, source: "clove" }),
      () => JSON.stringify({ id, ...ready, reason: "pending" }),
      () => {
        throw new Error("unreadable");
      },
    ]) {
      expect(readFallbackSetup(id, dir, { read })).toEqual(invalid);
    }
  });
});
