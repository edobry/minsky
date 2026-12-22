#!/usr/bin/env bun
/**
 * Bring the built migrations folder up to date with the source folder (mt#5890).
 *
 * The installed `minsky` command can read the built folder while a rebuild runs, so
 * every migration that the folder lists must have its file there at every moment.
 * That is why nothing is deleted first: each file is written beside its target and
 * renamed into place, the list changes only after every file it names is there, and
 * files that the source no longer has go last.
 *
 * Run it from the repository root, as `bun run build:copy-migrations` does.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

const SOURCE = "packages/domain/src/storage/migrations/pg";
const TARGET = "dist/storage/migrations/pg";

/**
 * Written after all other files, in this order. The snapshot for empty databases
 * names a migration in the list, so it follows the list. Its schema goes before its
 * meta: a reader between the two then fails on an object that exists already, and
 * does not silently miss a table.
 */
const WRITTEN_LAST = [
  join("meta", "_journal.json"),
  join("bootstrap", "full-schema.sql"),
  join("bootstrap", "meta.json"),
];

function listFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)));
}

/** The two calls that change what a reader sees. Tests look at the folder after each one. */
export interface FolderChanges {
  rename: (from: string, to: string) => void;
  remove: (path: string) => void;
}

export function copyMigrations(
  source: string,
  target: string,
  { rename, remove }: FolderChanges = { rename: renameSync, remove: rmSync }
): void {
  const files = listFiles(source).sort((a, b) => WRITTEN_LAST.indexOf(a) - WRITTEN_LAST.indexOf(b));
  for (const file of files) {
    const from = join(source, file);
    const to = join(target, file);
    if (existsSync(to) && readFileSync(from).equals(readFileSync(to))) continue;
    mkdirSync(dirname(to), { recursive: true });
    const staged = `${to}.${process.pid}.new`;
    copyFileSync(from, staged);
    rename(staged, to);
  }
  const wanted = new Set(files);
  for (const file of listFiles(target)) {
    if (!wanted.has(file)) remove(join(target, file));
  }
}

if (import.meta.main) copyMigrations(SOURCE, TARGET);
