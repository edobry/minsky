/**
 * The memory of which path-scoped rules a conversation was shown (mt#6159).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import type { ShownEntries, ShownStore } from "./scoped-rule-delivery";

const SHOWN_DIR = "scoped-rules-shown";
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** A file of the shown memory that was not written for this long is removed. */
const SHOWN_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function createMemoryShownStore(): ShownStore {
  const entries = new Map<string, ShownEntries>();
  return {
    get: (key) => ({ ...(entries.get(key) ?? {}) }),
    put: (key, value) => void entries.set(key, { ...value }),
  };
}

/**
 * One small JSON file per conversation and workspace under the state folder, so
 * a server restart does not show everything again. No database is involved.
 * Files not written for a day are removed.
 */
export function createFileShownStore(
  dir: string = join(getMinskyStateDirWithOverride(), SHOWN_DIR),
  now: () => number = Date.now
): ShownStore {
  const maxAgeMs = SHOWN_FILE_MAX_AGE_MS;
  let lastSweep = 0;
  const fileOf = (key: string) =>
    join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);

  function sweep(): void {
    if (now() - lastSweep < SWEEP_INTERVAL_MS) return;
    lastSweep = now();
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try {
        if (now() - statSync(path).mtimeMs > maxAgeMs) unlinkSync(path);
      } catch {
        // intentional-swallow: another process may have removed it first
      }
    }
  }

  return {
    get(key) {
      const path = fileOf(key);
      if (!existsSync(path)) return {};
      const parsed: unknown = JSON.parse(readTextFileSync(path));
      return parsed !== null && typeof parsed === "object" ? (parsed as ShownEntries) : {};
    },
    put(key, entries) {
      mkdirSync(dir, { recursive: true });
      const path = fileOf(key);
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(entries));
      renameSync(temp, path);
      sweep();
    },
  };
}
