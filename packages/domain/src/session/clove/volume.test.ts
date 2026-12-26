import { describe, expect, test } from "bun:test";
import { provisionCloveVolume, type CloveHost, type CloveRecord, type Seed } from "./volume";

const MAIN = "a".repeat(40);
const NEXT = "b".repeat(40);
const WORKER = "c".repeat(40);
const FIRST = "850e7ec7-2bc9-4d43-bb18-ce9ca0a04d5b";
const SECOND = "95aab14d-ad8e-43c9-a560-adb36514857f";
const THIRD = "20f73a09-e97a-4860-9d4a-c7b5466fab8f";
const REQUEST = { id: FIRST, targetCommit: WORKER };
const ROOT = "/state/clove";

function fixture() {
  let locked = false;
  const seeds: Seed[] = [];
  const records = new Map<string, CloveRecord>();
  const calls: string[] = [];
  const host: CloveHost = {
    root: ROOT,
    profile: "1".repeat(32),
    lock() {
      if (locked) throw new Error("busy");
      locked = true;
      return () => {
        locked = false;
      };
    },
    async inspect() {
      return { main: MAIN, seeds };
    },
    async compare() {
      return "matching-inputs";
    },
    save(record) {
      if (record.state === "reserved" && records.has(record.id)) throw new Error("duplicate");
      calls.push(record.state);
      records.set(record.id, record);
    },
    async build({ sourceCommit }) {
      calls.push(`build:${sourceCommit}`);
    },
    async mount({ id }) {
      calls.push(`mount:${id}`);
      return {
        device: "/dev/disk4s1",
        volumeUUID: THIRD,
        backingPath: `/images/${id}/image.asif`,
        backingId: "120:901",
      };
    },
    publish({ generation, sourceCommit }) {
      calls.push("publish");
      seeds.push({ generation, sourceCommit });
    },
  };
  return { host, calls, seeds, records };
}

describe("private Clove volumes", () => {
  test("awaits the profile lock before inspection and releases it after provisioning", async () => {
    const { host, calls } = fixture();
    host.lock = async () => {
      await Promise.resolve();
      calls.push("locked");
      return () => {
        calls.push("unlocked");
      };
    };
    host.inspect = async () => {
      calls.push("inspected");
      return { main: MAIN, seeds: [] };
    };

    await provisionCloveVolume(REQUEST, host);

    expect(calls.slice(0, 2)).toEqual(["locked", "inspected"]);
    expect(calls.at(-1)).toBe("unlocked");
  });

  test("reserves before warming main and publishes only after a verified clone", async () => {
    const { host, calls, records } = fixture();

    const volume = await provisionCloveVolume(REQUEST, host);

    expect(calls).toEqual(["reserved", `build:${MAIN}`, `mount:${FIRST}`, "publish", "mounted"]);
    expect(records.get(FIRST)).toEqual(volume);
    expect(volume).toMatchObject({
      ...REQUEST,
      sourceCommit: MAIN,
      generation: FIRST,
      repoPath: `${ROOT}/mounts/${FIRST}/repo`,
      recordPath: `${ROOT}/owners/${FIRST}.json`,
      volumeUUID: THIRD,
    });
  });

  test("reuses a complete generation for a different revision but issues a new volume", async () => {
    const { host, calls } = fixture();
    await provisionCloveVolume(REQUEST, host);
    calls.length = 0;

    const second = await provisionCloveVolume({ id: SECOND, targetCommit: NEXT }, host);

    expect(calls).toEqual(["reserved", `mount:${SECOND}`, "mounted"]);
    expect(second.generation).toBe(FIRST);
    expect(second.mountPath).toBe(`${ROOT}/mounts/${SECOND}`);
  });

  test("a changed worker cannot supply a new base", async () => {
    const { host, calls } = fixture();
    host.compare = async () => "inputs-changed";

    await expect(provisionCloveVolume(REQUEST, host)).rejects.toThrow("inputs-changed");
    expect(calls).toEqual([]);
  });

  test("bounds generations without discarding mounted work", async () => {
    const { host, seeds, records } = fixture();
    await provisionCloveVolume(REQUEST, host);
    host.inspect = async () => ({ main: NEXT, seeds });
    host.compare = async (a, b) => (a === b ? "matching-inputs" : "inputs-changed");
    await provisionCloveVolume({ id: SECOND, targetCommit: NEXT }, host);
    host.inspect = async () => ({ main: WORKER, seeds });

    await expect(provisionCloveVolume({ ...REQUEST, id: THIRD }, host)).rejects.toThrow("capacity");
    expect(seeds.map((s) => s.sourceCommit)).toEqual([MAIN, NEXT]);
    expect(records.get(FIRST)?.state).toBe("mounted");
    expect(records.has(THIRD)).toBe(false);
  });

  test("a concurrent builder cannot allocate or release the first builder's lock", async () => {
    const { host, records } = fixture();
    const pending = provisionCloveVolume(REQUEST, host);

    await expect(provisionCloveVolume({ ...REQUEST, id: SECOND }, host)).rejects.toThrow("busy");
    await pending;
    expect([...records.keys()]).toEqual([FIRST]);
    await expect(provisionCloveVolume(REQUEST, host)).rejects.toThrow("duplicate");
    expect(records.get(FIRST)?.state).toBe("mounted");
  });

  for (const stage of ["build", "mount"] as const) {
    test(`quarantines a failed ${stage} without publishing or relaying subprocess output`, async () => {
      const { host, records, seeds } = fixture();
      host[stage] = async () => {
        throw new Error("private subprocess diagnostic");
      };

      await expect(provisionCloveVolume(REQUEST, host)).rejects.toThrow(
        /^Clove .* quarantined [a-f\d-]+$/
      );
      expect(records.get(FIRST)?.state).toBe("quarantined");
      expect(seeds).toEqual([]);
    });
  }

  test("a timeout after allocation retains the owner and prevents a second mount", async () => {
    const { host, records, seeds } = fixture();
    const allocations: string[] = [];
    host.mount = async ({ id }) => {
      allocations.push(id);
      throw new Error("timeout after attachment");
    };

    await expect(provisionCloveVolume(REQUEST, host)).rejects.toThrow("quarantined");
    await expect(provisionCloveVolume(REQUEST, host)).rejects.toThrow("duplicate");
    expect(allocations).toEqual([FIRST]);
    expect(records.get(FIRST)).toMatchObject({
      state: "quarantined",
      id: FIRST,
      generation: FIRST,
      sourceCommit: MAIN,
      targetCommit: WORKER,
    });
    expect(seeds).toEqual([]);
  });

  test("a missing tool or a noncanonical id fails before allocation", async () => {
    const { host, calls } = fixture();
    host.inspect = async () => {
      throw new Error("missing tool");
    };

    await expect(provisionCloveVolume({ ...REQUEST, id: "../x" }, host)).rejects.toThrow("id");
    await expect(provisionCloveVolume(REQUEST, host)).rejects.toThrow("missing tool");
    expect(calls).toEqual([]);
  });
});
