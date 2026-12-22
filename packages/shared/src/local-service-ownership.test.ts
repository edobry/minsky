import { describe, expect, test } from "bun:test";
import { localServiceOwnership, ownershipRecord, reviewerOwner } from "./local-service-ownership";

const ENV = { MINSKY_STATE_DIR: "/state" };

describe("local service ownership", () => {
  test("reads back what it writes, field by field", async () => {
    for (const ownership of [
      { reviewer: "external", packageLifecycle: "native" },
      { reviewer: "native", packageLifecycle: "external" },
    ] as const)
      expect(await localServiceOwnership(ENV, async () => ownershipRecord(ownership))).toEqual(
        ownership
      );
  });

  test("looks in the state folder, and a missing record means the tray app", async () => {
    const paths: string[] = [];
    const missing = async (path: string) => {
      paths.push(path);
      return null;
    };
    expect(await reviewerOwner(ENV, missing)).toBe("native");
    expect(await reviewerOwner({ HOME: "/home" }, missing)).toBe("native");
    expect(paths).toEqual([
      "/state/local-service-ownership.json",
      "/home/.local/state/minsky/local-service-ownership.json",
    ]);
  });

  test("a damaged record, a failed read and a relative folder select nobody", async () => {
    expect(await reviewerOwner(ENV, async () => '{"version":1,"reviewer":"external"}')).toBe(
      "invalid"
    );
    expect(await reviewerOwner(ENV, async () => Promise.reject(new Error("EACCES")))).toBe(
      "invalid"
    );
    expect(await reviewerOwner({ MINSKY_STATE_DIR: "state" }, async () => null)).toBe("invalid");
  });
});
