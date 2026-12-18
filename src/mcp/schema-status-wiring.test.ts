import { describe, expect, test } from "bun:test";
import type { SchemaStatus } from "@minsky/domain/persistence/schema-status";
import {
  createDaemonSchemaMonitor,
  logSchemaStatusChange,
  type RawSqlSource,
} from "./schema-status-wiring";

const AT = "2026-12-18T00:00:00.000Z";
const CURRENT: SchemaStatus = { state: "current", checkedAt: AT };
const BEHIND: SchemaStatus = {
  state: "behind",
  pending: 2,
  pendingTags: ["0122_a", "0123_b"],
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
  test("behind warns with the tags and the command", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange(BEHIND, undefined, logger);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[0]).toBe("warn");
    expect(lines[0]?.[1]).toContain("0122_a, 0123_b");
    expect(lines[0]?.[1]).toContain("minsky persistence migrate --execute");
  });

  test("a first reading of current logs nothing", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange(CURRENT, undefined, logger);
    expect(lines).toEqual([]);
  });

  test("returning to current after being behind is logged", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange(CURRENT, BEHIND, logger);
    expect(lines.map(([level]) => level)).toEqual(["info"]);
  });

  test("unknown warns with the reason", () => {
    const { lines, logger } = recorder();
    logSchemaStatusChange({ state: "unknown", reason: "no route", checkedAt: AT }, CURRENT, logger);
    expect(lines[0]?.[1]).toContain("no route");
  });
});

describe("createDaemonSchemaMonitor", () => {
  const quiet = { onChange: () => {} };

  test("no provider is unknown, not current", async () => {
    const status = await createDaemonSchemaMonitor(() => undefined, quiet).current();
    expect(status.state).toBe("unknown");
  });

  test("a provider without a raw connection is unknown", async () => {
    const provider: RawSqlSource = { getRawSqlConnection: async () => null };
    const status = await createDaemonSchemaMonitor(() => provider, quiet).current();
    expect(status.state === "unknown" && status.reason).toContain("no SQL connection");
  });

  test("asks for the provider on each read, so a replaced provider is the one queried", async () => {
    let asked = 0;
    const monitor = createDaemonSchemaMonitor(
      () => {
        asked += 1;
        return undefined;
      },
      {
        ...quiet,
        nowMs: (() => {
          let t = 0;
          return () => (t += 60_000);
        })(),
      }
    );
    await monitor.current();
    await monitor.current();
    expect(asked).toBe(2);
  });
});
