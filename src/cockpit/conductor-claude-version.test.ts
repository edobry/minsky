import { expect, test } from "bun:test";
import { createCachedVersionReader } from "./conductor-claude-version";

function setup(initial: { path: string | null; stamp: string | null }) {
  const state = { ...initial, reads: 0, version: "2.1.353" as string | null };
  const read = createCachedVersionReader({
    locate: () => state.path,
    identify: () => state.stamp,
    readVersion: async () => {
      state.reads++;
      return state.version;
    },
  });
  return { state, read };
}

test("runs the version command once while the executable is unchanged", async () => {
  const { state, read } = setup({ path: "/bin/claude", stamp: "1:100" });
  expect(await read()).toBe("2.1.353");
  expect(await read()).toBe("2.1.353");
  expect(await read()).toBe("2.1.353");
  expect(state.reads).toBe(1);
});

test("re-reads the version when the executable's identity changes", async () => {
  const { state, read } = setup({ path: "/bin/claude", stamp: "1:100" });
  await read();
  state.stamp = "2:100";
  state.version = "2.2.0";
  expect(await read()).toBe("2.2.0");
  expect(state.reads).toBe(2);
});

test("re-reads when the executable moves to another path", async () => {
  const { state, read } = setup({ path: "/bin/claude", stamp: "1:100" });
  await read();
  state.path = "/opt/claude";
  await read();
  expect(state.reads).toBe(2);
});

test("fails closed without identity evidence and never serves a remembered version", async () => {
  const { state, read } = setup({ path: "/bin/claude", stamp: "1:100" });
  expect(await read()).toBe("2.1.353");
  state.stamp = null;
  expect(await read()).toBeNull();
  state.path = null;
  expect(await read()).toBeNull();
  expect(state.reads).toBe(1);
});

test("does not remember a failed version read", async () => {
  const { state, read } = setup({ path: "/bin/claude", stamp: "1:100" });
  state.version = null;
  expect(await read()).toBeNull();
  state.version = "2.1.353";
  expect(await read()).toBe("2.1.353");
  expect(state.reads).toBe(2);
});
