import { describe, expect, test } from "bun:test";
import { isAbsolute } from "node:path";
import { parseForwardArgs } from "../../scripts/reviewer-forward";
import { bridgeJob, bridgeWhileOwned, type BridgeWorld } from "./bridge";

type Owner = Awaited<ReturnType<BridgeWorld["owner"]>>;

/** The owner changes with every look. The bridge runs until it is stopped or `ends`. */
function world(owners: Owner[], ends?: Promise<number>) {
  const seen = { bridges: 0, stopped: false, said: [] as string[] };
  const bridge = (stop: AbortSignal) => {
    seen.bridges++;
    const stopped = new Promise<number>((resolve) =>
      stop.addEventListener("abort", () => {
        seen.stopped = true;
        resolve(0);
      })
    );
    return ends ? Promise.race([ends, stopped]) : stopped;
  };
  const code = bridgeWhileOwned({
    owner: async () => (owners.length > 1 ? owners.shift() : owners[0]) as Owner,
    bridge,
    sleep: () => Bun.sleep(0),
    say: (line) => void seen.said.push(line),
  });
  return { seen, code };
}

describe("bridgeWhileOwned", () => {
  test("ends at once and silently while the Mac owns the Reviewer", async () => {
    const { seen, code } = world(["native"]);
    expect(await code).toBe(0);
    expect(seen).toEqual({ bridges: 0, stopped: false, said: [] });
  });

  test("stays off, and says so, when the record cannot be read", async () => {
    const { seen, code } = world(["invalid"]);
    expect(await code).toBe(0);
    expect(seen.bridges).toBe(0);
    expect(seen.said).toHaveLength(1);
  });

  test.each(["native", "invalid"] as const)("stops when the owner becomes %s", async (next) => {
    const { seen, code } = world(["external", "external", next]);
    expect(await code).toBe(0);
    expect(seen).toMatchObject({ bridges: 1, stopped: true });
  });

  test("passes on a failure of the bridge, so macOS starts it again", async () => {
    const { code } = world(["external"], Promise.resolve(1));
    expect(await code).toBe(1);
  });
});

describe("bridgeJob", () => {
  test("uses absolute paths and arguments the bridge accepts", () => {
    const { program, environment, everySeconds } = bridgeJob({
      home: "/cluster",
      profile: "local-minsky",
    });
    expect(program.slice(0, 2).every(isAbsolute)).toBe(true);
    expect(isAbsolute(environment.MINSKY_STATE_DIR)).toBe(true);
    expect(parseForwardArgs(program.slice(2), environment)).toMatchObject({
      kubeconfig: "/cluster/kubeconfig",
      profile: "local-minsky",
      namespace: "local-minsky",
      port: 3000,
    });
    expect(everySeconds).toBeLessThanOrEqual(10);
  });
});
