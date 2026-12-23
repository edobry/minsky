import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Filesystem reads injected so the digest can be tested without a real tree. */
export interface DigestFs {
  readdir(path: string): string[];
  isDirectory(path: string): boolean;
  read(path: string): Uint8Array;
}

const realFs: DigestFs = {
  readdir: (path) => readdirSync(path),
  isDirectory: (path) => statSync(path).isDirectory(),
  read: (path) => readFileSync(path),
};

/** Files an executable must carry for a fresh database to bootstrap and migrate. */
const REQUIRED = [
  "meta/_journal.json",
  "bootstrap/full-schema.sql",
  "bootstrap/meta.json",
] as const;

/** Relative paths use "/" as identity on every platform; reads convert via path.join. */
function isShipped(relative: string): boolean {
  return (
    relative.endsWith(".sql") ||
    relative === "meta/_journal.json" ||
    relative === "bootstrap/meta.json"
  );
}

function listShipped(dir: string, fs: DigestFs, relative: string[] = []): string[] {
  const found: string[] = [];
  for (const name of fs.readdir(join(dir, ...relative)).sort()) {
    const next = [...relative, name];
    if (fs.isDirectory(join(dir, ...next))) found.push(...listShipped(dir, fs, next));
    else if (isShipped(next.join("/"))) found.push(next.join("/"));
  }
  return found;
}

/**
 * SHA-256 over the shipped migration payload (journal, SQL, bootstrap SQL and
 * metadata): relative path, length, then bytes for each file, in sorted order.
 * Throws naming the file when the journal, bootstrap SQL or bootstrap metadata
 * is absent from the enumerated list, so an executable built without its
 * payload cannot produce a digest.
 */
export function migrationAssetDigest(dir: string, fs: DigestFs = realFs): string {
  const shipped = listShipped(dir, fs);
  for (const required of REQUIRED) {
    if (!shipped.includes(required)) {
      throw new Error(`Native migration payload is missing ${required}`);
    }
  }
  const hash = createHash("sha256");
  for (const relative of shipped) {
    const bytes = fs.read(join(dir, ...relative.split("/")));
    hash.update(JSON.stringify([relative, bytes.length]));
    hash.update(bytes);
  }
  return hash.digest("hex");
}
