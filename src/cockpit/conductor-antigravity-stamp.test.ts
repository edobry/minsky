import { expect, test } from "bun:test";
import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import * as reader from "./conductor-antigravity-reading";
import { signInStamp, type Keychain } from "./conductor-antigravity-stamp";

const now = Date.UTC(2031, 5, 12, 17);
const created = "20310610175119Z";
const changed = "20310612125959Z";
const view = (p: Pointer, length: number) => Buffer.from(toArrayBuffer(p, 0, length));
const tag = (s: string) => Buffer.from(s).readUInt32BE(0);
function getPtr(b: Buffer, offset: number): Pointer {
  return Number(b.readBigUInt64LE(offset)) as Pointer;
}

// All pointers are into these test buffers. Never open a real framework.
function fixture(start = created, update = changed) {
  const captures: string[] = [];
  const dates = [Buffer.from(start), Buffer.from(update)];
  const refs = [Buffer.alloc(1), Buffer.alloc(1), Buffer.alloc(1)] as const;
  let found = false;
  const api: Keychain = {
    SecKeychainSetUserInteractionAllowed(value) {
      captures.push(`interaction ${value}`);
      return 0;
    },
    SecKeychainGetUserInteractionAllowed(out) {
      view(out, 1)[0] = 0;
      captures.push("verified");
      return 0;
    },
    SecKeychainSearchCreateFromAttributes(search, kind, input, result) {
      const header = view(input, 16);
      const items = view(getPtr(header, 8), 32);
      if (search !== null || kind !== tag("genp") || header.readUInt32LE(0) !== 2) return -1;
      for (const i of [0, 16]) {
        const attr = items.readUInt32LE(i);
        const bytes = items.readUInt32LE(i + 4);
        const filter = view(getPtr(items, i + 8), bytes).toString("ascii");
        captures.push(
          (attr === tag("svce") ? "service " : attr === tag("acct") ? "account " : "wrong ") +
            filter
        );
      }
      view(result, 8).writeBigUInt64LE(BigInt(ptr(refs[0])));
      return 0;
    },
    SecKeychainSearchCopyNext(search, out) {
      if (search !== ptr(refs[0])) return -1;
      if (found) return -25300;
      found = true;
      view(out, 8).writeBigUInt64LE(BigInt(ptr(refs[1])));
      return 0;
    },
    SecKeychainItemCopyContent(item, itemClass, attributes, length, data) {
      if (item !== ptr(refs[1]) || itemClass !== null || length !== null || data !== null)
        return -1;
      const header = view(attributes, 16);
      if (header.readUInt32LE(0) !== 2) return -1;
      const items = view(getPtr(header, 8), 32);
      for (const [i, date] of dates.entries()) {
        if (items.readUInt32LE(i * 16) !== tag(i === 0 ? "cdat" : "mdat")) return -1;
        items.writeUInt32LE(date.length, i * 16 + 4);
        items.writeBigUInt64LE(BigInt(ptr(date)), i * 16 + 8);
      }
      captures.push("two dates only");
      return 0;
    },
    SecKeychainItemFreeContent(_list, data) {
      if (data === null) captures.push("freed");
      return 0;
    },
    CFRelease(item) {
      captures.push(item === ptr(refs[0]) ? "search released" : "item released");
    },
  };
  return { api, captures, refs };
}

test("uses only the creation and modification dates of a unique entry with interaction disabled", () => {
  const { api, captures } = fixture();
  const stamp = signInStamp(api, now);
  expect(captures).toEqual([
    "interaction 0",
    "verified",
    "service gemini",
    "account antigravity-unified",
    "two dates only",
    "freed",
    "item released",
    "search released",
  ]);
  expect(stamp).toMatch(/^[a-f0-9]{64}$/);
  expect(signInStamp(fixture().api, now)).toBe(stamp);
  expect(signInStamp(fixture(`${created}\0`, `${changed} `).api, now)).toBe(stamp);
  expect(signInStamp(fixture(created, `${changed}\n`).api, now)).toBeNull();
  expect(signInStamp(fixture(`${created}x`, changed).api, now)).toBeNull();
  expect(signInStamp(fixture("20310610175120Z").api, now)).not.toBe(stamp);
  expect(signInStamp(fixture(created, "20310612130000Z").api, now)).not.toBe(stamp);
});

test("refuses an ambiguous item or an interactive lookup before requesting attributes", () => {
  const interactive = fixture();
  interactive.api.SecKeychainGetUserInteractionAllowed = () => 0;
  expect(signInStamp(interactive.api, now)).toBeNull();
  expect(interactive.captures).toEqual(["interaction 0"]);
  const duplicate = fixture();
  const matches = [duplicate.refs[1], duplicate.refs[2]];
  duplicate.api.SecKeychainSearchCopyNext = (_, out) => {
    const match = matches.shift();
    if (!match) return -25300;
    view(out, 8).writeBigUInt64LE(BigInt(ptr(match)));
    return 0;
  };
  expect(signInStamp(duplicate.api, now)).toBeNull();
  expect(duplicate.captures).not.toContain("two dates only");
  expect(duplicate.captures.slice(-3)).toEqual([
    "item released",
    "item released",
    "search released",
  ]);
});

test("invalid dates, future clocks and the same one-second timestamp as the read cannot prove continuity", () => {
  for (const value of [
    "unknown",
    "20310615125959Z",
    "20310612170000Z",
    "20310230080000Z",
    "20310601000000Z",
  ]) {
    const { api, captures } = fixture(created, value);
    expect(signInStamp(api, now)).toBeNull();
    expect(captures.slice(-3)).toEqual(["freed", "item released", "search released"]);
  }
});

const digest = "a".repeat(64);
const client = "/opt/homebrew/bin/agy";
function localHost() {
  const host: reader.GenerationHost = {
    system: "darwin",
    arch: "arm64",
    client,
    defaultLocation: true,
    directory: "/example/src/cockpit",
    bun: "/example/bun",
    regular: (path) => path === "/example/src/cockpit/conductor-antigravity-stamp.ts",
    uid: 501,
    marker: () => ({
      isFile: () => true,
      size: 0n,
      mode: 0o600n,
      nlink: 1n,
      uid: 501n,
      dev: 5n,
      ino: 99n,
      mtimeNs: 60n,
      ctimeNs: 80n,
    }),
    async run(argv, options) {
      expect(argv).toEqual([
        "/example/bun",
        "run",
        "--no-env-file",
        "--no-install",
        "/example/src/cockpit/conductor-antigravity-stamp.ts",
      ]);
      expect(options).toMatchObject({
        cwd: "/",
        env: {},
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      expect(Object.keys(options.env)).toHaveLength(0);
      expect(options.timeout).toBeGreaterThan(0);
      expect(2 * options.timeout + 10000).toBeLessThan(15000);
      options.ipc(digest);
      return 0;
    },
  };
  return host;
}

test("supported Bun launches one isolated date reader and accepts only one complete response", async () => {
  const host = localHost();
  const stamp = await reader.readGeneration(host);
  expect(stamp).toBe(reader.antigravityGeneration(host.marker, host.uid, digest));
  for (const [replies, code] of [
    [[], 0],
    [[digest, digest], 0],
    [[digest], 1],
    [[digest.slice(1)], 0],
    [[{ note: "unexpected" }], 0],
  ] as const) {
    const read = reader.readGeneration({
      ...host,
      async run(_argv, options) {
        for (const reply of replies) options.ipc(reply);
        return code;
      },
    });
    expect(await read).toBeNull();
  }
});

test("no date lookup for unsupported runtimes, markers or non-default locations", async () => {
  let launches = 0;
  const host = { ...localHost(), run: async () => ++launches };
  for (const change of [
    { system: "linux" },
    { arch: "x64" },
    { defaultLocation: false },
    { client: null },
    { bun: "/example/minsky" },
    { regular: () => false },
    { directory: "src/cockpit" },
    { marker: () => undefined },
    { uid: 502 },
  ])
    expect(await reader.readGeneration({ ...host, ...change })).toBeNull();
  expect(launches).toBe(0);
});
