import { describe, expect, test } from "bun:test";
import {
  UNSETTLED_CLIENT_HALT,
  UNSUPPORTED_GUIDANCE,
  clientFingerprint,
  clientStatus,
  decideFollow,
  parseClientRecord,
  readClientVersion,
  samplerClientVersion,
  type ClientPin,
  type ClientRecord,
} from "./claude-client";

const PATH = "/home/fixture/.local/bin/claude";
const OLD = "1-2-300-1700000000";
const NEW = "1-9-310-1700000500";
const started: ClientPin = [PATH, OLD, "2.1.353"];
const CHANGED = "client-changed";
const UNSUPPORTED = "unsupported-version";
const OTHER_PATH = "/opt/other/claude";
// Written out, not imported: the test holds the wording that status and guidance show.
const RANGE = "2.1.353 or later, below 3.0.0";

function record(over: Partial<ClientRecord> = {}): ClientRecord {
  return {
    path: PATH,
    fingerprint: NEW,
    version: "2.1.357",
    supported: true,
    changedAt: 1_700_000_600_000,
    previousVersion: "2.1.353",
    ...over,
  };
}

describe("clientFingerprint", () => {
  test("device, inode, size and whole seconds of the modification time", () => {
    expect(clientFingerprint({ dev: 1, ino: 2, size: 300, mtimeMs: 1_700_000_000_999.5 })).toBe(
      OLD
    );
  });
});

describe("parseClientRecord", () => {
  test("round-trips a record and reads anything else as none", () => {
    expect(parseClientRecord(JSON.stringify(record()))).toEqual(record());
    expect(parseClientRecord(null)).toBeNull();
    expect(parseClientRecord("not json")).toBeNull();
    expect(parseClientRecord(JSON.stringify({ ...record(), extra: 1 }))).toBeNull();
    expect(parseClientRecord(JSON.stringify(record({ version: "2.1.357-beta" })))).toBeNull();
    expect(parseClientRecord(JSON.stringify(record({ path: "relative/claude" })))).toBeNull();
  });
});

describe("samplerClientVersion", () => {
  test("an unchanged file keeps the version Ops started with, whatever else is recorded", () => {
    expect(
      samplerClientVersion({
        started,
        fingerprint: OLD,
        enrolled: [PATH, NEW, "2.1.357"],
        record: record({ supported: false, version: "3.0.0" }),
      })
    ).toEqual({ version: "2.1.353" });
  });

  test("a changed file takes the version the Ops setting records for that very file", () => {
    expect(
      samplerClientVersion({
        started,
        fingerprint: NEW,
        enrolled: [PATH, NEW, "2.1.357"],
        record: null,
      })
    ).toEqual({ version: "2.1.357" });
  });

  test("a changed file nobody has recorded yet is skipped as changed", () => {
    for (const enrolled of [null, started, [PATH, "7-7-7-7", "2.1.357"] as const]) {
      expect(samplerClientVersion({ started, fingerprint: NEW, enrolled, record: null })).toEqual({
        skip: CHANGED,
      });
    }
  });

  test("a setting for another path never lends its version", () => {
    expect(
      samplerClientVersion({
        started,
        fingerprint: NEW,
        enrolled: [OTHER_PATH, NEW, "2.1.357"],
        record: null,
      })
    ).toEqual({ skip: CHANGED });
  });

  test("a recorded unaccepted version is named only for the file it was read from", () => {
    const refused = record({ supported: false, version: "3.0.0" });
    const base = { started, fingerprint: NEW, enrolled: started };
    expect(samplerClientVersion({ ...base, record: refused })).toEqual({ skip: UNSUPPORTED });
    expect(
      samplerClientVersion({ ...base, record: { ...refused, fingerprint: "7-7-7-7" } })
    ).toEqual({ skip: CHANGED });
    expect(samplerClientVersion({ ...base, record: { ...refused, path: OTHER_PATH } })).toEqual({
      skip: CHANGED,
    });
  });
});

describe("clientStatus", () => {
  const pin: ClientPin = [PATH, NEW, "2.1.357"];

  test("shows the version, the time of the change and the version before it", () => {
    expect(clientStatus(pin, null, record())).toEqual({
      client: { version: "2.1.357", changedAt: 1_700_000_600_000, previousVersion: "2.1.353" },
    });
  });

  test("without a record, or with one about another program, shows the version only", () => {
    const others = [
      null,
      record({ fingerprint: OLD }),
      record({ version: "2.1.355" }),
      record({ path: OTHER_PATH }),
      record({ supported: false }),
    ];
    for (const other of others) {
      expect(clientStatus(pin, null, other)).toEqual({ client: { version: "2.1.357" } });
    }
  });

  test("a stop for an unaccepted version names its number, the range and what to do", () => {
    const refused = record({ supported: false, version: "3.0.0", previousVersion: "2.1.357" });
    const status = clientStatus(pin, UNSUPPORTED, refused);
    expect(status).toEqual({
      client: { version: "2.1.357" },
      unsupported: {
        version: "3.0.0",
        seenAt: 1_700_000_600_000,
        accepted: RANGE,
        guidance: UNSUPPORTED_GUIDANCE,
      },
    });
    expect(UNSUPPORTED_GUIDANCE).toContain("--rebind");
    expect(UNSUPPORTED_GUIDANCE).toContain("--rearm");
    expect(UNSUPPORTED_GUIDANCE).toContain(RANGE);
  });

  test("the stop still says what to do when the record is lost", () => {
    expect(clientStatus(pin, UNSUPPORTED, null)).toEqual({
      client: { version: "2.1.357" },
      unsupported: { accepted: RANGE, guidance: UNSUPPORTED_GUIDANCE },
    });
  });

  test("any other stop adds nothing about versions", () => {
    expect(clientStatus(pin, CHANGED, record({ supported: false }))).toEqual({
      client: { version: "2.1.357" },
    });
  });
});

const CLEAN = "exit-0";
const SUFFIXED = "2.1.357-beta";
const RETRY = "retry";

describe("readClientVersion", () => {
  test("reads three plain numbers, with or without the program's name after them", () => {
    expect(readClientVersion("2.1.357 (Claude Code)\n")).toEqual({ text: "2.1.357", plain: true });
    expect(readClientVersion("2.1.353")).toEqual({ text: "2.1.353", plain: true });
  });

  test("keeps a suffix as text and never calls it plain", () => {
    expect(readClientVersion(`${SUFFIXED} (Claude Code)`)).toEqual({
      text: SUFFIXED,
      plain: false,
    });
    expect(readClientVersion("2.1.357.4")).toEqual({ text: "2.1.357.4", plain: false });
    expect(readClientVersion("2.1.3571234")).toEqual({ text: "2.1.3571234", plain: false });
  });

  test("output that does not start with a version is no version", () => {
    for (const output of ["", "soon (Claude Code)", "v2.1.357", "2.1", "Claude Code 2.1.357"])
      expect(readClientVersion(output)).toBeNull();
  });
});

describe("decideFollow", () => {
  const answered = (output: string, unsettled = 0) =>
    decideFollow({ termination: CLEAN, output, file: "same", unsettled });

  test("an accepted version from the file that is still there is recorded", () => {
    expect(answered("2.1.357 (Claude Code)")).toEqual({ kind: "record", version: "2.1.357" });
    // A read that settles ends an earlier row of unsettled ones: the count plays no part.
    expect(answered("2.1.353", 2)).toEqual({ kind: "record", version: "2.1.353" });
  });

  test("a version outside the range is unsupported, with its text, suffixed ones included", () => {
    for (const version of ["3.0.0", "2.1.352", SUFFIXED])
      expect(answered(`${version} (Claude Code)`)).toEqual({ kind: "unsupported", version });
  });

  test.each(["timeout", "exit-delay", "exit-nonzero", "signal"])(
    "an end by %s is tried again, and the third unsettled pass in a row stops",
    (termination) => {
      const read = (unsettled: number) =>
        decideFollow({ termination, output: "", file: "same", unsettled });
      expect(read(0)).toEqual({ kind: RETRY, unsettled: 1 });
      expect(read(1)).toEqual({ kind: RETRY, unsettled: 2 });
      expect(read(UNSETTLED_CLIENT_HALT - 1)).toEqual({ kind: "stop" });
    }
  );

  test("a file that changed again is tried again even when a version was read", () => {
    const read = (unsettled: number) =>
      decideFollow({ termination: CLEAN, output: "2.1.357", file: "changed", unsettled });
    expect(read(0)).toEqual({ kind: RETRY, unsettled: 1 });
    expect(read(UNSETTLED_CLIENT_HALT - 1)).toEqual({ kind: "stop" });
  });

  test("what stays wrong stops at once: an unsafe file, no version, output past the limit", () => {
    const stop = { kind: "stop" } as const;
    expect(
      decideFollow({ termination: CLEAN, output: "2.1.357", file: "unsafe", unsettled: 0 })
    ).toEqual(stop);
    expect(
      decideFollow({ termination: "timeout", output: "", file: "unsafe", unsettled: 0 })
    ).toEqual(stop);
    expect(answered("soon (Claude Code)")).toEqual(stop);
    expect(decideFollow({ termination: CLEAN, output: null, file: "same", unsettled: 0 })).toEqual(
      stop
    );
    expect(
      decideFollow({ termination: "output-limit", output: null, file: "same", unsettled: 0 })
    ).toEqual(stop);
  });
});

describe("unsettled reads and suffixed versions in the record and the status", () => {
  test("status counts unsettled reads only while there are any", () => {
    expect(clientStatus(started, null, null, 2)).toEqual({
      client: { version: "2.1.353", unsettledReads: 2 },
    });
    expect(clientStatus(started, null, null, 0)).toEqual({ client: { version: "2.1.353" } });
  });

  test("a suffixed version is kept in the record and named by the stop", () => {
    const seen = record({ version: SUFFIXED, supported: false });
    expect(parseClientRecord(JSON.stringify(seen))).toEqual(seen);
    expect(clientStatus(started, UNSUPPORTED, seen)).toMatchObject({
      unsupported: { version: SUFFIXED, accepted: RANGE },
    });
  });
});
