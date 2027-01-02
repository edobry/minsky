// The branches change disjoint files. Only a pending edit overlaps the second main update.
// Exercise the actual hook in a named clone. The origin is private to this file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- the hook reads real Git refs, files and markers */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readFreshnessMarker,
  REFUSED_MARKER_FILENAME,
} from "../../packages/domain/src/session/freshness-marker";
import { readFireLogEntries } from "./fire-log";
import { gitIn, invokeFreshnessHook } from "./test-support/branch-freshness-commit";

const BRANCH = "task/mt-1";
const TOPIC = `origin/${BRANCH}`;
const MAIN = "origin/main";
const OVERLAP = "main-and-pending.txt";
const COMMIT = "mcp__minsky__session_commit";
const TRACKED = [OVERLAP, "one.txt", "two.txt", "three.txt", "four.txt"].sort();
const ADDED = ["first-new.txt", "second-new.txt", "third-new.txt"];
const ALL = [...TRACKED, ...ADDED];
const TIMEOUT = 30_000;
const SUBJECT = "invented upstream subject";
const SINGLE = "one merge";
const DOUBLE = "two merges";
const MISSING = "missing second tip";
const MISSING_REASON = "main-not-integrated";
const PARSE_REF = "rev-parse";
const PATHS_ONLY = "--name-only";
const LOG_FILE = "fire-log.jsonl";
const MESSAGE = "fix: include all pending corrections";
const REASON_FIELD = "freshnessReason";
const LAYOUTS = [SINGLE, DOUBLE, MISSING] as const;
type Layout = (typeof LAYOUTS)[number];

let base: string;
let origin: string;
let topic: string;
let midpoint: string;
let upstream: string;

function commitFiles(dir: string, names: string[], message: string): void {
  for (const name of names) writeFileSync(join(dir, name), `${message}\n`);
  gitIn(dir, "add", "--", ...names);
  gitIn(dir, "commit", "-qm", message);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "minsky-integrated-history-"));
  origin = join(base, "origin.git");
  const seed = join(base, "seed");
  gitIn(base, "init", "-q", "--bare", "--initial-branch=main", origin);
  gitIn(base, "init", "-q", "--initial-branch=main", seed);
  gitIn(seed, "remote", "add", "origin", origin);
  commitFiles(seed, TRACKED, "common files");
  gitIn(seed, "checkout", "-qb", BRANCH);
  for (let i = 0; i < 3; i++) {
    const names = Array.from({ length: i === 0 ? 4 : 3 }, (_, j) => `topic-${i}-${j}.txt`);
    commitFiles(seed, names, `topic ${i}`);
  }
  topic = gitIn(seed, PARSE_REF, "HEAD");
  gitIn(seed, "checkout", "-q", "main");
  for (let i = 0; i < 12; i++) {
    // Ten pairs, one new path and the pending overlap, with an upstream file reused.
    const files = i < 10 ? [`left-${i}`, `right-${i}`] : ["other"];
    if (i === 11) files.push(OVERLAP);
    commitFiles(seed, files, `${SUBJECT} ${i} ${"detail ".repeat(24).trim()}`);
    if (i === 5) midpoint = gitIn(seed, PARSE_REF, "HEAD");
  }
  upstream = gitIn(seed, PARSE_REF, "HEAD");
  gitIn(seed, "push", "-q", "origin", "main", BRANCH);
});

afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

function prepare(layout: Layout) {
  const root = mkdtempSync(join(base, "case-"));
  const dir = join(root, "sessions", "workspace-under-test");
  mkdirSync(dir, { recursive: true });
  gitIn(root, "clone", "-q", "--branch", BRANCH, origin, dir);
  const git = (...args: string[]) => gitIn(dir, ...args);
  expect(git(PARSE_REF, "HEAD", TOPIC, MAIN).split("\n")).toEqual([topic, topic, upstream]);
  expect(git("rev-list", "--left-right", "--count", `${MAIN}...${TOPIC}`)).toBe("12\t3");
  const main = git("diff", PATHS_ONLY, `${TOPIC}...${MAIN}`).split("\n");
  const branch = git("diff", PATHS_ONLY, `${MAIN}...${TOPIC}`).split("\n");
  expect(main).toHaveLength(22);
  expect(branch).toHaveLength(10);
  expect(branch.filter((file) => main.includes(file))).toEqual([]);
  expect(ALL.filter((file) => main.includes(file))).toEqual([OVERLAP]);

  let parent = topic;
  const merges: string[] = [];
  if (layout !== SINGLE) merges.push(midpoint);
  if (layout !== MISSING) merges.push(upstream);
  for (const tip of merges) {
    git("merge", "--no-edit", "-q", tip);
    expect(git(PARSE_REF, "HEAD^1", "HEAD^2").split("\n")).toEqual([parent, tip]);
    parent = git(PARSE_REF, "HEAD");
  }
  expect(git("rev-list", "--count", `HEAD..${MAIN}`)).toBe(layout === MISSING ? "6" : "0");
  for (const path of ALL) writeFileSync(join(dir, path), `pending ${path}\n`);

  function assertUnchanged() {
    expect(git(PARSE_REF, "HEAD", TOPIC, MAIN).split("\n")).toEqual([parent, topic, upstream]);
    expect(gitIn(origin, PARSE_REF, BRANCH, "main").split("\n")).toEqual([topic, upstream]);
    expect(git("diff", "--cached", PATHS_ONLY)).toBe("");
    expect(git("diff", PATHS_ONLY).split("\n")).toEqual(TRACKED);
    expect(git("ls-files", "--others", "--exclude-standard").split("\n")).toEqual(ADDED);
    for (const path of ALL) expect(readFileSync(join(dir, path), "utf8")).toBe(`pending ${path}\n`);
  }
  assertUnchanged();
  return { root, dir, assertUnchanged };
}

describe("a pending-only overlap after local integration", () => {
  for (const layout of LAYOUTS) {
    test(
      layout,
      async () => {
        const { root, dir, assertUnchanged } = prepare(layout);
        // For the denial the invented project has no settings, regardless of the host checkout.
        const { exitCode, result } = await invokeFreshnessHook(
          root,
          COMMIT,
          { all: true, message: MESSAGE },
          layout === MISSING ? root : undefined
        );
        expect(exitCode).toBe(0);
        assertUnchanged();
        const records = readFireLogEntries({ logPath: join(root, LOG_FILE) });
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          guardName: "check-branch-fresh",
          toolName: COMMIT,
          guardOutcome: "decided",
          decision: layout === MISSING ? "deny" : "allow",
        });
        const markers = [
          readFreshnessMarker(dir),
          readFreshnessMarker(dir, REFUSED_MARKER_FILENAME),
        ];
        if (layout !== MISSING) {
          expect(result.decision).toBeUndefined();
          for (const marker of markers) {
            expect(marker).toMatchObject({
              mainRef: MAIN,
              sha: upstream,
              toolName: COMMIT,
              requireComparison: true,
            });
          }
          expect(records[0]).not.toHaveProperty(REASON_FIELD);
          return;
        }
        expect(result.decision).toBe("deny");
        expect(markers).toEqual([null, null]);
        expect(result.text).toContain(SUBJECT);
        // Losing the middle must never turn a host warning into a diagnosis.
        const warning = "using default host cap";
        expect(result.text).toContain(join(root, ".claude", "settings.json"));
        expect(result.text).toContain(warning);
        expect(result.text.indexOf(warning)).toBeGreaterThan(result.text.indexOf(SUBJECT));
        // An independent reader must still know the reason if the caller loses the whole text.
        expect(records[0]).toHaveProperty(REASON_FIELD, MISSING_REASON);
        expect(result.text.split(SUBJECT)[0]).toContain(MISSING_REASON);
        const retained = result.text.slice(0, 120);
        expect(retained).toContain(`[${MISSING_REASON}]`);
        expect(retained).not.toContain(SUBJECT);
        expect(retained).not.toContain(warning);
        expect(result.text).toContain(OVERLAP);
        const raw = readFileSync(join(root, LOG_FILE), "utf8");
        expect(raw).not.toContain(SUBJECT);
        expect(raw).not.toContain(warning);
        expect(raw).not.toContain(OVERLAP);
        expect(raw).not.toContain(root);
      },
      TIMEOUT
    );
  }
});

test(
  "a broken decision log leaves the incomplete history denied",
  async () => {
    const { root, dir, assertUnchanged } = prepare(MISSING);
    // Only this synthetic state directory is affected. A directory cannot be appended to as JSONL.
    mkdirSync(join(root, LOG_FILE));
    const { exitCode, result } = await invokeFreshnessHook(root, COMMIT, {
      all: true,
      message: MESSAGE,
    });
    expect(exitCode).toBe(0);
    expect(result.decision).toBe("deny");
    expect(result.text).toContain(`[${MISSING_REASON}]`);
    expect(readFreshnessMarker(dir)).toBeNull();
    expect(readFreshnessMarker(dir, REFUSED_MARKER_FILENAME)).toBeNull();
    assertUnchanged();
  },
  TIMEOUT
);
