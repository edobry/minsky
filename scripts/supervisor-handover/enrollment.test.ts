import { describe, expect, test } from "bun:test";
import { readRegister } from "@minsky/domain/watch/supervisor-register";
import { runOwner, type Register } from "./owner";

const NOW = "2031-05-04T03:02:01.000Z";
const FIRST = "11ab0000-0000-4000-8000-000000000001";
const SECOND = "22000000-0000-4000-8000-000000000002";
const THIRD = "33cd0000-0000-4000-8000-000000000003";
const NAME = "test-area";
const BY = "fixture-registrar";
const REF = "mem#123";
const EXECUTE = "--execute";
const CONFIRM = "--confirm";
const COMMAND = ["enroll", NAME, "--by", BY, "--to", SECOND, "--app", "codex", "--direction", REF];
const OLD = { holder: FIRST, app: "claude", phase: "active", since: NOW, log: ["prior"] };
const NEXT = { id: THIRD, app: "codex" };
const BEFORE = JSON.stringify({
  other: { ...OLD, extra: { precise: "keep", log: ["unchanged"] } },
});

function priorHolder() {
  const holder = readRegister(BEFORE).other;
  if (!holder) throw new Error("The fixture needs an existing holder");
  return holder;
}

function fixture(contents = BEFORE) {
  const state = { contents, locked: false, writes: 0 };
  const register: Register = {
    read: () => state.contents,
    isFile: () => false,
    tryLock: () => {
      if (state.locked) return false;
      state.locked = true;
      return true;
    },
    unlock: () => {
      state.locked = false;
    },
    wait: () => Promise.resolve(),
    replace: (value) => {
      if (!state.locked) throw new Error("Missing lock");
      state.contents = value;
      state.writes++;
    },
  };
  const run = (args: string[]) => runOwner(args, register, Date.parse(NOW));
  async function confirmedArgs(args = COMMAND) {
    const preview = await run(args);
    const token = preview.match(/--confirm ([a-f0-9]{64})\b/)?.[1];
    if (!token) throw new Error("Preview did not bind the reviewed request");
    return [...args, CONFIRM, token, EXECUTE];
  }
  return { state, register, run, confirmedArgs };
}

describe("first supervisor appointment", () => {
  test("preview has no effect and a confirmed addition preserves every prior row", async () => {
    const { state, run, confirmedArgs } = fixture();
    const args = await confirmedArgs();
    expect(state.contents).toBe(BEFORE);
    expect(state.writes).toBe(0);
    await expect(run([...COMMAND, EXECUTE])).rejects.toThrow();
    expect(state.writes).toBe(0);

    await run(args);
    const result = readRegister(state.contents);
    expect(Object.keys(result)).toEqual(["other", NAME]);
    expect(result.other).toEqual(priorHolder());
    expect(result[NAME]).toMatchObject({
      holder: SECOND,
      app: "codex",
      phase: "active",
      since: NOW,
    });
    const history = result[NAME]?.log;
    expect(history).toHaveLength(1);
    for (const value of [BY, REF, SECOND, NOW, "codex"]) expect(history?.[0]).toContain(value);
    await run(["check", NAME, "--by", SECOND]);
    await run(["check", "other", "--by", FIRST]);
    expect(await run(["status"])).toContain(SECOND);

    const added = state.contents;
    await expect(run(args)).rejects.toThrow();
    await expect(run(COMMAND)).rejects.toThrow();
    expect(state.contents).toBe(added);
    expect(state.writes).toBe(1);
    expect(state.locked).toBe(false);
  });

  test("does not reserialize existing history or interpret quoted text as keys", async () => {
    const prior = JSON.stringify({
      other: { ...OLD, log: ['a } and "holder": in text', 'escaped \\\\ or "'] },
    });
    const source = `${prior.slice(0, -2)},"sequence":9007199254740993}}\n`;
    const { run, confirmedArgs, state } = fixture(source);
    await run(await confirmedArgs());
    expect(state.contents).toContain(source.trimEnd().slice(0, -1));
    expect(readRegister(state.contents)[NAME]?.holder).toBe(SECOND);
  });

  for (const [from, to] of [
    [NAME, "another"],
    [BY, "another-registrar"],
    [REF, "mem#124"],
    [SECOND, THIRD],
    ["codex", "claude"],
  ] as const) {
    test(`changed proposal for ${from} cannot reuse the preview`, async () => {
      const { state, run, confirmedArgs } = fixture();
      const args = await confirmedArgs();
      await expect(run(args.map((value) => (value === from ? to : value)))).rejects.toThrow();
      expect(state.contents).toBe(BEFORE);
      expect(state.writes).toBe(0);
      expect(state.locked).toBe(false);
    });
  }

  test("rereads the complete register after contention, even on unrelated changes", async () => {
    const { state, register, run, confirmedArgs } = fixture();
    const args = await confirmedArgs();
    state.locked = true;
    const replacement = BEFORE.replace("keep", "changed");
    register.wait = async () => {
      state.contents = replacement;
      state.locked = false;
    };
    await expect(run(args)).rejects.toThrow();
    expect(state.contents).toBe(replacement);
    expect(state.writes).toBe(0);
    expect(state.locked).toBe(false);
  });

  for (const conflict of ["name", "holder", "same request"]) {
    test(`two previews racing for the same ${conflict} add just one row`, async () => {
      const { state, run, confirmedArgs } = fixture();
      const other = COMMAND.map((arg) => {
        if (arg === NAME && conflict === "holder") return "second-area";
        if (arg === SECOND && conflict === "name") return THIRD;
        return arg;
      });
      const both = await Promise.all([confirmedArgs(), confirmedArgs(other)]);
      const attempts = await Promise.allSettled(both.map(run));
      expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(state.writes).toBe(1);
      expect(state.locked).toBe(false);
      const result = readRegister(state.contents);
      expect(Object.keys(result)).toHaveLength(2);
      expect(result.other).toEqual(priorHolder());
    });
  }

  test("a failed atomic replacement releases the lock and leaves no appointment", async () => {
    const { state, register, run, confirmedArgs } = fixture();
    const args = await confirmedArgs();
    register.replace = () => {
      throw new Error("Storage failure");
    };
    await expect(run(args)).rejects.toThrow("Storage failure");
    expect(state.locked).toBe(false);
    expect(state.contents).toBe(BEFORE);
  });

  test("rejects existing, reserved and ambiguous area names and malformed requests", async () => {
    const { state, run } = fixture();
    for (const name of [
      "other",
      "constructor",
      "__proto__",
      "toString",
      "prototype",
      "Another",
      "two areas",
      "two--areas",
      "../sample",
      " spaced ",
    ]) {
      await expect(run(["enroll", name, ...COMMAND.slice(2)])).rejects.toThrow();
    }
    for (const args of [
      COMMAND.slice(0, -2),
      [...COMMAND, "--app", "codex"],
      [...COMMAND, "--note", "fake"],
      [...COMMAND, CONFIRM, "bad", EXECUTE],
      COMMAND.map((s) => (s === "codex" ? "unknown" : s)),
      COMMAND.map((s) => (s === REF ? "free text" : s)),
      COMMAND.map((s) => (s === SECOND ? "no-id" : s)),
      COMMAND.map((s) => (s === BY ? "" : s)),
    ]) {
      await expect(run(args)).rejects.toThrow();
    }
    expect(state.contents).toBe(BEFORE);
    expect(state.writes).toBe(0);
  });

  test("never replaces an active, preparing or released appointment", async () => {
    for (const row of [
      OLD,
      { ...OLD, phase: "preparing", next: NEXT },
      { ...OLD, holder: null, app: null, phase: "released", next: NEXT, note: "ready" },
    ]) {
      const initial = JSON.stringify({ [NAME]: row });
      const { state, run } = fixture(initial);
      await expect(run(COMMAND)).rejects.toThrow();
      expect(state.contents).toBe(initial);
    }
  });

  test("a holder or nominee cannot also take a new area", async () => {
    const { run, state } = fixture(
      JSON.stringify({ other: { ...OLD, phase: "preparing", next: NEXT } })
    );
    for (const id of [FIRST, THIRD, FIRST.toUpperCase(), THIRD.toUpperCase()]) {
      await expect(run(COMMAND.map((s) => (s === SECOND ? id : s)))).rejects.toThrow();
    }
    expect(state.writes).toBe(0);
  });

  test("rejects ambiguous source including escaped duplicates anywhere in an entry", async () => {
    const row = JSON.stringify(OLD);
    for (const data of [
      "",
      "{}",
      "[]",
      "{",
      '{"other": null}',
      `{"other":${row},"other":${row}}`,
      `{"other":${row},"oth\\u0065r":${row}}`,
      `{"Other":${row}}`,
      `{"constructor":${row}}`,
      BEFORE.replace('"holder":', '"holder":"another","h\\u006flder":'),
      BEFORE.replace('"precise":', '"precise":1,"precise":'),
    ]) {
      const { state, run } = fixture(data);
      await expect(run(COMMAND)).rejects.toThrow();
      expect(state.contents).toBe(data);
    }
  });
});
