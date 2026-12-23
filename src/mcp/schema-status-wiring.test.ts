import { describe, expect, test } from "bun:test";
import type { SchemaStatus } from "@minsky/domain/persistence/schema-status";
import {
  createDaemonSchemaMonitor,
  logSchemaStatusChange,
  type RawSqlSource,
} from "./schema-status-wiring";

const AT = "2026-12-18T00:00:00.000Z";
const APPLY = "minsky persistence migrate --execute";
const CURRENT: SchemaStatus = { state: "current", checkedAt: AT };
const BEHIND: SchemaStatus = {
  state: "behind",
  pending: 2,
  pendingTags: ["0122_a", "0123_b"],
  apply: APPLY,
  checkedAt: AT,
};

function recorder() {
  const lines: Array<[string, string]> = [];
  return {
    lines,
    logger: {
      warn: (message: string) => void lines.push(["warn", message]),
      info: (message: string) => void lines.push(["info", message]),
    },
  };
}

describe("logSchemaStatusChange", () => {
  test("behind warns with the tags and the apply command", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange(BEHIND, undefined, logger);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[0]).toBe("warn");
    expect(lines[0]?.[1]).toContain("0122_a, 0123_b");
    expect(lines[0]?.[1]).toContain(APPLY);
  });

  test("current logs only when it follows behind", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange(CURRENT, undefined, logger);
    logSchemaStatusChange(CURRENT, { state: "unknown", reason: "x", checkedAt: AT }, logger);
    expect(lines).toEqual([]);
    logSchemaStatusChange(CURRENT, BEHIND, logger);
    expect(lines.map(([level]) => level)).toEqual(["info"]);
  });

  test("unknown warns with the reason and the check command, not the apply command", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange({ state: "unknown", reason: "no route", checkedAt: AT }, CURRENT, logger);
    expect(lines[0]?.[1]).toContain("no route");
    expect(lines[0]?.[1]).toContain("minsky persistence check");
    expect(lines[0]?.[1]).not.toContain(APPLY);
  });
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const SQL_PROVIDER: RawSqlSource = { getRawSqlConnection: async () => () => Promise.resolve([]) };
/** No log output, and no real read-timeout timer left running after a test. */
const quiet = { onChange: () => {}, wait: () => new Promise<void>(() => {}) };

describe("createDaemonSchemaMonitor", () => {
  const read = async (monitor: ReturnType<typeof createDaemonSchemaMonitor>) => {
    monitor.snapshot({ mayRead: true });
    await settle();
    return monitor.snapshot({ mayRead: false });
  };

  test("compares the manifest to the ledger through the provider", async () => {
    const monitor = createDaemonSchemaMonitor(() => SQL_PROVIDER, {
      ...quiet,
      loadManifest: () => [
        { tag: "0000_a", hash: "h0" },
        { tag: "0001_b", hash: "h1" },
      ],
      readAppliedHashes: async () => new Set(["h0"]),
    });
    expect(await read(monitor)).toMatchObject({ state: "behind", pendingTags: ["0001_b"] });
  });

  test("loads the manifest once, at creation, not on each reading", async () => {
    let loads = 0;
    let t = 0;
    const monitor = createDaemonSchemaMonitor(() => SQL_PROVIDER, {
      ...quiet,
      nowMs: () => (t += 10 * 60_000),
      loadManifest: () => {
        loads += 1;
        return [{ tag: "0000_a", hash: "h0" }];
      },
      readAppliedHashes: async () => new Set(["h0"]),
    });
    expect(loads).toBe(1);
    await read(monitor);
    await read(monitor);
    expect(loads).toBe(1);
  });

  test("a manifest that could not be read is unknown, not behind, and names why", async () => {
    let ledgerReads = 0;
    const monitor = createDaemonSchemaMonitor(() => SQL_PROVIDER, {
      ...quiet,
      loadManifest: () => {
        throw new Error("migration file for 0001_b could not be read");
      },
      readAppliedHashes: async () => {
        ledgerReads += 1;
        return new Set<string>();
      },
    });
    const status = await read(monitor);
    expect(status.state).toBe("unknown");
    expect(status.state === "unknown" && status.reason).toContain("0001_b");
    expect(ledgerReads).toBe(0);
  });

  test("no provider, or one without a raw connection, is unknown", async () => {
    const deps = { ...quiet, loadManifest: () => [] };
    expect((await read(createDaemonSchemaMonitor(() => undefined, deps))).state).toBe("unknown");
    const none: RawSqlSource = { getRawSqlConnection: async () => null };
    const status = await read(createDaemonSchemaMonitor(() => none, deps));
    expect(status.state === "unknown" && status.reason).toContain("no SQL connection");
  });

  test("asks for the provider on each read, so a replaced provider is the one queried", async () => {
    let asked = 0;
    let t = 0;
    const monitor = createDaemonSchemaMonitor(
      () => {
        asked += 1;
        return SQL_PROVIDER;
      },
      {
        ...quiet,
        nowMs: () => (t += 10 * 60_000),
        loadManifest: () => [],
        readAppliedHashes: async () => new Set<string>(),
      }
    );
    await read(monitor);
    await read(monitor);
    expect(asked).toBe(2);
  });
});
