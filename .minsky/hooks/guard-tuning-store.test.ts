/**
 * Unit tests for guard-tuning-store.ts and the precedence chain that reads it
 * (mt#3581, ADR-032 §D1).
 *
 * In-memory fs fake throughout, per `custom/no-real-fs-in-tests` and mirroring
 * `ask-grant-store.test.ts`'s `makeFs`.
 */

import { describe, test, expect } from "bun:test";
import {
  readGuardTuningStore,
  readTunedValue,
  writeTunedValue,
  revertTunedValue,
  withGuardTuningStoreLock,
  type GuardTuningStoreFsDeps,
  type GuardTuningLockDeps,
} from "./guard-tuning-store";
import { readTunedThreshold, PREFERENCE_OVERRIDE_MAX_MULTIPLE } from "./types";

const STORE_PATH = "/mock/state/minsky/guard-tuning.json";
const KEY = "MINSKY_WALL_OF_TEXT_WORD_BUDGET";
const NOW = "2026-08-03T12:00:00.000Z";
const LATER = "2026-08-03T13:00:00.000Z";

/**
 * In-memory lock fake. The lock's DEFAULT deps touch the real filesystem, so
 * every mutating call below has to pass this or the suite would silently start
 * doing real IO — the same trap mt#3583 hit when it added a write-shaped seam
 * without updating the shared test deps.
 */
function makeLock(): GuardTuningLockDeps & { held: string[] } {
  const held: string[] = [];
  return {
    held,
    tryExclusiveCreate: (p) => {
      if (held.includes(p)) return false;
      held.push(p);
      return true;
    },
    unlinkSync: (p) => {
      const i = held.indexOf(p);
      if (i >= 0) held.splice(i, 1);
    },
    lockAgeMs: () => null,
    sleepMs: () => {},
  };
}

/** In-memory fs fake (per custom/no-real-fs-in-tests). */
function makeFs(initial: Record<string, string> = {}): {
  deps: GuardTuningStoreFsDeps;
  files: Record<string, string>;
} {
  const files = { ...initial };
  return {
    files,
    deps: {
      readFileSync: (p) => {
        if (!(p in files)) {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return files[p] as string;
      },
      writeFileSync: (p, data) => {
        files[p] = data;
      },
      mkdirSync: () => {},
    },
  };
}

describe("readGuardTuningStore — fail-open", () => {
  test("a missing file yields an empty store, never a throw", () => {
    const { deps } = makeFs();
    expect(readGuardTuningStore(STORE_PATH, deps)).toEqual({});
  });

  test("malformed JSON yields an empty store", () => {
    const { deps } = makeFs({ [STORE_PATH]: "{not json" });
    expect(readGuardTuningStore(STORE_PATH, deps)).toEqual({});
  });

  test("a JSON array yields an empty store", () => {
    const { deps } = makeFs({ [STORE_PATH]: "[1,2,3]" });
    expect(readGuardTuningStore(STORE_PATH, deps)).toEqual({});
  });

  test("entries outside the positive-integer contract are dropped, not coerced", () => {
    const { deps } = makeFs({
      [STORE_PATH]: JSON.stringify({
        good: { value: 330, appliedAt: NOW },
        fractional: { value: 330.5, appliedAt: NOW },
        zero: { value: 0, appliedAt: NOW },
        negative: { value: -5, appliedAt: NOW },
        stringy: { value: "330", appliedAt: NOW },
        empty: {},
      }),
    });

    // `readPositiveIntEnv` silently falls back to the shipped default for any
    // of these, so keeping them would mean storing values that never apply.
    expect(Object.keys(readGuardTuningStore(STORE_PATH, deps))).toEqual(["good"]);
  });
});

describe("writeTunedValue", () => {
  test("writes a value the reader can read back", () => {
    const { deps } = makeFs();
    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });
    expect(readTunedValue(KEY, STORE_PATH, deps)).toBe(330);
  });

  test("records the value it replaced, so reversal is exact rather than guessed", () => {
    const { deps } = makeFs();
    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });
    const second = writeTunedValue(KEY, 400, {
      appliedAt: LATER,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });

    expect(second.previousValue).toBe(330);
    expect(second.value).toBe(400);
  });

  test("the first tune of a threshold records no previous value", () => {
    const { deps } = makeFs();
    const first = writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });
    expect(first.previousValue).toBeUndefined();
  });

  test("preserves other thresholds' entries", () => {
    const { deps } = makeFs();
    writeTunedValue("OTHER_KEY", 12, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });
    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });

    expect(readTunedValue("OTHER_KEY", STORE_PATH, deps)).toBe(12);
    expect(readTunedValue(KEY, STORE_PATH, deps)).toBe(330);
  });

  test("a write failure throws rather than silently not applying", () => {
    const { deps } = makeFs();
    const throwing: GuardTuningStoreFsDeps = {
      ...deps,
      writeFileSync: () => {
        throw new Error("EACCES");
      },
    };

    expect(() =>
      writeTunedValue(KEY, 330, {
        appliedAt: NOW,
        storePath: STORE_PATH,
        fsDeps: throwing,
        lockDeps: makeLock(),
      })
    ).toThrow("EACCES");
  });
});

describe("revertTunedValue", () => {
  test("restores the previous value when there is one", () => {
    const { deps } = makeFs();
    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });
    writeTunedValue(KEY, 400, {
      appliedAt: LATER,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });

    expect(
      revertTunedValue(KEY, {
        appliedAt: LATER,
        storePath: STORE_PATH,
        fsDeps: deps,
        lockDeps: makeLock(),
      })
    ).toBe(330);
    expect(readTunedValue(KEY, STORE_PATH, deps)).toBe(330);
  });

  test("removes the entry entirely on the first tune, falling back to the shipped default", () => {
    const { deps } = makeFs();
    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: makeLock(),
    });

    expect(
      revertTunedValue(KEY, {
        appliedAt: LATER,
        storePath: STORE_PATH,
        fsDeps: deps,
        lockDeps: makeLock(),
      })
    ).toBeUndefined();
    expect(readTunedValue(KEY, STORE_PATH, deps)).toBeUndefined();
  });

  test("reverting an untuned threshold is a no-op", () => {
    const { deps } = makeFs();
    expect(
      revertTunedValue(KEY, {
        appliedAt: NOW,
        storePath: STORE_PATH,
        fsDeps: deps,
        lockDeps: makeLock(),
      })
    ).toBeUndefined();
  });
});

/**
 * PR #2577 R1. Both mutating paths are read-modify-write over a whole-file JSON
 * blob, and hooks run as concurrent short-lived processes — unlocked, two
 * writers racing lose one update with no error on either side.
 */
describe("withGuardTuningStoreLock", () => {
  test("a concurrent writer cannot interleave inside the critical section", () => {
    const lock = makeLock();
    const order: string[] = [];

    withGuardTuningStoreLock(
      STORE_PATH,
      () => {
        order.push("outer-enter");
        // A second acquisition of the SAME lock must not succeed while held.
        expect(lock.tryExclusiveCreate(`${STORE_PATH}.lock`, "other")).toBe(false);
        order.push("outer-exit");
      },
      lock
    );

    expect(order).toEqual(["outer-enter", "outer-exit"]);
    // Released on the way out, so the next writer can proceed.
    expect(lock.held).toEqual([]);
  });

  test("the lock is released even when the critical section throws", () => {
    const lock = makeLock();

    expect(() =>
      withGuardTuningStoreLock(
        STORE_PATH,
        () => {
          throw new Error("boom");
        },
        lock
      )
    ).toThrow("boom");

    expect(lock.held).toEqual([]);
  });

  test("a stale lock is broken rather than waited on forever", () => {
    // A process killed mid-write leaves the lock file behind. Without the
    // staleness escape the store would be wedged permanently.
    let broken = false;
    const stuck: GuardTuningLockDeps = {
      tryExclusiveCreate: () => broken,
      unlinkSync: () => {
        broken = true;
      },
      lockAgeMs: () => 60_000,
      sleepMs: () => {},
    };

    expect(withGuardTuningStoreLock(STORE_PATH, () => "done", stuck)).toBe("done");
    expect(broken).toBe(true);
  });

  test("a lock held by a live writer eventually gives up rather than spinning forever", () => {
    let slept = 0;
    const contended: GuardTuningLockDeps = {
      tryExclusiveCreate: () => false,
      unlinkSync: () => {},
      lockAgeMs: () => 0, // fresh — never stale, so the staleness escape never fires
      sleepMs: () => {
        slept += 1;
      },
    };

    expect(() => withGuardTuningStoreLock(STORE_PATH, () => "never", contended)).toThrow(
      /could not acquire guard-tuning store lock/
    );
    expect(slept).toBeGreaterThan(0);
  });

  // PR #2577 R2. The lock file lives in the store's directory, so acquiring it
  // before that directory exists fails with ENOENT — which tryExclusiveCreate
  // reports as "already held", burning every retry and throwing "could not
  // acquire" on the FIRST tune of any fresh install. The in-memory fs fake does
  // not model directories, so this asserts the ORDER the fix depends on rather
  // than the ENOENT the fake cannot produce. A real fresh-dir run is in the PR body.
  test("the store directory is created BEFORE the lock is acquired", () => {
    const { deps } = makeFs();
    const lock = makeLock();
    const order: string[] = [];

    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: {
        ...deps,
        mkdirSync: (p, o) => {
          order.push("mkdir");
          deps.mkdirSync(p, o);
        },
      },
      lockDeps: {
        ...lock,
        tryExclusiveCreate: (p, c) => {
          order.push("lock");
          return lock.tryExclusiveCreate(p, c);
        },
      },
    });

    expect(order[0]).toBe("mkdir");
    expect(order).toContain("lock");
    expect(order.indexOf("mkdir")).toBeLessThan(order.indexOf("lock"));
  });

  test("the reverting path creates the directory before locking too", () => {
    const { deps } = makeFs();
    const lock = makeLock();
    const order: string[] = [];

    revertTunedValue(KEY, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: {
        ...deps,
        mkdirSync: (p, o) => {
          order.push("mkdir");
          deps.mkdirSync(p, o);
        },
      },
      lockDeps: {
        ...lock,
        tryExclusiveCreate: (p, c) => {
          order.push("lock");
          return lock.tryExclusiveCreate(p, c);
        },
      },
    });

    expect(order.indexOf("mkdir")).toBeLessThan(order.indexOf("lock"));
  });

  test("a write goes through the lock, not around it", () => {
    const { deps } = makeFs();
    const lock = makeLock();
    let acquisitions = 0;
    const counting: GuardTuningLockDeps = {
      ...lock,
      tryExclusiveCreate: (p, c) => {
        acquisitions += 1;
        return lock.tryExclusiveCreate(p, c);
      },
    };

    writeTunedValue(KEY, 330, {
      appliedAt: NOW,
      storePath: STORE_PATH,
      fsDeps: deps,
      lockDeps: counting,
    });

    expect(acquisitions).toBe(1);
  });
});

/**
 * The precedence chain is where a tuned value actually reaches a guard. Its
 * ordering is the one deliberate decision in this task's config contract: an
 * explicit env var beats an automatic tune, because a human typed that number.
 */
describe("readTunedThreshold — precedence", () => {
  const DEFAULT = 200;

  test("an explicit env var wins over a tuned value", () => {
    expect(
      readTunedThreshold(KEY, DEFAULT, {
        env: { [KEY]: "500" },
        readTunedValueFn: () => 330,
      })
    ).toBe(500);
  });

  test("a tuned value wins over the shipped default when no env var is set", () => {
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => 330 })).toBe(330);
  });

  test("the shipped default applies when neither is present", () => {
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => undefined })).toBe(
      DEFAULT
    );
  });

  test("an empty env var does not count as set", () => {
    expect(
      readTunedThreshold(KEY, DEFAULT, { env: { [KEY]: "   " }, readTunedValueFn: () => 330 })
    ).toBe(330);
  });

  test("a tuned value past the ceiling degrades to the default rather than taking effect", () => {
    // Trusting the writer would make PREFERENCE_OVERRIDE_MAX_MULTIPLE advisory;
    // a hand-edited store must not be able to reach past what a human may type.
    const overCeiling = DEFAULT * PREFERENCE_OVERRIDE_MAX_MULTIPLE + 1;
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => overCeiling })).toBe(
      DEFAULT
    );
  });

  test("a tuned value exactly at the ceiling is honored", () => {
    const atCeiling = DEFAULT * PREFERENCE_OVERRIDE_MAX_MULTIPLE;
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => atCeiling })).toBe(
      atCeiling
    );
  });

  test("a fractional or non-positive tuned value degrades to the default", () => {
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => 330.5 })).toBe(
      DEFAULT
    );
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => 0 })).toBe(DEFAULT);
    expect(readTunedThreshold(KEY, DEFAULT, { env: {}, readTunedValueFn: () => -5 })).toBe(DEFAULT);
  });

  test("no store reader at all is the same as no tuned value", () => {
    expect(readTunedThreshold(KEY, DEFAULT, { env: {} })).toBe(DEFAULT);
  });
});

describe("a store that is there and cannot be read is not replaced (mt#6005)", () => {
  const mutations = {
    writeTunedValue: (deps: GuardTuningStoreFsDeps) =>
      writeTunedValue(KEY, 300, {
        appliedAt: LATER,
        storePath: STORE_PATH,
        fsDeps: deps,
        lockDeps: makeLock(),
      }),
    revertTunedValue: (deps: GuardTuningStoreFsDeps) =>
      revertTunedValue(KEY, {
        appliedAt: LATER,
        storePath: STORE_PATH,
        fsDeps: deps,
        lockDeps: makeLock(),
      }),
  };

  for (const [name, mutate] of Object.entries(mutations)) {
    test(`${name} leaves text that is no store as it is, and names the file`, () => {
      for (const content of ["{not json", "[1,2,3]"]) {
        const { deps, files } = makeFs({ [STORE_PATH]: content });

        expect(() => mutate(deps)).toThrow(STORE_PATH);
        expect(files[STORE_PATH]).toBe(content);
      }
    });

    test(`${name} leaves a file whose read fails as it is`, () => {
      const stored = JSON.stringify({ other: { value: 7, appliedAt: NOW } });
      const { deps, files } = makeFs({ [STORE_PATH]: stored });
      const failing: GuardTuningStoreFsDeps = {
        ...deps,
        readFileSync: () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      };

      expect(() => mutate(failing)).toThrow(STORE_PATH);
      expect(files[STORE_PATH]).toBe(stored);
    });
  }

  for (const [name, mutate] of Object.entries(mutations)) {
    test(`${name} stores what the read it checked held, when a second read would fail`, () => {
      const other = { value: 7, appliedAt: NOW };
      const stored = JSON.stringify({ other, [KEY]: { value: 5, appliedAt: NOW } });
      const { deps, files } = makeFs({ [STORE_PATH]: stored });
      let reads = 0;
      const once: GuardTuningStoreFsDeps = {
        ...deps,
        readFileSync: (p, e) => {
          if (++reads > 1) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          return deps.readFileSync(p, e);
        },
      };

      mutate(once);

      expect(JSON.parse(files[STORE_PATH] as string).other).toEqual(other);
    });
  }

  for (const [name, mutate] of Object.entries(mutations)) {
    test(`${name} takes an empty file for a missing one`, () => {
      const { deps } = makeFs({ [STORE_PATH]: "\n" });

      expect(() => mutate(deps)).not.toThrow();
    });
  }
});
