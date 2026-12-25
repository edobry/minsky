import { describe, expect, test } from "bun:test";
import { runOwner, type Register } from "./owner";

const AREA = "sample";
const OLD = "first";
const NEW = "second";
const APP = "codex";
const NOTE = "/private/handover.md";
const NOW = "2030-01-01T00:00:00.000Z";
const BY = "--by";
const EXECUTE = "--execute";
const PREPARE = ["prepare", AREA, BY, OLD, "--to", NEW, "--app", APP];
const RELEASE = ["release", AREA, BY, OLD, "--note", NOTE];
const CLAIM = ["claim", AREA, BY, NEW];
const CANCEL = ["cancel", AREA, BY, OLD];
const CHECK = ["check", AREA, BY];

function fixture() {
  const initial = { holder: OLD, app: "claude", phase: "active", since: NOW, log: ["initial"] };
  const state = {
    contents: JSON.stringify({ [AREA]: initial, other: { ...initial, extra: 42 } }),
    locked: false,
    writes: 0,
    hasNote: true,
  };
  const register: Register = {
    read: () => state.contents,
    isFile: (path) => state.hasNote && path === NOTE,
    tryLock: () => {
      if (state.locked) return false;
      state.locked = true;
      return true;
    },
    unlock: () => {
      state.locked = false;
    },
    wait: () => Promise.resolve(),
    replace: (contents) => {
      if (!state.locked) throw new Error("Unsafe write");
      state.contents = contents;
      state.writes++;
    },
  };
  const run = (...args: string[]) => runOwner(args, register, Date.parse(NOW));
  return { state, register, run, execute: (args: string[]) => run(...args, EXECUTE) };
}

describe("supervisor ownership", () => {
  test("status reports the current holder and prepared successor without locking", async () => {
    const { run, execute, state } = fixture();
    await execute(PREPARE);
    state.locked = true;
    const status = await run("status");
    expect(status).toContain(AREA);
    expect(status).toContain(OLD);
    expect(status).toContain(NEW);
    expect(state.locked).toBe(true);
    expect(state.writes).toBe(1);
  });

  test("the holder stays until release, then only the successor can claim", async () => {
    const { run, execute, state } = fixture();
    await expect(execute(CLAIM)).rejects.toThrow("not released");
    await execute(PREPARE);
    await run(...CHECK, OLD);
    await expect(execute(CLAIM)).rejects.toThrow("not released");
    await expect(execute(PREPARE)).rejects.toThrow("active");
    await expect(execute(["release", AREA, BY, NEW, "--note", NOTE])).rejects.toThrow("hold");
    await execute(RELEASE);
    await expect(run(...CHECK, OLD)).rejects.toThrow("hold");
    await expect(run(...CHECK, NEW)).rejects.toThrow("hold");
    await expect(execute(["claim", AREA, BY, OLD])).rejects.toThrow("successor");
    await expect(execute(CANCEL)).rejects.toThrow("hold");
    expect(JSON.parse(state.contents)[AREA]).toMatchObject({
      phase: "released",
      holder: null,
      app: null,
      next: { id: NEW, app: APP },
      note: NOTE,
    });

    const attempts = await Promise.allSettled(Array.from({ length: 10 }, () => execute(CLAIM)));

    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(state.writes).toBe(3);
    await run(...CHECK, NEW);
    await expect(run(...CHECK, OLD)).rejects.toThrow("hold");
    const saved = JSON.parse(state.contents);
    expect(saved[AREA]).toMatchObject({ phase: "active", holder: NEW, app: APP, note: NOTE });
    expect(saved[AREA]).not.toHaveProperty("next");
    expect(saved[AREA].log).toHaveLength(4);
    expect(saved[AREA].log[3]).toContain(NOW);
    expect(saved.other.extra).toBe(42);
  });

  test("previews every change without writing and leaves cancellation to the holder", async () => {
    const { run, execute, state } = fixture();
    for (const args of [PREPARE, CANCEL, PREPARE, RELEASE, CLAIM]) {
      const before = state.contents;
      expect(await run(...args)).toContain(EXECUTE);
      expect(state.contents).toBe(before);
      if (args === CANCEL) {
        await expect(execute(["cancel", AREA, BY, NEW])).rejects.toThrow("hold");
      }
      await execute(args);
    }
    expect(state.writes).toBe(5);
  });

  test("a release requires both a prepared successor and a handover file", async () => {
    const { state, execute, run } = fixture();
    await expect(execute(RELEASE)).rejects.toThrow("prepare");
    await execute(PREPARE);
    state.hasNote = false;
    await expect(execute(RELEASE)).rejects.toThrow("note");
    await run(...CHECK, OLD);
    expect(state.writes).toBe(1);
  });

  test("refuses a self-transfer, malformed commands and inherited area names", async () => {
    const { run, execute, state } = fixture();
    await expect(execute(["prepare", AREA, BY, OLD, "--to", OLD, "--app", APP])).rejects.toThrow(
      "holder"
    );
    await expect(run(...CHECK, OLD, BY, NEW)).rejects.toThrow();
    await expect(run(...CHECK, " ")).rejects.toThrow();
    await expect(run("check", "constructor", BY, OLD)).rejects.toThrow("area");
    await expect(execute([...CLAIM, "--note", NOTE])).rejects.toThrow();
    expect(state.writes).toBe(0);
  });

  test("corrupt data or a failed write leaves the lock available for recovery", async () => {
    const { state, execute, register } = fixture();
    const before = state.contents;
    state.contents = before.replace('"active"', '"released"');
    await expect(execute(PREPARE)).rejects.toThrow("register");
    expect(state.locked).toBe(false);
    state.contents = before;
    register.replace = () => {
      throw new Error("storage full");
    };
    await expect(execute(PREPARE)).rejects.toThrow("storage full");
    expect(state.locked).toBe(false);
    expect(state.contents).toBe(before);
  });

  test("never steals another writer's lock", async () => {
    const { state, execute } = fixture();
    state.locked = true;
    await expect(execute(PREPARE)).rejects.toThrow("locked");
    expect(state.locked).toBe(true);
    expect(state.writes).toBe(0);
  });
});
