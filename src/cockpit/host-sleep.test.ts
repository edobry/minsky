import { describe, expect, test } from "bun:test";
import { readHostSleep } from "./host-sleep";

const BOOT = 1797489908;
const SLEEP = 1797758026;
const WAKE = 1797778151;
const NOW = (WAKE + 60) * 1000;
const UNAVAILABLE = { state: "unavailable" } as const;

function sample(sleep: number, wake: number) {
  return [
    `kern.boottime: { sec = ${BOOT}, usec = 460174 } Thu Dec 17`,
    `kern.sleeptime: { sec = ${sleep}, usec = ${sleep ? 817308 : 0} } Sun Dec 20`,
    `kern.waketime: { sec = ${wake}, usec = ${wake ? 997264 : 0} } Sun Dec 20`,
  ].join("\n");
}

const read = (output: string) => readHostSleep("darwin", async () => output, NOW);

describe("last host sleep since boot", () => {
  test("the kernel interval survives a daemon restart after wake", async () => {
    const expected = {
      state: "recorded",
      sleptAtMs: 1797758026817,
      wokeAtMs: 1797778151997,
    } as const;
    const output = sample(SLEEP, WAKE);
    expect(await read(output)).toEqual(expected);
    expect(await readHostSleep("darwin", async () => output, NOW + 1000)).toEqual(expected);
  });

  test("a short sleep uses the kernel endpoints", async () => {
    expect(await read(sample(SLEEP, SLEEP + 180))).toEqual({
      state: "recorded",
      sleptAtMs: 1797758026817,
      wokeAtMs: 1797758206997,
    });
  });

  test("only a successful empty sample means none recorded", async () => {
    expect(await read(sample(0, 0))).toEqual({ state: "none" });
    expect(await read("")).toEqual(UNAVAILABLE);
    expect(await read(sample(0, WAKE))).toEqual(UNAVAILABLE);
    expect(await read(sample(SLEEP, 0))).toEqual(UNAVAILABLE);
  });

  test("rejects incomplete, malformed, reversed, preboot and future times", async () => {
    const valid = sample(SLEEP, WAKE);
    for (const output of [
      valid.split("\n").slice(0, 2).join("\n"),
      valid.replace("817308", "1000000"),
      sample(WAKE, SLEEP),
      sample(BOOT - 1, WAKE),
      sample(SLEEP, WAKE + 120),
    ]) {
      expect(await read(output)).toEqual(UNAVAILABLE);
    }
  });

  test("unsupported hosts and failed reads leave health independent", async () => {
    const fail = async () => {
      throw new Error("read failed");
    };
    expect(await readHostSleep("linux", async () => sample(SLEEP, WAKE), NOW)).toEqual(UNAVAILABLE);
    expect(await readHostSleep("darwin", fail, NOW)).toEqual(UNAVAILABLE);
  });
});
