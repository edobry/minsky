import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { migrationAssetDigest, type DigestFs } from "./native-asset-digest";

const root = join("embedded", "storage", "migrations", "pg");
const at = (relative: string) => join(root, ...relative.split("/"));

/** In-memory tree keyed by platform-native path. Directories are inferred from the paths. */
function fakeFs(files: Record<string, string>): DigestFs {
  const paths = Object.keys(files).map((relative) => at(relative));
  const byPath = new Map(Object.entries(files).map(([relative, text]) => [at(relative), text]));
  return {
    readdir: (dir) => {
      const prefix = join(dir, "x").slice(0, -1);
      const names = new Set(
        paths
          .filter((p) => p.startsWith(prefix))
          .map((p) => p.slice(prefix.length).split(/[\\/]/)[0])
      );
      return [...names].filter((n): n is string => n !== undefined).sort();
    },
    isDirectory: (path) => paths.some((p) => p.startsWith(join(path, "x").slice(0, -1))),
    read: (path) => {
      const content = byPath.get(path);
      if (content === undefined) throw new Error(`missing ${path}`);
      return new TextEncoder().encode(content);
    },
  };
}

const JOURNAL = "meta/_journal.json";
const BOOTSTRAP_SQL = "bootstrap/full-schema.sql";
const BOOTSTRAP_META = "bootstrap/meta.json";
const REQUIRED_FILES = [JOURNAL, BOOTSTRAP_SQL, BOOTSTRAP_META];

const complete: Record<string, string> = {
  [JOURNAL]: '{"entries":[]}',
  "0000_init.sql": "CREATE TABLE a();",
  [BOOTSTRAP_SQL]: "CREATE TABLE b();",
  [BOOTSTRAP_META]: '{"version":1}',
  "meta/0000_snapshot.json": "authoring snapshot, not shipped",
};

describe("migrationAssetDigest", () => {
  test("is stable for identical bytes and ignores unshipped authoring snapshots", () => {
    const withoutSnapshot = { ...complete };
    delete withoutSnapshot["meta/0000_snapshot.json"];
    expect(migrationAssetDigest(root, fakeFs(complete))).toBe(
      migrationAssetDigest(root, fakeFs(withoutSnapshot))
    );
  });

  test("changes when any shipped byte changes", () => {
    const base = migrationAssetDigest(root, fakeFs(complete));
    for (const key of [...REQUIRED_FILES, "0000_init.sql"]) {
      expect(migrationAssetDigest(root, fakeFs({ ...complete, [key]: "tampered" }))).not.toBe(base);
    }
  });

  test("throws naming the file when the journal, bootstrap SQL or bootstrap metadata is missing", () => {
    for (const key of REQUIRED_FILES) {
      const partial = { ...complete };
      delete partial[key];
      expect(() => migrationAssetDigest(root, fakeFs(partial))).toThrow(key);
    }
  });
});
