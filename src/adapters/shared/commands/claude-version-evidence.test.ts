import { describe, expect, mock, test } from "bun:test";
import { CLAUDE_CLIENT_FILE, clientFingerprint } from "@minsky/domain/capacity/claude-client";
import { REFRESH_TICK_BUDGET_MS } from "@minsky/domain/capacity/claude-refresh";
import { MIN_CLAUDE_VERSION } from "@minsky/domain/capacity/claude-source";
import { readClaudeVersion, type VersionCommandRunner } from "./capacity";
import type { ClaudeVersionEvidence } from "./claude-version-evidence";

const NOW = Date.UTC(2026, 11, 25);
const CHANGED_AT = NOW - 500;
const UID = 501;
const PATH = "/opt/bin/claude";
const VERSION = "2.2.0";
const OPS = "ops.json";
const LEDGER = "claude-refresh.json";
const PROBE_CUTOFF = CHANGED_AT - REFRESH_TICK_BUDGET_MS;
const QUARTER_MS = 0.25;
const FILE = {
  dev: 1,
  ino: 2,
  size: 300,
  mode: 0o755,
  uid: UID,
  mtimeMs: PROBE_CUTOFF - 100,
  ctimeMs: PROBE_CUTOFF - 50,
  isFile: () => true,
};
const FINGERPRINT = clientFingerprint(FILE);
const timedOut: VersionCommandRunner = async () => ({
  exitCode: null,
  stdout: "",
  failure: "timeout",
});
const fallback: VersionCommandRunner = async () => ({
  exitCode: 0,
  stdout: `${MIN_CLAUDE_VERSION} (Claude Code)`,
});

function markers(version = VERSION) {
  const pin = [PATH, FINGERPRINT, version];
  return {
    [OPS]: { enabled: true, pin },
    [LEDGER]: {
      enabled: true,
      pin,
      account: "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b",
      attempts: [],
      checkedAt: NOW,
      observedAt: NOW,
      failures: 0,
      halted: null,
      outcome: "enabled",
      gate: "none",
    },
    [CLAUDE_CLIENT_FILE]: {
      path: PATH,
      fingerprint: FINGERPRINT,
      version,
      supported: true,
      changedAt: CHANGED_AT,
    },
  };
}

type EvidenceName = keyof ReturnType<typeof markers>;

function fixture(
  overrides: Partial<ClaudeVersionEvidence> = {},
  records: Partial<Record<EvidenceName, unknown>> = {}
): ClaudeVersionEvidence {
  const files = new Map(Object.entries({ ...markers(), ...records }));
  return {
    executable: () => PATH,
    stat: () => FILE,
    uid: () => UID,
    now: () => NOW,
    marker: (name) =>
      files.has(name) ? { kind: "ok", raw: JSON.stringify(files.get(name)) } : { kind: "missing" },
    ...overrides,
  };
}

async function expectFallback(io: ClaudeVersionEvidence): Promise<void> {
  const run = mock(fallback);
  expect(await readClaudeVersion(run, io)).toBe(MIN_CLAUDE_VERSION);
  expect(run).toHaveBeenCalledTimes(1);
}

describe("Claude version evidence", () => {
  test("uses Ops' verified version without starting a cold probe that would time out", async () => {
    const run = mock(timedOut);

    expect(await readClaudeVersion(run, fixture())).toBe(VERSION);
    expect(run).not.toHaveBeenCalled();
  });

  test("withdraws a valid proof when the same ledger goes on an authentication hold", async () => {
    const records = markers();
    const ledger = records[LEDGER];
    const active = fixture();
    const held = fixture({}, { [LEDGER]: { ...ledger, halted: "auth" } });
    let current = active;
    const io = fixture({ marker: (name) => current.marker(name) });
    const run = mock(timedOut);

    expect(await readClaudeVersion(run, io)).toBe(VERSION);
    expect(run).not.toHaveBeenCalled();
    current = held;
    await expect(readClaudeVersion(run, io)).rejects.toMatchObject({ reason: "version-timeout" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("accepts the supported floor and a root-owned executable", async () => {
    const io = fixture({ stat: () => ({ ...FILE, uid: 0 }) }, markers(MIN_CLAUDE_VERSION));
    expect(await readClaudeVersion(timedOut, io)).toBe(MIN_CLAUDE_VERSION);
  });

  test("keeps the timeout when the active path changes, even for an identical file", async () => {
    const io = fixture({ executable: () => "/other/bin/claude" });
    await expect(readClaudeVersion(timedOut, io)).rejects.toMatchObject({
      reason: "version-timeout",
    });
  });

  test("falls back on a missing executable, unknown owner or an unreadable file", async () => {
    for (const overrides of [
      { executable: () => null },
      { uid: () => undefined },
      {
        stat: () => {
          throw new Error("ENOENT");
        },
      },
    ]) {
      await expectFallback(fixture(overrides));
    }
  });

  test("reuses a pin when both file times just precede the refresh tick", async () => {
    const before = PROBE_CUTOFF - QUARTER_MS;
    const io = fixture({ stat: () => ({ ...FILE, mtimeMs: before, ctimeMs: before }) });
    const run = mock(timedOut);

    expect(await readClaudeVersion(run, io)).toBe(VERSION);
    expect(run).not.toHaveBeenCalled();
  });

  // mt#6589: an equal-size edit during Ops' --version can keep the whole-second pin.
  // Even two identical stats now cannot tell which file answered the original probe.
  test.each([-QUARTER_MS, QUARTER_MS])("probes on a same-second edit (%d ms)", async (offset) => {
    const changedAt = PROBE_CUTOFF;
    const edited = { ...FILE, mtimeMs: changedAt + offset, ctimeMs: changedAt + offset };
    const io = fixture(
      { stat: () => edited },
      { [CLAUDE_CLIENT_FILE]: { ...markers()[CLAUDE_CLIENT_FILE], changedAt } }
    );

    expect(clientFingerprint(edited)).toBe(FINGERPRINT);
    await expectFallback(io);
  });

  test.each([
    ["a directory", { isFile: () => false }],
    ["a non-executable file", { mode: 0o644 }],
    ["a group-writable file", { mode: 0o775 }],
    ["a world-writable file", { mode: 0o757 }],
    ["an unrelated owner", { uid: UID + 1 }],
    ["a replaced file", { ino: FILE.ino + 1 }],
    ["a changed size", { size: FILE.size + 1 }],
    ["an mtime at the start of the refresh budget", { mtimeMs: PROBE_CUTOFF }],
    ["a ctime at the start of the refresh budget", { ctimeMs: PROBE_CUTOFF }],
    ["a restored mtime during the probe", { ctimeMs: CHANGED_AT - QUARTER_MS }],
    ["an edit with a restored mtime", { ctimeMs: CHANGED_AT + QUARTER_MS }],
    ["an invalid change time", { ctimeMs: NaN }],
  ] as const)("probes on %s", async (_, change) => {
    const io = fixture({ stat: () => ({ ...FILE, ...change }) });
    await expectFallback(io);
  });

  test.each([OPS, LEDGER, CLAUDE_CLIENT_FILE] as const)(
    "probes if %s is absent, unsafe or invalid",
    async (name) => {
      const { marker } = fixture();
      const failed = [{ kind: "missing" }, { kind: "unsafe" }, { kind: "ok", raw: "{" }] as const;
      for (const read of failed) {
        const io = fixture({ marker: (file) => (file === name ? read : marker(file)) });
        await expectFallback(io);
      }
    }
  );

  test.each(["2.1.352", "3.0.0", "2.2.0-beta", "2.12345.0", "00002.1.353"])(
    "probes even if all three records agree on unsupported %s",
    async (version) => {
      const io = fixture({}, markers(version));
      await expectFallback(io);
    }
  );

  test.each([
    [OPS, { enabled: false }],
    [OPS, { pin: [PATH, FINGERPRINT, MIN_CLAUDE_VERSION] }],
    [LEDGER, { pin: [PATH, "1-2-3-4", VERSION] }],
    [LEDGER, { enabled: false }],
    [LEDGER, { halted: "client-changed" }],
    [LEDGER, { unsettled: 1 }],
    [LEDGER, { clientPid: 123 }],
    [LEDGER, { extra: true }],
    [CLAUDE_CLIENT_FILE, { path: "/other/claude" }],
    [CLAUDE_CLIENT_FILE, { fingerprint: "1-2-3-4" }],
    [CLAUDE_CLIENT_FILE, { version: MIN_CLAUDE_VERSION }],
    [CLAUDE_CLIENT_FILE, { supported: false }],
    [CLAUDE_CLIENT_FILE, { changedAt: NOW + 1 }],
    [CLAUDE_CLIENT_FILE, { changedAt: null }],
    [CLAUDE_CLIENT_FILE, { extra: true }],
  ] as const)("probes on conflicting %s evidence %j", async (name, change) => {
    const io = fixture({}, { [name]: { ...markers()[name], ...change } });
    await expectFallback(io);
  });

  test.each([OPS, LEDGER, CLAUDE_CLIENT_FILE] as const)(
    "probes when %s is replaced during verification",
    async (target) => {
      const { marker } = fixture();
      let seen = false;
      const io = fixture({
        marker: (name) => {
          if (name === target) {
            if (seen) return { kind: "unsafe" };
            seen = true;
          }
          return marker(name);
        },
      });
      await expectFallback(io);
    }
  );

  test("checks the path and precise file times again after reading the records", async () => {
    for (const change of [
      { executable: () => "/other/claude" },
      { stat: () => ({ ...FILE, ctimeMs: FILE.ctimeMs + 1 }) },
      { stat: () => ({ ...FILE, mtimeMs: FILE.mtimeMs + 1 }) },
      { stat: () => ({ ...FILE, ino: FILE.ino + 1 }) },
    ]) {
      let changed = false;
      const before = fixture();
      const after = fixture(change);
      const io = fixture({
        executable: () => (changed ? after : before).executable(),
        stat: (path) => (changed ? after : before).stat(path),
        marker: (name) => {
          changed = true;
          return before.marker(name);
        },
      });
      await expectFallback(io);
    }
  });
});
