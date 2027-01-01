import { expect, test } from "bun:test";
import { claudeExecutableStamp, createCachedVersionReader } from "./conductor-claude-version";

const CLAUDE_PATH = "/bin/claude";
const ORIGINAL_VERSION = "2.1.353";
const REPLACEMENT_VERSION = "2.2.0";
const VERSION_INTERRUPTED = "version-interrupted";

function setup(initial: { path: string | null; stamp: string | null }) {
  const state = { ...initial, reads: 0, version: ORIGINAL_VERSION as string | null };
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
  const { state, read } = setup({ path: CLAUDE_PATH, stamp: "1:100" });
  expect(await read()).toBe(ORIGINAL_VERSION);
  expect(await read()).toBe(ORIGINAL_VERSION);
  expect(await read()).toBe(ORIGINAL_VERSION);
  expect(state.reads).toBe(1);
});

test("checks the current ledger before reusing a version from installation evidence", async () => {
  let active = true;
  let probes = 0;
  const read = createCachedVersionReader({
    locate: () => CLAUDE_PATH,
    identify: () => "unchanged",
    readVerified: () => (active ? ORIGINAL_VERSION : null),
    readVersion: async () => {
      probes++;
      return REPLACEMENT_VERSION;
    },
  });

  expect(await read()).toBe(ORIGINAL_VERSION);
  expect(probes).toBe(0);
  active = false;
  const [first, second] = await Promise.all([read(), read()]);
  expect([first, second]).toEqual([REPLACEMENT_VERSION, REPLACEMENT_VERSION]);
  expect(await read()).toBe(REPLACEMENT_VERSION);
  expect(probes).toBe(1);
});

test("discards a verified result when the executable changes while inspecting evidence", async () => {
  let stamp = "old";
  const read = createCachedVersionReader({
    locate: () => CLAUDE_PATH,
    identify: () => stamp,
    readVerified: () => {
      stamp = "new";
      return ORIGINAL_VERSION;
    },
    readVersion: async () => REPLACEMENT_VERSION,
  });

  await expect(read()).rejects.toThrow(VERSION_INTERRUPTED);
});

test("re-reads the version when the executable's identity changes", async () => {
  const { state, read } = setup({ path: CLAUDE_PATH, stamp: "1:100" });
  await read();
  state.stamp = "2:100";
  state.version = REPLACEMENT_VERSION;
  expect(await read()).toBe(REPLACEMENT_VERSION);
  expect(state.reads).toBe(2);
});

test("a same-size edit with the original modification time invalidates the cached version", async () => {
  const file = { dev: 1, ino: 7, size: 64, mtimeMs: 100, ctimeMs: 100 };
  let version = ORIGINAL_VERSION;
  const read = createCachedVersionReader({
    locate: () => CLAUDE_PATH,
    identify: (path) => claudeExecutableStamp(path, () => file),
    readVersion: async () => version,
  });
  expect(await read()).toBe(ORIGINAL_VERSION);

  file.ctimeMs += 1;
  version = REPLACEMENT_VERSION;

  expect(await read()).toBe(REPLACEMENT_VERSION);
});

test("re-reads when the executable moves to another path", async () => {
  const { state, read } = setup({ path: CLAUDE_PATH, stamp: "1:100" });
  await read();
  state.path = "/opt/claude";
  await read();
  expect(state.reads).toBe(2);
});

test("fails closed without identity evidence and never serves a remembered version", async () => {
  const { state, read } = setup({ path: CLAUDE_PATH, stamp: "1:100" });
  expect(await read()).toBe(ORIGINAL_VERSION);
  state.stamp = null;
  expect(await read()).toBeNull();
  state.path = null;
  expect(await read()).toBeNull();
  expect(state.reads).toBe(1);
});

test("does not remember a failed version read", async () => {
  const { state, read } = setup({ path: CLAUDE_PATH, stamp: "1:100" });
  state.version = null;
  expect(await read()).toBeNull();
  state.version = ORIGINAL_VERSION;
  expect(await read()).toBe(ORIGINAL_VERSION);
  expect(state.reads).toBe(2);
});

test("a late version from a replaced executable cannot answer or evict the new version", async () => {
  let stamp = "first";
  let probes = 0;
  const old = Promise.withResolvers<string>();
  const read = createCachedVersionReader({
    locate: () => CLAUDE_PATH,
    identify: () => stamp,
    readVersion: async () => (++probes === 1 ? old.promise : REPLACEMENT_VERSION),
  });

  const first = read();
  stamp = "replacement";
  expect(await read()).toBe(REPLACEMENT_VERSION);
  old.resolve(ORIGINAL_VERSION);

  await expect(first).rejects.toThrow(VERSION_INTERRUPTED);
  expect(await read()).toBe(REPLACEMENT_VERSION);
  expect(probes).toBe(2);
});

test("rejects a version if the executable changed during the probe without a second caller", async () => {
  let stamp = "first";
  const read = createCachedVersionReader({
    locate: () => CLAUDE_PATH,
    identify: () => stamp,
    readVersion: async () => ORIGINAL_VERSION,
  });

  const pending = read();
  stamp = "replacement";

  await expect(pending).rejects.toThrow(VERSION_INTERRUPTED);
});
