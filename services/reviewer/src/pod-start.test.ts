import { describe, expect, test } from "bun:test";
import { prepare, waitForServices } from "./pod-start";

const INSTALLED = "claude_program.installed";
const HOSTS = ["a.example", "b.example"];

/** A clock that only moves when somebody waits, and services that answer from a given time on. */
function world(answersFrom: Record<string, number>) {
  let now = 0;
  const asked: string[] = [];
  return {
    asked,
    deps: {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
      ask: async (host: string) => {
        asked.push(host);
        if (now < (answersFrom[host] ?? 0)) throw new Error("ECONNRESET");
      },
    },
  };
}

describe("before the Reviewer starts", () => {
  test("a download that is refused in the first seconds still succeeds", async () => {
    const { deps } = world({ "a.example": 6_000 });
    const install = async () => {
      if (deps.now() < 6_000) return { event: "claude_program.failed", message: "refused" };
      return { event: INSTALLED, message: "" };
    };
    const outcome = await prepare("/opt/claude", HOSTS, { ...deps, install });
    expect(outcome).toMatchObject({ program: { event: INSTALLED }, silent: [] });
  });

  test("a silent service does not keep the program away", async () => {
    const { deps } = world({ "b.example": Number.POSITIVE_INFINITY });
    const install = async (folder: string) => ({
      event: INSTALLED,
      message: folder,
    });
    expect(await prepare("/opt/claude", HOSTS, { ...deps, install })).toMatchObject({
      program: { message: "/opt/claude" },
      silent: ["b.example"],
    });
  });
});

describe("waiting for the network of a new pod", () => {
  test("goes on at once when every service answers", async () => {
    const { deps, asked } = world({});
    expect(await waitForServices(HOSTS, deps)).toEqual([]);
    expect(asked).toEqual(HOSTS);
  });

  test("waits out the first seconds, and asks only the ones that did not answer again", async () => {
    const { deps, asked } = world({ "b.example": 7_000 });
    expect(await waitForServices(HOSTS, deps)).toEqual([]);
    expect(deps.now()).toBeGreaterThanOrEqual(7_000);
    expect(deps.now()).toBeLessThan(9_000);
    expect(asked.filter((host) => host === "a.example")).toHaveLength(1);
  });

  test("gives up after half a minute and names who is missing, so the pod starts anyway", async () => {
    const { deps } = world({ "b.example": Number.POSITIVE_INFINITY });
    expect(await waitForServices(HOSTS, deps)).toEqual(["b.example"]);
    expect(deps.now()).toBeGreaterThanOrEqual(30_000);
    expect(deps.now()).toBeLessThan(35_000);
  });
});
