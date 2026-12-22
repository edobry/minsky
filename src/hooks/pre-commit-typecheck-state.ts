/**
 * Saved checker state for the commit hook (mt#5876), so a commit re-checks only what changed.
 *
 * **The checker alone is not safe here.** `tsgo` 7.0.0-dev.20260419.1 with `--incremental` passes a
 * program that a full check rejects when the change is inside an existing global declaration: a
 * `declare global` block, or a `.d.ts` file without imports or exports. So:
 *
 * - The name of a state file includes a hash of every file in the tree that can declare a global,
 *   and of the checker version, `bun.lock` and every `tsconfig*.json`. When any of them changes,
 *   no saved state matches and the project is checked in full.
 * - Only a PASS may come from saved state. The caller re-checks every failure without it.
 * - A check writes to a private copy, which replaces the saved file by rename, and only if it
 *   passed. So no reader sees half a file, and state is never saved from a failed or killed check.
 *
 * Global scope comes only from those two kinds of file because the root `tsconfig.json` sets
 * `moduleDetection: "force"`; a test holds every checked project to that.
 */

import { createHash } from "crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "fs/promises";
import { join } from "path";
import { safeShellQuote } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import { TSGO_PACKAGE } from "../utils/tsgo-binary";

/** Under `node_modules`, so it is ignored by git and belongs to this workspace. */
export const TYPECHECK_STATE_DIR = join("node_modules", ".cache", "precommit-types");

/** A private copy this old was left by a hook that was killed. */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

const SOURCE_FILE = /\.[mc]?tsx?$/;
const DECLARATION_FILE = /\.d(\.[^./]+)?\.[mc]?ts$/;
const TSCONFIG_FILE = /(^|\/)tsconfig[^/]*\.json$/;

/** Every tsconfig, and every file that can add to the global scope, sorted. */
async function findKeyFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(join(root, relative), { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name === "node_modules" || entry.name === ".git") return;
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) return walk(path);
        if (DECLARATION_FILE.test(path) || TSCONFIG_FILE.test(path)) found.push(path);
        else if (SOURCE_FILE.test(path)) {
          const bytes = await readFile(join(root, path));
          if (bytes.includes("global") && /\bdeclare\s+global\b/.test(String(bytes))) {
            found.push(path);
          }
        }
      })
    );
  };
  await walk("");
  return found.sort();
}

/** What, besides the files the checker itself compares, decides whether saved state can be used. */
export async function typecheckStateKey(root: string, installRoot: string): Promise<string> {
  const hash = createHash("sha256");
  const add = (name: string, content: string | Buffer) => {
    hash.update(`${name}\0${content.length}\0`).update(content);
  };
  add("root", root);
  add("checker", await readFile(join(installRoot, "node_modules", TSGO_PACKAGE, "package.json")));
  add("lock", await readFile(join(installRoot, "bun.lock")).catch(() => ""));
  for (const path of await findKeyFiles(root)) add(path, await readFile(join(root, path)));
  return hash.digest("hex").slice(0, 16);
}

export interface SavedStateAttempt {
  /** Arguments that make the checker read and write this attempt's private copy. */
  flags: string;
  /** The check passed: keep what it wrote. */
  passed(): void;
  /** The check did not pass: drop the private copy and the saved state it came from. */
  failed(): Promise<void>;
}

export interface SavedState {
  /** Null when the state cannot be written, and the check then runs without it. */
  prepare(tsconfig: string | undefined): Promise<SavedStateAttempt | null>;
  /** Save what passed, unless the files the state is named after changed during the checks. */
  save(): Promise<void>;
}

/** Null when the state cannot be used at all; every project is then checked in full. */
export async function openSavedState(
  root: string,
  installRoot: string
): Promise<SavedState | null> {
  const directory = join(root, TYPECHECK_STATE_DIR);
  let key: string;
  try {
    key = await typecheckStateKey(root, installRoot);
    await mkdir(directory, { recursive: true });
  } catch (error) {
    log.cli(`ℹ️ Not using saved type-check state (${String(error)}); checking in full.`);
    return null;
  }

  const passed: Array<{ copy: string; saved: string; project: string }> = [];
  let copies = 0;
  const remove = (path: string) =>
    unlink(path).catch(() => {
      // intentional-swallow: a file that is already gone, or that cannot be removed, only
      // costs disk space; its name decides whether it is ever read again.
    });

  return {
    async prepare(tsconfig) {
      const project = `${(tsconfig ?? "root").replace(/[^a-zA-Z0-9]+/g, "-")}--`;
      const saved = join(directory, `${project}${key}.tsbuildinfo`);
      const copy = `${saved}.${process.pid}-${copies++}.tmp`;
      try {
        // An empty file is read as no state.
        await writeFile(copy, await readFile(saved).catch(() => ""));
      } catch (error) {
        log.cli(`ℹ️ Cannot write type-check state (${String(error)}); checking in full.`);
        return null;
      }
      return {
        flags: ` --incremental --tsBuildInfoFile ${safeShellQuote(copy)}`,
        passed: () => {
          passed.push({ copy, saved, project });
        },
        failed: async () => {
          await remove(copy);
          await remove(saved);
        },
      };
    },

    async save() {
      try {
        const unchanged = (await typecheckStateKey(root, installRoot)) === key;
        for (const { copy, saved, project } of passed) {
          if (!unchanged) {
            await remove(copy);
            continue;
          }
          await rename(copy, saved);
          for (const name of await readdir(directory)) {
            const path = join(directory, name);
            if (!name.startsWith(project) || path === saved) continue;
            const isCopy = name.endsWith(".tmp");
            if (!isCopy || Date.now() - (await stat(path)).mtimeMs > ABANDONED_AFTER_MS) {
              await remove(path);
            }
          }
        }
      } catch (error) {
        // The checks already passed; only the next commit's speed depends on this.
        log.cli(`ℹ️ Could not save type-check state (${String(error)}).`);
      }
    },
  };
}
