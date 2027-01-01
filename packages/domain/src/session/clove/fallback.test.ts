import { describe, expect, test } from "bun:test";
import { confirmFallbackHead, confirmFallbackTarget } from "./completion";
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

describe("ordinary repair target", () => {
  const target = {
    id,
    logicalPath: dir,
    branchName: "task/mt-123",
    repository: "https://example.com/owner/repo.git",
    commit: "a".repeat(40),
  };
  const clean = {
    "rev-parse --verify HEAD": target.commit,
    "symbolic-ref HEAD": `refs/heads/${target.branchName}`,
    "remote get-url --all origin": target.repository,
    "remote get-url --push --all origin": target.repository,
    "rev-parse --revs-only MERGE_HEAD": "",
    "ls-files --unmerged -z": "",
  };
  function verify(changed?: string, check = confirmFallbackTarget) {
    return check(dir, target, async (...args: string[]) => {
      const key = args.join(" ") as keyof typeof clean;
      if (!(key in clean)) throw new Error("Unexpected git read");
      const value = key === changed ? "b".repeat(40) : clean[key];
      return value ? `${value}\n` : "";
    });
  }
  test.each(Object.keys(clean))(
    "rollback still checks the checkout identity for %s",
    async (key) => {
      const check = verify(key, confirmFallbackHead);
      if (key.includes("MERGE_HEAD") || key.includes("--unmerged")) {
        await expect(check).resolves.toBeUndefined();
      } else {
        await expect(check).rejects.toThrow(/workspace|fallback/);
      }
    }
  );
  test("accepts the expected branch and exact checkout", async () => {
    await expect(verify()).resolves.toBeUndefined();
  });
  test.each(Object.keys(clean))("rejects a change to %s", async (key) => {
    await expect(verify(key)).rejects.toThrow(/workspace|fallback|pending merge/);
  });
});
