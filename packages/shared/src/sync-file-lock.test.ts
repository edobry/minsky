/* eslint-disable custom/no-real-fs-in-tests --
 * The property under test is serialization by a real `O_EXCL` create across
 * real processes. An in-memory fake would make the fake the only thing under
 * test (it is how every store's own lock tests already work); the shared
 * module's contract is the real filesystem behavior, so these cases run
 * against a private mkdtemp directory removed in `afterAll`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defaultSyncFileLockDeps, withSyncFileLock, type SyncFileLockDeps } from "./sync-file-lock";

const FAKE_STORE_PATH = "/store/x.json";
const FAKE_LOCK_PATH = `${FAKE_STORE_PATH}.lock`;
const LOCK_MODULE = path.resolve(import.meta.dir, "sync-file-lock.ts");

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-file-lock-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The real filesystem, with every wait recorded instead of slept. */
function recordedSleeps() {
  const { tryExclusiveCreate, unlinkSync, lockAgeMs } = defaultSyncFileLockDeps;
  return makeDeps({ tryExclusiveCreate, unlinkSync, lockAgeMs });
}

/** Scripted deps: records calls and lets each test decide who holds the lock. */
function makeDeps(overrides: Partial<SyncFileLockDeps> = {}): {
  deps: SyncFileLockDeps;
  sleeps: number[];
  unlinks: string[];
} {
  const sleeps: number[] = [];
  const unlinks: string[] = [];
  return {
    sleeps,
    unlinks,
    deps: {
      tryExclusiveCreate: () => true,
      unlinkSync: (p) => {
        unlinks.push(p);
      },
      lockAgeMs: () => null,
      sleepMs: (ms) => {
        sleeps.push(ms);
      },
      ...overrides,
    },
  };
}

describe("withSyncFileLock (injected deps)", () => {
  test("runs fn under the sibling lock path and releases it", () => {
    const { deps, unlinks } = makeDeps();
    const result = withSyncFileLock(FAKE_STORE_PATH, () => 42, { label: "x store" }, deps);
    expect(result).toBe(42);
    expect(unlinks).toEqual([FAKE_LOCK_PATH]);
  });

  test("releases the lock when fn throws", () => {
    const { deps, unlinks } = makeDeps();
    expect(() =>
      withSyncFileLock(
        FAKE_STORE_PATH,
        () => {
          throw new Error("boom");
        },
        { label: "x store" },
        deps
      )
    ).toThrow("boom");
    expect(unlinks).toEqual([FAKE_LOCK_PATH]);
  });

  test("retries with the configured delay and throws the labelled error when budget runs out", () => {
    const { deps, sleeps } = makeDeps({ tryExclusiveCreate: () => false });
    expect(() =>
      withSyncFileLock(
        FAKE_STORE_PATH,
        () => 1,
        { label: "guard-tuning store", retries: 3, retryDelayMs: 7 },
        deps
      )
    ).toThrow("could not acquire guard-tuning store lock at /store/x.json.lock");
    expect(sleeps).toEqual([7, 7, 7]);
  });

  test("defaults to 40 attempts at 25ms", () => {
    const { deps, sleeps } = makeDeps({ tryExclusiveCreate: () => false });
    expect(() => withSyncFileLock(FAKE_STORE_PATH, () => 1, { label: "x" }, deps)).toThrow();
    expect(sleeps).toHaveLength(40);
    expect(new Set(sleeps)).toEqual(new Set([25]));
  });

  test("breaks a lock older than staleMs and does not sleep on that attempt", () => {
    let held = true;
    const { deps, sleeps, unlinks } = makeDeps({
      tryExclusiveCreate: () => !held,
      lockAgeMs: () => 10_001,
      unlinkSync: (p) => {
        unlinks.push(p);
        held = false;
      },
    });
    const result = withSyncFileLock(FAKE_STORE_PATH, () => "ok", { label: "x" }, deps);
    expect(result).toBe("ok");
    expect(sleeps).toEqual([]);
    expect(unlinks).toEqual([FAKE_LOCK_PATH, FAKE_LOCK_PATH]);
  });

  test("honors an explicit staleMs", () => {
    const { deps, sleeps } = makeDeps({
      tryExclusiveCreate: () => false,
      lockAgeMs: () => 500,
    });
    expect(() =>
      withSyncFileLock(FAKE_STORE_PATH, () => 1, { label: "x", retries: 2, staleMs: 1000 }, deps)
    ).toThrow();
    expect(sleeps).toHaveLength(2);
  });
});

describe("withSyncFileLock (real filesystem)", () => {
  test("two concurrent processes doing read-modify-write lose no update", async () => {
    const storePath = path.join(dir, "counter.json");
    fs.writeFileSync(storePath, "0");
    const perWorker = 30;
    // Each worker imports the real module and increments the counter under the
    // lock. Without mutual exclusion, interleaved read-then-write loses updates.
    const script = `
      import * as fs from "fs";
      import { withSyncFileLock } from ${JSON.stringify(LOCK_MODULE)};
      const [storePath, n] = process.argv.slice(1);
      for (let i = 0; i < Number(n); i++) {
        withSyncFileLock(
          storePath,
          () => {
            const current = Number(fs.readFileSync(storePath, "utf8"));
            fs.writeFileSync(storePath, String(current + 1));
          },
          { label: "counter", retries: 2000 }
        );
      }
    `;
    const spawnWorker = () =>
      Bun.spawn([process.execPath, "-e", script, storePath, String(perWorker)], {
        stdout: "pipe",
        stderr: "pipe",
      });
    const workers = [spawnWorker(), spawnWorker()];
    const exitCodes = await Promise.all(workers.map((w) => w.exited));
    const stderrs = await Promise.all(workers.map((w) => new Response(w.stderr).text()));
    expect(stderrs.join("")).toBe("");
    expect(exitCodes).toEqual([0, 0]);
    expect(Number(fs.readFileSync(storePath, "utf8"))).toBe(perWorker * 2);
    expect(fs.existsSync(`${storePath}.lock`)).toBe(false);
  }, 60_000);

  test("a second taker cannot enter while the first holds a newly created lock", () => {
    const storePath = path.join(dir, "nested.json");
    const { deps, sleeps } = recordedSleeps();
    const options = { label: "nested", retries: 2 };

    withSyncFileLock(
      storePath,
      () => {
        expect(() => withSyncFileLock(storePath, () => "entered", options, deps)).toThrow(
          `could not acquire nested lock at ${storePath}.lock`
        );
        expect(sleeps).toHaveLength(options.retries);
      },
      options,
      deps
    );
  });

  test("a stale lock file older than the threshold is broken rather than waited on", () => {
    const storePath = path.join(dir, "stale.json");
    const lockPath = `${storePath}.lock`;
    fs.writeFileSync(lockPath, "99999 crashed-holder");
    const old = new Date(fs.statSync(lockPath).mtimeMs - 60_000);
    fs.utimesSync(lockPath, old, old);

    const { deps, sleeps } = recordedSleeps();
    const ran = withSyncFileLock(storePath, () => "acquired", { label: "stale", retries: 3 }, deps);

    expect(ran).toBe("acquired");
    // Broken immediately: no retry sleeps were spent waiting on it.
    expect(sleeps).toEqual([]);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("a fresh lock held by someone else is waited on, not broken", () => {
    const storePath = path.join(dir, "fresh.json");
    const lockPath = `${storePath}.lock`;
    fs.writeFileSync(lockPath, "12345 live-holder");

    expect(() =>
      withSyncFileLock(storePath, () => 1, { label: "fresh", retries: 3, retryDelayMs: 1 })
    ).toThrow(`could not acquire fresh lock at ${lockPath}`);
    expect(fs.readFileSync(lockPath, "utf8")).toBe("12345 live-holder");
  });

  test("an absent parent directory throws at once instead of spinning as 'held' (EEXIST-only)", () => {
    const storePath = path.join(dir, "no-such-dir", "store.json");
    const { deps, sleeps } = recordedSleeps();
    expect(() =>
      withSyncFileLock(
        storePath,
        () => 1,
        { label: "missing-dir", retries: 1000, retryDelayMs: 25 },
        deps
      )
    ).toThrow(/ENOENT/);
    expect(sleeps).toEqual([]);
  });

  test("default tryExclusiveCreate reports false only for an existing file", () => {
    const p = path.join(dir, "probe.lock");
    expect(defaultSyncFileLockDeps.tryExclusiveCreate(p, "a")).toBe(true);
    expect(defaultSyncFileLockDeps.tryExclusiveCreate(p, "b")).toBe(false);
    expect(fs.readFileSync(p, "utf8")).toBe("a");
    defaultSyncFileLockDeps.unlinkSync(p);
    expect(defaultSyncFileLockDeps.lockAgeMs(p)).toBeNull();
  });
});
