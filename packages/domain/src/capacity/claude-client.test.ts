import { describe, expect, test } from "bun:test";
import {
  UNSUPPORTED_GUIDANCE,
  clientFingerprint,
  clientStatus,
  parseClientRecord,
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
