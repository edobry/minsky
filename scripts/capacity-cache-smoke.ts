#!/usr/bin/env bun
/**
 * Supervisor-run smoke verifier for the local capacity snapshot cache (mt#5510).
 *
 * Collects twice from ONE selected local source into a disposable private
 * store and prints a sanitized summary: result kinds, failure reasons,
 * allowlisted quota fields, whether both runs resolved to the same account,
 * and the store's file modes. It never prints an account identifier or
 * reference, and it decodes no credential: Codex input is the selected session
 * log; for Claude the local config's bytes are scanned and only
 * `oauthAccount.accountUuid` and `cachedUsageUtilization` are decoded, every
 * other value being skipped by its delimiters.
 *
 * Usage:
 *   bun scripts/capacity-cache-smoke.ts --store-dir <new-empty-dir> --codex-session <uuid>
 *   bun scripts/capacity-cache-smoke.ts --store-dir <new-empty-dir> --claude-version 2.1.353
 * Options: --deadline-ms <n> (default 3000), --horizon-seconds <n> (default 90).
 *
 * The store directory must not exist yet or be empty, and must not be the
 * default cache directory. Remove it afterwards.
 */
import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { assessAccount } from "../packages/domain/src/capacity/assess";
import type {
  CapacityCollectRequest,
  CapacitySnapshot,
} from "../packages/domain/src/capacity/collector";
import {
  CACHE_FILE_NAME,
  KEY_FILE_NAME,
  collectCapacityLive,
  defaultCapacityStateDir,
} from "../packages/domain/src/capacity/live";
import { toCapacityState } from "../packages/domain/src/capacity/snapshot-cache";

const MS_PER_SECOND = 1_000;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    "store-dir": { type: "string" },
    "codex-session": { type: "string" },
    "claude-version": { type: "string" },
    "deadline-ms": { type: "string" },
    "horizon-seconds": { type: "string", default: "90" },
  },
  strict: true,
});

const storeDirArg = values["store-dir"];
if (storeDirArg === undefined) fail("--store-dir is required (a new or empty directory)");
const storeDir = resolve(storeDirArg);
if (storeDir === resolve(defaultCapacityStateDir())) fail("refusing the default cache directory");
let existing: string[] = [];
try {
  existing = readdirSync(storeDir);
} catch {
  // intentional-swallow: a missing directory is the expected disposable case
}
if (existing.length > 0) fail("--store-dir must be new or empty");

const codexSession = values["codex-session"];
const claudeVersion = values["claude-version"];
if ((codexSession === undefined) === (claudeVersion === undefined)) {
  fail("pass exactly one of --codex-session or --claude-version");
}
const request: CapacityCollectRequest =
  codexSession !== undefined
    ? { provider: "openai", sessionId: codexSession }
    : { provider: "anthropic", claudeVersion: claudeVersion ?? "" };
const horizonMs = Number(values["horizon-seconds"]) * MS_PER_SECOND;
const deadlineMs = values["deadline-ms"] === undefined ? undefined : Number(values["deadline-ms"]);

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function summarize(snapshot: CapacitySnapshot, assessedAt: number) {
  if (snapshot.kind === "unknown") return { kind: snapshot.kind, reason: snapshot.reason };
  const horizons = { [snapshot.readings[0]?.source ?? ""]: horizonMs };
  const state = toCapacityState(snapshot.readings, snapshot.accountState);
  const lookup = assessAccount(state, snapshot, assessedAt, horizons);
  const views = lookup.found ? lookup.allowances : [];
  return {
    kind: snapshot.kind,
    failure: snapshot.kind === "cached" ? snapshot.failure : null,
    readings: snapshot.readings.map((r) => ({
      limitId: r.limitId,
      scope: r.scope,
      durationMinutes: r.durationMinutes,
      source: r.source,
      usedPercent: r.usedPercent,
      share: r.share,
      epoch: r.epoch,
      observedAt: iso(r.observedAt),
      resetAt: iso(r.resetAt),
      receivedAt: iso(r.receivedAt),
    })),
    views: views.map((v) => ({
      scope: v.key.scope,
      durationMinutes: v.key.durationMinutes,
      epoch: v.epoch,
      reported: v.reported,
      freshness: v.freshness,
      expiresAt: iso(v.expiresAt),
      exhaustion: v.exhaustion,
    })),
  };
}

const modeOf = (path: string) => {
  try {
    return (statSync(path).mode & 0o777).toString(8);
  } catch {
    return null;
  }
};

const first = await collectCapacityLive(request, { stateDir: storeDir, deadlineMs });
const firstAt = Date.now();
const second = await collectCapacityLive(request, { stateDir: storeDir, deadlineMs });
const secondAt = Date.now();
const refOf = (s: CapacitySnapshot) => (s.kind === "unknown" ? null : s.accountRef);

const summary = {
  provider: request.provider,
  runs: [summarize(first, firstAt), summarize(second, secondAt)],
  sameAccountAcrossRuns: refOf(first) !== null && refOf(first) === refOf(second),
  storeModes: {
    dir: modeOf(storeDir),
    cache: modeOf(resolve(storeDir, CACHE_FILE_NAME)),
    key: modeOf(resolve(storeDir, KEY_FILE_NAME)),
  },
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
