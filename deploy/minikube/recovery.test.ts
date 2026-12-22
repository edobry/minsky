import { expect, test } from "bun:test";
import { audit, validatePath, parseKey, requirePoint, reconcile } from "./recovery";
const system = "7512345678901234567";
const prefix = "0000000100000000";
const seg = (n: number) => prefix + n.toString().padStart(8, "0");
const last = `${seg(4)}.partial`;
const files = [seg(2), seg(3), last];
const pin = {
  system,
  timeline: 1,
  segmentBytes: 16777216,
  start: "0/2000028",
  flush: "0/4000100",
  end: "0/4000200",
  point: "before_crash",
  markers: ["first", "second"],
  source: "fixture",
  generation: "gen1",
  sha256: "a".repeat(64),
};
test("require a contiguous stream through the stopped partial beyond the named lower bound", () => {
  expect(audit(pin, files)).toEqual(last);
  for (const bad of [
    files.slice(0, -1),
    files.slice(1),
    [seg(2), last],
    [...files, last],
    [seg(2), seg(3), seg(4)],
    [...files, seg(5)],
  ])
    expect(() => audit(pin, bad)).toThrow();
});
test("refuse stale, inconsistent and ambiguous ledgers", () => {
  for (const drift of [
    { system: "0" },
    { timeline: 2 },
    { segmentBytes: 1 },
    { flush: pin.start },
    { flush: "0/5000000" },
    { point: "../x" },
    { start: "bogus" },
    { markers: [] },
    { markers: ["x", "x"] },
    { end: "0/4000000" },
    { generation: "" },
    { source: "" },
    { sha256: "" },
    { uncertain: true },
  ])
    expect(() => audit({ ...pin, ...drift }, files)).toThrow();
});
test("restore only ordinary relative base and WAL paths", () => {
  expect(validatePath("base/base/1/1234")).toBe("base/base/1/1234");
  for (const p of [
    "base/../escape",
    "base/./file",
    "base//x",
    "/root",
    "base/a\\b",
    "wal/other",
    "base/pg_tblspc/1234",
    "base/recovery.signal",
    "base/standby.signal",
    "base/postmaster.pid",
  ])
    expect(() => validatePath(p)).toThrow();
});
test("accept only a single lower hex key line", () => {
  const key = "a".repeat(64);
  expect(parseKey(Buffer.from(`${key}\n`)).length).toBe(65);
  for (const raw of ["", key, `${key}\n\n`, `${key.toUpperCase()}\n`])
    expect(() => parseKey(Buffer.from(raw))).toThrow();
});
test("require the named point before flush and all later markers at end of replay", () => {
  const record =
    "rmgr: XLOG len (rec/tot): 114/114, tx: 0, lsn: 0/04000028, prev 0/03000028, desc: RESTORE_POINT before_crash";
  requirePoint(pin, record);
  for (const invalid of [
    "",
    `${record}2`,
    record.replace("04000028", "04000128"),
    `${record}\n${record}`,
  ])
    expect(() => requirePoint(pin, invalid)).toThrow();
  reconcile(pin, pin.end, ["first", "second"]);
  for (const marks of [["first"], ["second"], ["first", "second", "later"]])
    expect(() => reconcile(pin, pin.end, marks)).toThrow();
  expect(() => reconcile(pin, pin.flush, pin.markers)).toThrow();
});

import { seal, unseal, checkSegment } from "./recovery-bundle";

test("authenticate the stopped generation before trusting any archive paths", () => {
  const key = Buffer.alloc(32, 1);
  const sealed = seal(key, Buffer.from("fixture"), Buffer.alloc(12, 4));
  expect(unseal(key, sealed).toString()).toBe("fixture");
  expect(() => unseal(Buffer.alloc(32, 2), sealed)).toThrow();
  expect(() => unseal(key, sealed.subarray(1))).toThrow();
  sealed[13] ^= 1;
  expect(() => unseal(key, sealed)).toThrow();
});

test("bind each WAL page header to the expected generation and refuse a dirty tail", () => {
  const bytes = Buffer.alloc(pin.segmentBytes);
  bytes.writeUInt32LE(1, 4);
  bytes.writeBigUInt64LE(0x4000000n, 8);
  bytes.writeBigUInt64LE(BigInt(system), 24);
  bytes.writeUInt32LE(pin.segmentBytes, 32);
  checkSegment(pin, bytes, 2, true);
  expect(() => checkSegment(pin, bytes, 1, true)).toThrow();
  expect(() => checkSegment({ ...pin, system: "1" }, bytes, 2, true)).toThrow();
  bytes[512] = 1;
  expect(() => checkSegment(pin, bytes, 2, true)).toThrow();
});

import { checkReceipt } from "./recovery";
test("independent expectations reject a self-consistent but stale generation", () => {
  const expected = [
    pin.source,
    pin.generation,
    pin.system,
    "1",
    pin.point,
    pin.flush,
    pin.end,
    pin.markers.join(","),
  ];
  checkReceipt(pin, expected);
  for (const i of expected.keys()) {
    const wrong = [...expected];
    wrong[i] += "1";
    expect(() => checkReceipt(pin, wrong)).toThrow();
  }
  expect(() => checkReceipt(pin, expected.slice(1))).toThrow();
});

import { authenticatedReader, reconcileScale } from "./recovery-stream";
import { digest } from "./recovery-bundle";

test("authenticate the entire stream before exposing entries and recheck the extraction pass", () => {
  const key = Buffer.alloc(32, 1);
  const data = Buffer.alloc(3 * 1024 ** 2 + 7, 42);
  const sealed = seal(key, data, Buffer.alloc(12, 3));
  const hash = digest(sealed);
  const open = (bytes = sealed, expected = hash, secret = key) =>
    authenticatedReader(
      bytes.length,
      (offset, n) => bytes.subarray(offset, offset + n),
      secret,
      expected
    );
  expect(() => open(sealed, "0".repeat(64))).toThrow();
  expect(() => open(sealed, hash, Buffer.alloc(32))).toThrow();
  const short = sealed.subarray(0, -1);
  expect(() => open(short, digest(short))).toThrow();
  const reader = open();
  expect(reader.read(7)).toEqual(data.subarray(0, 7));
  expect(reader.read(data.length - 7)).toEqual(data.subarray(7));
  reader.finish();
  const changed = open();
  sealed[sealed.length - 17] ^= 1;
  changed.read(data.length);
  expect(() => changed.finish()).toThrow();
  expect(() => open(sealed, digest(sealed))).toThrow();
});

test("require both singleton migration journals and exact bulk cardinality", () => {
  const expected = ["126", "12", "2097152"];
  reconcileScale(expected, [[126], [12], 2097152]);
  for (const values of [
    [[126, 126], [12], 2097152],
    [[126], [], 2097152],
    [[126], [12], 1],
  ]) {
    expect(() => reconcileScale(expected, values)).toThrow();
  }
});

import { isolation, ReplayServer, volumeRoot } from "./recovery-server";

test("replay only in a capped, labelled container without a network or a host mount", () => {
  const run = "minsky-verify-AbC123";
  const args = isolation(run);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  expect(value("--network")).toBe("none");
  expect(value("--pull")).toBe("never");
  expect(value("--user")).toBe("postgres");
  expect(value("--cap-drop")).toBe("ALL");
  expect(Number(value("--cpus"))).toBeLessThanOrEqual(2);
  expect(value("--memory")).toBe("1g");
  expect(args).toContain("--read-only");
  expect(args).toContain(`minsky.run=${run}`);
  // A named volume of this run and nothing else. A path would be a host mount.
  expect(args.filter((a) => a === "--volume" || a === "--mount" || a === "-v")).toHaveLength(1);
  expect(value("--volume")).toBe(`${run}:${volumeRoot}`);
  expect(args).not.toContain("--publish");
});

test("name every container resource after one private directory", () => {
  for (const root of ["/private/tmp/minsky-verify-", "/private/tmp/minsky-audit-pg", "/", ""])
    expect(() => new ReplayServer(root, () => 1000)).toThrow();
  expect(new ReplayServer("/private/tmp/minsky-verify-AbC123", () => 1000)).toBeDefined();
});

import { auditStream } from "./recovery-tail";

test("accept a stopped stream whose last segment was already closed", () => {
  const closed = [seg(2), seg(3), seg(4)];
  expect(auditStream(pin, files)).toEqual({ last, zeroTail: true });
  expect(auditStream(pin, closed)).toEqual({ last: seg(4), zeroTail: false });
  // A segment switch moves the end to the start of a segment that never arrived.
  const switched = { ...pin, end: "0/5000000" };
  expect(auditStream(switched, closed)).toEqual({ last: seg(4), zeroTail: false });
  for (const bad of [
    [...closed, seg(5)],
    [...closed, `${seg(5)}.partial`],
    [...closed, last],
    [seg(2), seg(4)],
    closed.slice(0, -1),
    closed.slice(1),
    [seg(2), `${seg(3)}.partial`, seg(4)],
  ]) {
    expect(() => auditStream(pin, bad)).toThrow();
    expect(() => auditStream(switched, bad)).toThrow();
  }
  expect(() => auditStream({ ...pin, end: "0/6000000" }, closed)).toThrow();
  expect(() => auditStream({ ...pin, end: pin.flush }, closed)).toThrow();
  // The small archive format still requires the open segment.
  expect(() => audit(pin, closed)).toThrow();
});
