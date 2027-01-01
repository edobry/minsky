import { describe, expect, test } from "bun:test";
import {
  compareFallbackInputs,
  confirmFallbackHead,
  confirmFallbackInputs,
  confirmFallbackTarget,
  confirmRevision,
} from "./completion";
import { beginFallback, fallbackRepair, readFallbackSetup, type FallbackFiles } from "./fallback";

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

  test("an ordinary repair always requires the private installer without reading an image", async () => {
    const files = receipt();
    beginFallback(id, dir, files)({ source, ready: false, reason: "install" });
    const repair = fallbackRepair(id, dir, {
      files,
      verifyHead: confirmFallbackHead,
      verifyTarget: confirmFallbackTarget,
      verify: confirmFallbackInputs,
    });
    expect(await repair?.compare(dir, "a".repeat(40), "b".repeat(40))).toBe("unsupported-install");
  });

  test("a ready ordinary fallback refreshes from the last installed commit", async () => {
    const files = receipt();
    const installed = "a".repeat(40);
    const head = "b".repeat(40);
    beginFallback(id, dir, files)({ source, ready: true, reason: "image" }, installed);
    const repair = fallbackRepair(id, dir, {
      files,
      verifyHead: async () => {},
      verifyTarget: async () => {},
      verify: async () => {},
    });
    const claim = await repair?.begin({
      id,
      logicalPath: dir,
      branchName: "task/mt-123",
      repository: "https://example.com/owner/repo.git",
      commit: head,
    });
    expect(claim?.installedCommit).toBe(installed);
  });

  test("source-only updates can reuse an ordinary install without trusting an image", async () => {
    const from = "a".repeat(40);
    const to = "b".repeat(40);
    const changes = async (paths: string) =>
      compareFallbackInputs(dir, from, to, async (...args) => {
        expect(args).toEqual(["diff", "--no-renames", "--name-only", "-z", from, to, "--"]);
        return paths;
      });
    expect(await changes("src/index.ts\0")).toBe("matching-inputs");
    expect(await changes("README.md\0packages/ui/package.json\0")).toBe("inputs-changed");
    expect(await changes("bun.lock\0")).toBe("inputs-changed");
    await expect(changes("incomplete")).rejects.toThrow();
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
  // An ordinary checkout can have a different lockfile and a tracked source link.
  // Its install still has to correspond to the files on disk and in the index.
  const manifest = "package.json";
  const lockfile = "pnpm-lock.yaml";
  const blob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
  function ordinary(changed?: string) {
    const names = [manifest, lockfile];
    const git = async (...args: string[]) => {
      const command = args.join(" ");
      if (command in clean) {
        const value = clean[command as keyof typeof clean];
        return value ? `${value}\n` : "";
      }
      if (args[0] === "ls-tree") {
        return [
          ...names.map((name) => `100644 blob ${blob}\t${name}\0`),
          `120000 blob ${blob}\tdoc-link\0`,
        ].join("");
      }
      if (command === "ls-files --stage -z") {
        const oid = changed === "index" ? target.commit : blob;
        return [
          ...names.map((name) => `100644 ${oid} 0\t${name}\0`),
          `120000 ${blob} 0\tdoc-link\0`,
        ].join("");
      }
      throw new Error("Unexpected git read");
    };
    const disk = {
      entries: async () => names.map((name) => ({ name, kind: "file" })),
      read: async (path: string) => ({
        mode: 0o644,
        bytes: new TextEncoder().encode(path === `${dir}/${changed}` ? "changed" : ""),
      }),
    };
    return { disk, git };
  }

  test("ordinary input checks accept this checkout but keep the image checks strict", async () => {
    const { disk, git } = ordinary();
    await expect(confirmRevision(dir, target, false, git, undefined, disk)).rejects.toThrow(
      "seed entry"
    );
    await expect(confirmFallbackInputs(dir, target, git, disk)).resolves.toBeUndefined();
  });
  test.each([manifest, lockfile, "index"])(
    "an ordinary repair refuses drift in %s",
    async (changed) => {
      const { disk, git } = ordinary(changed);
      await expect(confirmFallbackInputs(dir, target, git, disk)).rejects.toThrow(/install input/);
    }
  );

  test("accepts the expected branch and exact checkout", async () => {
    await expect(verify()).resolves.toBeUndefined();
  });
  test.each(Object.keys(clean))("rejects a change to %s", async (key) => {
    await expect(verify(key)).rejects.toThrow(/workspace|fallback|pending merge/);
  });
});
