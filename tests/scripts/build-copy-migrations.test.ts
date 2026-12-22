/**
 * A rebuild must never leave the migrations folder missing or half copied (mt#5890).
 *
 * Runs the real `package.json` commands on a folder tree of its own, because the
 * commands are the thing under test.
 */
/* eslint-disable custom/no-real-fs-in-tests -- a reader and a writer race on real files */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyMigrations } from "../../scripts/build-copy-migrations";

const REPO = join(import.meta.dir, "../..");
const REBUILDS = 15;

let root: string;
let source: string;
let target: string;

const tagOf = (index: number) => `${String(index).padStart(4, "0")}_migration`;

/** Make the source folder hold exactly the migrations 0 to `count - 1`, and a snapshot of them. */
function writeSource(count: number): void {
  rmSync(source, { recursive: true, force: true });
  mkdirSync(join(source, "meta"), { recursive: true });
  const entries = Array.from({ length: count }, (_, idx) => ({ idx, tag: tagOf(idx) }));
  for (const { tag } of entries) writeFileSync(join(source, `${tag}.sql`), `-- ${tag}`);
  writeFileSync(join(source, "meta", "_journal.json"), JSON.stringify({ entries }));
  mkdirSync(join(source, "bootstrap"));
  writeFileSync(join(source, "bootstrap", "full-schema.sql"), `-- through ${tagOf(count - 1)}`);
  writeFileSync(join(source, "bootstrap", "meta.json"), JSON.stringify({ through: count - 1 }));
}

/** Read the folder by its list, as the migrate command does. Returns the list's length, or throws. */
function readFolder(folder: string): number {
  const journal = JSON.parse(String(readFileSync(join(folder, "meta", "_journal.json"), "utf8")));
  for (const { tag } of journal.entries) {
    if (String(readFileSync(join(folder, `${tag}.sql`), "utf8")) !== `-- ${tag}`) {
      throw new Error(`${tag}.sql is incomplete`);
    }
  }
  return journal.entries.length;
}

/** What `bun run build` does to this folder: its first step, which clears `dist`, and the copy. */
function rebuildCommand(): string {
  const { scripts } = JSON.parse(String(readFileSync(join(REPO, "package.json"), "utf8")));
  const clear = scripts.build
    .split(" && ")[0]
    .replace(/^bun run (\S+)$/, (_: string, name: string) => scripts[name]);
  return `${clear} && ${scripts["build:copy-migrations"]}`;
}

function rebuild(): void {
  const result = Bun.spawnSync(["sh", "-c", rebuildCommand()], {
    cwd: root,
    stderr: "pipe",
    timeout: 20_000,
  });
  if (!result.success) throw new Error(result.stderr.toString());
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "minsky-copy-migrations-"));
  source = join(root, "packages/domain/src/storage/migrations/pg");
  target = join(root, "dist/storage/migrations/pg");
  symlinkSync(join(REPO, "scripts"), join(root, "scripts"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a reader finds every listed migration at any moment of a rebuild", async () => {
  writeSource(100);
  rebuild();

  const writer = Bun.spawn(
    ["sh", "-c", `for i in $(seq ${REBUILDS}); do ${rebuildCommand()} || exit 1; done`],
    { cwd: root, stderr: "pipe", timeout: 60_000 }
  );
  let reads = 0;
  const failures = new Set<string>();
  while (writer.exitCode === null) {
    try {
      readFolder(target);
    } catch (error) {
      failures.add(String(error).replaceAll(root, ""));
    }
    reads++;
    await Bun.sleep(0);
  }

  expect(writer.exitCode).toBe(0);
  expect(reads).toBeGreaterThan(REBUILDS);
  expect([...failures]).toEqual([]);
}, 90_000);

test("a rebuild brings in new migrations and drops what the source no longer has", () => {
  writeSource(3);
  rebuild();
  writeFileSync(join(root, "dist", "minsky.js"), "old bundle");
  expect(readFolder(target)).toBe(3);

  writeSource(5);
  rebuild();
  expect(readFolder(target)).toBe(5);
  expect(existsSync(join(root, "dist", "minsky.js"))).toBe(false);

  writeSource(2);
  rebuild();
  expect(readdirSync(target).sort()).toEqual([
    `${tagOf(0)}.sql`,
    `${tagOf(1)}.sql`,
    "bootstrap",
    "meta",
  ]);
});

test("the folder is complete after every single change that the copy makes", () => {
  writeSource(3);
  copyMigrations(source, target);

  const listed: number[] = [];
  const look = () => {
    const count = readFolder(target);
    const meta = JSON.parse(String(readFileSync(join(target, "bootstrap", "meta.json"), "utf8")));
    if (meta.through >= count) throw new Error("the snapshot is ahead of the list");
    listed.push(count);
  };
  writeSource(5);
  copyMigrations(source, target, {
    rename: (from, to) => {
      look();
      renameSync(from, to);
      look();
    },
    remove: (path) => {
      rmSync(path);
      look();
    },
  });

  // Two new files, the list, then the two parts of the snapshot: a look before and after each.
  expect(listed).toEqual([3, 3, 3, 3, 3, 5, 5, 5, 5, 5]);
});
