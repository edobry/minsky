/** Isolated Git objects for the migration reader. The remote is a local fixture. */
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, git, identify, makeRoot } from "@minsky/domain/git/test-utils/odd-names-repo";

const migrations = "packages/domain/src/storage/migrations/pg";
const journal = `${migrations}/meta/_journal.json`;
const first = { tag: "0000_initial", idx: 0, when: 100, version: "7", breakpoints: true };
const next = { ...first, tag: "0001_new_table", idx: 1, when: 200 };
const format = (entries: (typeof first)[]) =>
  JSON.stringify({ version: "7", dialect: "postgresql", entries });
const nextFile = `${migrations}/${next.tag}.sql`;

const parentId = "116842b2-4ff6-4772-a264-f70e7df35ac1";
const candidateId = "861cfd70-46ba-4926-bb6f-3ae025468ff1";
const snapshot = (id: string, prevId: string) =>
  JSON.stringify({
    id,
    prevId,
    version: "7",
    dialect: "postgresql",
    tables: {},
    enums: {},
    schemas: {},
    sequences: {},
    roles: {},
    policies: {},
    views: {},
    _meta: { columns: {}, schemas: {}, tables: {} },
  });
const proposedSnapshot = `${migrations}/meta/0001_snapshot.json`;

export function commitUnusableSnapshot(
  repo: string,
  kind: "empty" | "broken" | "object" | "lineage" | "unavailable"
) {
  if (kind === "unavailable") {
    // Move only this fixture's unique loose blob. Its committed tree entry remains intact.
    const hash = git(repo, "rev-parse", `HEAD:${proposedSnapshot}`);
    if (!/^[0-9a-f]{40}$/.test(hash)) throw new Error("Expected a fixture blob");
    renameSync(
      join(repo, ".git/objects", hash.slice(0, 2), hash.slice(2)),
      join(repo, ".git/held-snapshot")
    );
  } else {
    const content = {
      empty: "",
      broken: "{",
      object: "{}",
      lineage: snapshot(candidateId, candidateId),
    };
    commitFile(repo, proposedSnapshot, content[kind], "unusable candidate snapshot");
  }
  return git(repo, "rev-parse", "HEAD");
}

export function includeInvalidLocalConfig(repo: string) {
  git(repo, "pack-refs", "--all");
  // Parsing this fixture-only include would make the Git read fail.
  writeFileSync(join(repo, ".git", "unrelated.config"), "[incomplete section\n");
  git(repo, "config", "--local", "include.path", "unrelated.config");
}

/** Model a borrowed layer retired by maintenance while all Git objects remain readable. */
export function referenceMissingGraphLayer(repo: string): void {
  const dir = join(repo, ".git", "objects", "info", "commit-graphs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "commit-graph-chain"), `${"1".repeat(40)}\n`);
}

export async function withMigrationRepo(
  run: (fixture: {
    root: string;
    repo: string;
    origin: string;
    reference?: string;
    base: string;
    head: string;
    branch: string;
    amendTree: (
      kind: "symlink" | "reviewer" | "stray" | "snapshot" | "orphan" | "missing" | "code"
    ) => string;
    readHead: () => string;
    detachReference: () => void;
  }) => Promise<void>,
  borrow = false
): Promise<void> {
  const root = makeRoot();
  try {
    const origin = join(root, "seed");
    const repo = join(root, "workspace");
    const branch = "task/mt-1";
    git(root, "init", "-b", "main", origin);
    identify(origin);
    mkdirSync(join(origin, migrations, "meta"), { recursive: true });
    writeFileSync(join(origin, migrations, `${first.tag}.sql`), "CREATE TABLE original (id int);");
    writeFileSync(
      join(origin, migrations, "meta/0000_snapshot.json"),
      snapshot(parentId, "00000000-0000-0000-0000-000000000000")
    );
    commitFile(origin, journal, format([first]), "base schema");
    const reference = borrow ? join(root, "mirror") : undefined;
    if (reference) git(root, "clone", "--no-hardlinks", origin, reference);
    const args = reference ? ["--reference", reference] : [];
    git(root, "clone", "--no-hardlinks", ...args, origin, repo);
    identify(repo);
    const readHead = () => git(repo, "rev-parse", "HEAD");
    const base = readHead();
    git(repo, "checkout", "-b", branch);
    writeFileSync(join(repo, proposedSnapshot), snapshot(candidateId, parentId));
    writeFileSync(join(repo, nextFile), "CREATE TABLE additions (name text);\n");
    writeFileSync(join(repo, "package.json"), '{"scripts":{"preinstall":"exit 1"}}');
    commitFile(repo, journal, format([first, next]), "additional table");
    const head = readHead();
    writeFileSync(join(repo, nextFile), "uncommitted contents");
    const amendTree = (
      kind: "symlink" | "reviewer" | "stray" | "snapshot" | "orphan" | "missing" | "code"
    ) => {
      if (kind === "symlink") {
        symlinkSync(join(root, "unreadable"), join(repo, migrations, "0002_link.sql"));
      } else if (kind === "reviewer") {
        const dir = join(repo, "services/reviewer/migrations/pg");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "0001_other.sql"), "SELECT 1;");
      } else if (kind === "missing") {
        rmSync(join(repo, migrations, "meta/0001_snapshot.json"));
      } else if (kind === "orphan") {
        writeFileSync(join(repo, migrations, "meta/0002_snapshot.json"), "{}");
      } else if (kind === "code") {
        writeFileSync(join(repo, migrations, "unexpected.ts"), "throw new Error('unreachable');");
      } else if (kind === "snapshot") {
        writeFileSync(join(repo, migrations, "meta/0000_snapshot.json"), "changed");
      } else {
        writeFileSync(join(repo, migrations, "extra.sql"), "SELECT 1;");
      }
      commitFile(repo, journal, format([first, next]), "unsupported change");
      return readHead();
    };
    const detachReference = () => {
      if (!reference) throw new Error("Expected a borrowed checkout");
      git(reference, "remote", "set-url", "origin", repo);
    };
    await run({
      root,
      repo,
      origin,
      reference,
      branch,
      base,
      head,
      amendTree,
      readHead,
      detachReference,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
