import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import {
  REFRESH_DEADLINES,
  REFRESH_MIN_USAGE_MS,
} from "../packages/domain/src/capacity/claude-refresh";
import {
  checkUsagePermit,
  runGatedCommand,
  type GatedClient,
  type UsageCheck,
} from "./claude-usage-permit";

const NOW = 1_750_000_000_000;
const TIMEOUT = 50;
const PREFLIGHT = 2_000;
const IDENTITY_MS = REFRESH_DEADLINES.identityMs;
const CONFIG = {
  dev: 2n,
  ino: 3n,
  size: 7n,
  mtimeNs: 11n,
  ctimeNs: 13n,
  uid: 17n,
  mode: 0o100644n,
  isFile: () => true,
};
const PRIOR = { account: "first", fetched: NOW - 600_000 };
const GO = "go\n";
const ACCOUNT_CHANGED = { kind: "halt", reason: "account-changed" } as const;
const INVALID_CACHE = { kind: "halt", reason: "invalid-cache" } as const;
const INCOMPLETE = { kind: "halt", reason: "incomplete" } as const;

// No process or account. The child waits for permission, and can take as long as the test
// chooses to exit after a kill. The caller may settle the ledger only after that exit.
function fixture({
  usageMs = TIMEOUT,
  exitGraceMs = 0,
  mode = "normal",
}: { usageMs?: number; exitGraceMs?: number; mode?: "normal" | "silent" | "linger" } = {}) {
  const exit = Promise.withResolvers<number>();
  const killed = Promise.withResolvers<void>();
  const writes: string[] = [];
  const child: GatedClient = {
    pid: 17,
    exitCode: null,
    signalCode: null,
    stdin: {
      write(line) {
        writes.push(line);
      },
      end() {
        if (mode !== "normal") return;
        child.exitCode = 0;
        exit.resolve(0);
      },
    },
    stdout: (async function* () {
      if (mode !== "silent") yield new Uint8Array([42]);
    })(),
    kill() {
      state.kills += 1;
      killed.resolve();
      if (!state.delayExit) finishKill();
    },
    exited: exit.promise,
  };
  function finishKill() {
    child.signalCode = "SIGKILL";
    exit.resolve(1);
  }
  const state = {
    delayExit: false,
    kills: 0,
    config: CONFIG as typeof CONFIG | null,
    pid: null as number | null,
    cache: PRIOR as typeof PRIOR | null,
    file: "same" as ReturnType<UsageCheck["file"]>,
    now: NOW,
  };
  const check: UsageCheck = {
    before: PRIOR,
    configStat: () => state.config,
    ownerUid: Number(CONFIG.uid),
    checkedAt: NOW,
    reservedAt: NOW,
    identity: async () => state.cache,
    file: () => state.file,
    now: () => state.now,
  };
  async function run(onReserve: () => void = () => {}) {
    const result = await runGatedCommand(
      child,
      usageMs,
      exitGraceMs,
      (pid) => {
        state.pid = pid;
        onReserve();
      },
      () => checkUsagePermit(check)
    );
    state.pid = null;
    return result;
  }
  return { child, state, check, run, writes, killed: killed.promise, finishKill };
}

describe("the usage command's final permission", () => {
  beforeEach(() => clock.useFakeTimers());
  afterEach(() => clock.useRealTimers());

  // mt#6546: the durable PID write separates an earlier sign-in read from the go signal.
  test("a switch during reservation leaves the new account untouched", async () => {
    const { run, state, writes } = fixture();

    const result = await run(() => {
      state.cache = { ...PRIOR, account: "second" };
    });

    expect(writes).toEqual([]);
    expect(result).toEqual({ termination: "not-run", bytes: null, permit: ACCOUNT_CHANGED });
  });

  test("a same-account refresh during reservation replaces the need for usage", async () => {
    const { run, state, writes } = fixture();
    const reading = { ...PRIOR, fetched: NOW };

    const result = await run(() => {
      state.cache = reading;
    });

    expect(writes).toEqual([]);
    expect(result.permit).toEqual({ kind: "advanced", at: NOW, reading });
  });

  test("only a still eligible child gets one go signal and its actual output", async () => {
    const { run, state, writes } = fixture();

    const result = await run(() => {
      state.now += 1;
    });

    expect(writes).toEqual([GO]);
    expect(result.permit).toEqual({ kind: "go", at: NOW + 1 });
    expect(result.termination).toBe("exit-0");
    expect(Array.from(result.bytes ?? [])).toEqual([42]);
  });

  test("a refusal keeps the PID reserved until the waiting child has exited", async () => {
    const { run, child, state, writes, killed, finishKill } = fixture();
    state.delayExit = true;
    state.cache = null;

    const pending = run();
    await killed;
    expect(state.pid).toBe(child.pid);
    expect(writes).toEqual([]);
    finishKill();
    const result = await pending;

    expect(state.pid).toBeNull();
    expect(result.permit).toEqual(INVALID_CACHE);
  });

  // The outer watchdog budgets identity separately from the usage command. A two-second
  // cache read must not spend the first two seconds of the minimum 15-second output wait.
  test.each([
    ["silent", 0, "timeout"],
    ["linger", REFRESH_DEADLINES.exitGraceMs, "exit-delay"],
  ] as const)("a %s client keeps its entire deadline from go", async (mode, grace, cause) => {
    const { run, state, check, writes } = fixture({
      usageMs: REFRESH_MIN_USAGE_MS,
      exitGraceMs: grace,
      mode,
    });
    const read = Promise.withResolvers<typeof PRIOR>();
    check.identity = () => read.promise;

    const pending = run();
    await pass(PREFLIGHT, { stepMs: PREFLIGHT });
    expect(writes).toEqual([]);
    state.now += PREFLIGHT;
    read.resolve(PRIOR);
    await pass(REFRESH_MIN_USAGE_MS - 1, { stepMs: REFRESH_MIN_USAGE_MS });
    expect(writes).toEqual([GO]);
    expect(state.kills).toBe(0);
    if (grace > 0) {
      await pass(1);
      await pass(grace - 1, { stepMs: grace });
      expect(state.kills).toBe(0);
    }
    await pass(1);

    expect(state.kills).toBe(1);
    expect((await pending).termination).toBe(cause);
  });

  test("a short output wait does not cut off the separately bounded sign-in read", async () => {
    const { run, check, writes } = fixture();
    const read = Promise.withResolvers<typeof PRIOR>();
    check.identity = () => read.promise;

    const pending = run();
    await pass(TIMEOUT + 1);
    read.resolve(PRIOR);

    expect((await pending).termination).toBe("exit-0");
    expect(writes).toEqual([GO]);
  });

  test("a timeout during the last read cannot release a child still exiting", async () => {
    const { run, state, check, writes, killed, finishKill } = fixture({
      usageMs: REFRESH_MIN_USAGE_MS,
    });
    state.delayExit = true;
    const late = Promise.withResolvers<typeof PRIOR>();
    check.identity = () => late.promise;

    const pending = run();
    await pass(IDENTITY_MS - 1, { stepMs: IDENTITY_MS });
    expect(state.kills).toBe(0);
    await pass(1);
    expect(state.kills).toBe(1);
    await killed;
    late.resolve(PRIOR);
    await pass(0);
    expect(writes).toEqual([]);
    finishKill();

    expect((await pending).permit).toEqual(INCOMPLETE);
    expect(writes).toEqual([]);
  });

  test("an exited gate cannot be released by a pending read", async () => {
    const { run, check, writes, finishKill } = fixture();
    const late = Promise.withResolvers<typeof PRIOR>();
    check.identity = () => late.promise;

    const pending = run();
    finishKill();
    const result = await pending;
    late.resolve(PRIOR);

    expect(result.permit).toEqual(INCOMPLETE);
    expect(writes).toEqual([]);
  });

  test.each([
    ["missing", null],
    ["regressed", { ...PRIOR, fetched: PRIOR.fetched - 1 }],
  ] as const)("a %s cache at the gate halts the check", async (_, cache) => {
    const { run, state, writes } = fixture();

    const result = await run(() => {
      state.cache = cache;
    });

    expect(result.permit).toEqual(INVALID_CACHE);
    expect(writes).toEqual([]);
  });

  test("an unreadable cache refuses the permit", async () => {
    const { run, check, writes } = fixture();
    check.identity = async () => {
      throw new Error("unreadable");
    };

    const result = await run();

    expect(result.permit).toEqual(INVALID_CACHE);
    expect(writes).toEqual([]);
  });

  test.each([
    ["changed", { kind: "client-updated", at: NOW }],
    ["unsafe", { kind: "halt", reason: "client-changed" }],
  ] as const)("an executable that became %s cannot run", async (file, expected) => {
    const { run, state, writes } = fixture();

    const result = await run(() => {
      state.file = file;
    });

    expect(result.permit).toEqual(expected);
    expect(writes).toEqual([]);
  });

  test.each([NOW - 1, NOW + 10_001])("a clock jump to %d prevents release", async (at) => {
    const { run, state, writes } = fixture();

    const result = await run(() => {
      state.now = at;
    });

    expect(result.permit).toEqual({ kind: "halt", reason: "clock" });
    expect(writes).toEqual([]);
  });

  test.each([
    ["replacement", { ino: CONFIG.ino + 1n }],
    ["same-path rewrite", { mtimeNs: CONFIG.mtimeNs + 1n }],
    ["changed metadata", { ctimeNs: CONFIG.ctimeNs + 1n }],
    ["different device", { dev: CONFIG.dev + 1n }],
    ["different size", { size: CONFIG.size + 1n }],
    ["different owner", { uid: CONFIG.uid + 1n }],
    ["different mode", { mode: 0o100600n }],
  ] as const)("a config %s during the executable check prevents release", async (_, change) => {
    const { run, check, state, writes } = fixture();
    check.file = () => {
      state.config = { ...CONFIG, ...change };
      return "same";
    };

    const result = await run();

    expect(result.permit).toEqual(INVALID_CACHE);
    expect(writes).toEqual([]);
  });

  test.each([
    ["absent", null],
    ["not a regular file", { ...CONFIG, isFile: () => false }],
    ["owned by another user", { ...CONFIG, uid: CONFIG.uid + 1n }],
  ] as const)("a config that is %s denies the gate", async (_, config) => {
    const { run, state, writes } = fixture();
    state.config = config;

    const result = await run();

    expect(result.permit).toEqual(INVALID_CACHE);
    expect(writes).toEqual([]);
  });

  test("a config removed during the last read cannot release the child", async () => {
    const { run, check, state, writes } = fixture();
    check.identity = async () => {
      state.config = null;
      return PRIOR;
    };

    const result = await run();

    expect(result.permit).toEqual(INVALID_CACHE);
    expect(writes).toEqual([]);
  });

  test("a clock jump during the last executable check prevents release", async () => {
    const { run, check, state, writes } = fixture();
    check.file = () => {
      state.now = NOW + 10_001;
      return "same";
    };

    const result = await run();

    expect(result.permit).toEqual({ kind: "halt", reason: "clock" });
    expect(writes).toEqual([]);
  });

  test("ordinary client commands still reserve before a single release", async () => {
    const { child, writes } = fixture();
    const reservations: number[] = [];

    const result = await runGatedCommand(child, TIMEOUT, 0, (pid) => {
      expect(writes).toEqual([]);
      reservations.push(pid);
    });

    expect(reservations).toEqual([child.pid]);
    expect(writes).toEqual([GO]);
    expect(result.termination).toBe("exit-0");
    expect(result.permit).toBeUndefined();
  });

  test("a failed reservation reaps the child without granting permission", async () => {
    const { run, child, writes } = fixture();

    await expect(
      run(() => {
        throw new Error("reservation failed");
      })
    ).rejects.toThrow("reservation failed");

    expect(child.signalCode).toBe("SIGKILL");
    expect(writes).toEqual([]);
  });
});
