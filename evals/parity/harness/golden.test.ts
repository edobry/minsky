// What every recording has to be. What a recording says is the business of the checks.
import { describe, expect, test } from "bun:test";
import { goldenNames, machinePath, machinePathIn } from "./golden";

describe("a recording holds no path of the machine it was made on", () => {
  test("which such paths are", () => {
    for (const path of [
      "/var/folders/q/T/x",
      "/private/var/folders/q",
      "/Users/me/x",
      "/home/me",
    ]) {
      expect(machinePath(`{"value":"${path}"}`)).not.toBeNull();
      expect(machinePath(`No such file: '${path}'`)).not.toBeNull();
      expect(machinePath(JSON.stringify(`two lines\n${path}`))).not.toBeNull();
    }
    for (const path of ["<folder>/a/home/suite", "/tmp/dev.tsbuildinfo", "/home//", "a/~/home/x"]) {
      expect(machinePath(`{"value":"${path}"}`)).toBeNull();
    }
  });

  test("and no recording has one", () => {
    const named = goldenNames().filter((name) => machinePathIn(name) !== null);
    expect(named).toEqual([]);
  });
});
