import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { createArgs, IMAGE, OWNER_LABEL, type Docker } from "./lib/throwaway-postgres";
import * as fixture from "./verify-ask-filer-index";

test("the waiting query receives metadata as JSON objects", async () => {
  // Only the driver’s parameter constructor runs here. The tag captures rows without connecting.
  const driver = postgres({ host: "127.0.0.1", max: 1 });
  const metadata: unknown[] = [];
  const insert = async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const position = parts.findIndex((part) => part.startsWith("::jsonb"));
    if (position > 0) metadata.push(values[position - 1]);
  };
  try {
    await fixture.populate(Object.assign(insert, { json: driver.json }));
    expect(metadata).toHaveLength(10);
    expect(metadata.slice(0, 4)).toEqual([
      driver.json({ conversationWaitAtCreate: true }),
      driver.json({ conversationWaitAdopted: true }),
      driver.json({}),
      driver.json({ conversationWaitAtCreate: false, blockingWaitDigest: "fixture" }),
    ]);
  } finally {
    await driver.end();
  }
});

const id = "1".repeat(64);
const handle = { name: "minsky-throwaway-pg-ask-filer-index-test", owner: "fixture" };
const filters = [`id=${id}`, `name=^/${handle.name}$`, `label=${OWNER_LABEL}=${handle.owner}`];

describe("filer index fixture cleanup", () => {
  test("accounts for stopped containers and checks each identifier independently", () => {
    const seen: string[][] = [];
    const inspect: Docker = (args) => {
      seen.push(args);
      return { ok: true, stdout: "", stderr: "" };
    };
    fixture.confirmRemoval(inspect, handle, id);
    expect(seen).toEqual(
      filters.map((filter) => ["ps", "--all", "--quiet", "--no-trunc", "--filter", filter])
    );
  });

  test.each(filters)("a surviving match on %s fails verification", (filter) => {
    const inspect: Docker = (args) => ({
      ok: true,
      stdout: args.includes(filter) ? id : "",
      stderr: "",
    });
    expect(() => fixture.confirmRemoval(inspect, handle, id)).toThrow("still present");
  });

  test("a failed inspection cannot certify cleanup", () => {
    const unavailable: Docker = () => ({ ok: false, stdout: "", stderr: "offline" });
    expect(() => fixture.confirmRemoval(unavailable, handle, id)).toThrow("Could not confirm");
  });
});

describe("filer index fixture image", () => {
  const expected = `sha256:${"9".repeat(64)}`;
  const name = `/${handle.name}`;
  const failed = "Image check failed";
  const owned = { id, handle };
  const actual = [expected, name, handle.owner].join(" ");

  test("validates the cached tag before creation and the exact owned container after", () => {
    const seen: string[][] = [];
    const inspect: Docker = (args) => {
      seen.push(args);
      return { ok: true, stdout: args[0] === "image" ? expected : actual, stderr: "" };
    };
    fixture.checkImage(inspect, expected);
    fixture.checkImage(inspect, expected, owned);
    expect(seen.map((args) => args.at(-1))).toEqual([IMAGE, id]);
  });

  test("a moved tag cannot start a different image", () => {
    const inspect: Docker = () => ({ ok: true, stdout: `sha256:${"0".repeat(64)}`, stderr: "" });
    expect(() => fixture.checkImage(inspect, expected)).toThrow(failed);
  });

  test.each([expected, name, handle.owner])(
    "a changed container field (%s) fails before SQL",
    (field) => {
      const inspect: Docker = () => ({
        ok: true,
        stdout: actual.replace(field, "different"),
        stderr: "",
      });
      expect(() => fixture.checkImage(inspect, expected, owned)).toThrow(failed);
    }
  );

  test("an unsuccessful inspect cannot validate cached output", () => {
    const inspect: Docker = () => ({ ok: false, stdout: expected, stderr: "offline" });
    expect(() => fixture.checkImage(inspect, expected)).toThrow(failed);
  });

  test("launches the disposable server by the validated image ID", async () => {
    const inspect: Docker = (args) => ({
      ok: true,
      stdout: args[0] === "image" ? expected : actual,
      stderr: "",
    });
    const calls: unknown[][] = [];
    const start = async (...args: unknown[]) => {
      calls.push(args);
      return { id, port: 58313 };
    };
    await fixture.launchPinnedPostgres(handle, expected, start, inspect);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[4]).toEqual({ image: expected });
    const launched = createArgs(handle, "ask-filer-index", "minsky", { image: expected });
    expect(launched).toContain(expected);
    expect(launched).not.toContain(IMAGE);
  });
});

describe("filer index fixture bounds", () => {
  const port = 58313;
  const address = `127.0.0.1:${port}`;
  const data = "/var/lib/postgresql/data";
  const fields = [
    id,
    "true",
    "ask-filer-index",
    "2000000000",
    "1073741824",
    data,
    "isolated",
    address,
  ];
  const limits = fields.join(" ");

  test("inspects only the disposable container and its required bounds", () => {
    const seen: string[][] = [];
    const inspect: Docker = (args) => {
      seen.push(args);
      return { ok: true, stdout: limits, stderr: "" };
    };
    fixture.confirmBounds(inspect, id, port);
    expect(seen).toHaveLength(1);
    const args = seen[0] ?? [];
    expect(args.slice(0, 4)).toEqual(["inspect", "--type", "container", "--format"]);
    expect(args.at(-1)).toBe(id);
    const format = args[4];
    for (const name of [
      ".Id",
      ".State.Running",
      ".Config.Labels",
      ".HostConfig.NanoCpus",
      ".HostConfig.Memory",
      ".HostConfig.Tmpfs",
      ".Mounts",
      ".NetworkSettings.Ports",
    ]) {
      expect(format).toContain(name);
    }
    expect(format).not.toContain(".Env");
  });

  test.each(fields)("a drift in %s stops the fixture before connecting", (field) => {
    const inspect: Docker = () => ({
      ok: true,
      stdout: limits.replace(field, "other"),
      stderr: "",
    });
    expect(() => fixture.confirmBounds(inspect, id, port)).toThrow("Fixture bounds");
  });

  test("a failed inspection cannot establish the actual limits", () => {
    const inspect: Docker = () => ({ ok: false, stdout: limits, stderr: "offline" });
    expect(() => fixture.confirmBounds(inspect, id, port)).toThrow("Fixture bounds");
  });
});
