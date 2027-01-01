import { describe, expect, test } from "bun:test";
import { readMigrationSources } from "./migration-preview-source";
import {
  commitUnusableSnapshot,
  includeInvalidLocalConfig,
  referenceMissingGraphLayer,
  withMigrationRepo,
} from "./test-utils/migration-preview-repository";

describe("migration source reader", () => {
  for (const kind of ["empty", "broken", "object", "lineage", "unavailable"] as const) {
    test(`rejects a candidate snapshot with the expected path but ${kind} content`, async () => {
      await withMigrationRepo(async (repo) => {
        const head = commitUnusableSnapshot(repo.repo, kind);
        await expect(readMigrationSources({ ...repo, head })).rejects.toThrow();
      });
    });
  }

  test("only the pinned objects and refs matter, even with a local config include", async () => {
    await withMigrationRepo(async (repo) => {
      includeInvalidLocalConfig(repo.repo);
      const { before, after, verify } = await readMigrationSources(repo);
      expect(before.sql.size).toBe(1);
      expect(after.sql.size).toBe(2);
      expect(await verify()).toBeUndefined();
      await expect(readMigrationSources({ ...repo, origin: repo.root })).rejects.toThrow();
    }, true);
  });

  test("reads the pinned commits when a borrowed commit graph layer is gone", async () => {
    await withMigrationRepo(async (repo) => {
      referenceMissingGraphLayer(repo.repo);
      const { before, after, verify } = await readMigrationSources(repo);
      expect(before.sql.size).toBe(1);
      expect(after.sql.get("0001_new_table.sql")).toBe("CREATE TABLE additions (name text);\n");
      expect(await verify()).toBeUndefined();
      await expect(readMigrationSources({ ...repo, head: repo.base })).rejects.toThrow();
    }, true);
  });

  test("reads committed blobs and ignores working files without changing the checkout", async () => {
    await withMigrationRepo(async (repo) => {
      const { before, after, verify } = await readMigrationSources(repo);
      expect(before.sql.size).toBe(1);
      expect(after.sql.size).toBe(2);
      expect(after.sql.get("0001_new_table.sql")).toBe("CREATE TABLE additions (name text);\n");
      expect(after.journal).toContain("0001_new_table");
      expect(repo.readHead()).toBe(repo.head);
      expect(await verify()).toBeUndefined();
    });
  });

  test("checks origin, branch, pinned IDs and the head again after classification", async () => {
    await withMigrationRepo(async (repo) => {
      const { verify } = await readMigrationSources(repo);
      for (const drift of [
        { origin: "different" },
        { branch: "main" },
        { head: repo.base },
        { base: repo.head },
        { head: "HEAD" },
        { base: "-h" },
        { head: repo.head.slice(0, 9) },
      ]) {
        await expect(readMigrationSources({ ...repo, ...drift })).rejects.toThrow();
      }
      repo.amendTree("stray");
      await expect(verify()).rejects.toThrow();
    });
  });

  test("only borrows Git objects from the installed project's verified main checkout", async () => {
    await withMigrationRepo(async (repo) => {
      const { before, after, verify } = await readMigrationSources(repo);
      expect(before.sql.size).toBe(1);
      expect(after.sql.size).toBe(2);
      expect(await verify()).toBeUndefined();
      await expect(readMigrationSources({ ...repo, reference: undefined })).rejects.toThrow();
      await expect(readMigrationSources({ ...repo, reference: repo.origin })).rejects.toThrow();
      repo.detachReference();
      await expect(verify()).rejects.toThrow();
    }, true);
  });

  for (const kind of [
    "symlink",
    "reviewer",
    "snapshot",
    "stray",
    "orphan",
    "missing",
    "code",
  ] as const) {
    const change = kind === "missing" ? "a missing snapshot" : `an unexpected ${kind} change`;
    test(`refuses ${change} without returning a partial delta`, async () => {
      await withMigrationRepo(async (repo) => {
        const head = repo.amendTree(kind);
        await expect(readMigrationSources({ ...repo, head })).rejects.toThrow();
      });
    });
  }
});
