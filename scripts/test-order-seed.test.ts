import { describe, expect, it } from "bun:test";
import { stripAnsi } from "./run-tests-main-sharded";
import {
  repeatCommand,
  reportsSeed,
  resolveSeed,
  takeOnlyShard,
  type RepeatRecipe,
} from "./test-order-seed";

describe("resolveSeed", () => {
  it("picks a seed when none is given and hands it to every process", () => {
    expect(resolveSeed(["--preload", "./tests/setup.ts"], () => 4711)).toEqual({
      seed: 4711,
      given: false,
      testArgs: ["--preload", "./tests/setup.ts", "--seed=4711"],
    });
  });

  it("keeps a given seed, once, and never picks another", () => {
    const pick = () => {
      throw new Error("a given seed must not be replaced");
    };
    expect(resolveSeed(["--seed=12", "-t", "a name"], pick)).toEqual({
      seed: 12,
      given: true,
      testArgs: ["-t", "a name", "--seed=12"],
    });
  });

  it.each([[["--seed"]], [["--seed=abc"]], [["--seed=-1"]], [["--seed=4294967296"]]])(
    "refuses %p, which bun would read as something else or not at all",
    (args) => {
      expect(() => resolveSeed(args, () => 1)).toThrow("--seed takes one number");
    }
  );

  it("refuses two seeds, because the processes could then differ", () => {
    expect(() => resolveSeed(["--seed=1", "--seed=2"], () => 1)).toThrow("--seed takes one number");
  });
});

describe("takeOnlyShard", () => {
  it("takes the number out and leaves the other arguments", () => {
    expect(takeOnlyShard(["--ci-shards", "--only-shard=3", "--seed=9"])).toEqual({
      only: 3,
      rest: ["--ci-shards", "--seed=9"],
    });
  });

  it("leaves a run without it alone", () => {
    expect(takeOnlyShard(["--seed=9"])).toEqual({ only: undefined, rest: ["--seed=9"] });
  });

  it("refuses a value that names no process", () => {
    expect(() => takeOnlyShard(["--only-shard=first"])).toThrow("--only-shard takes one number");
  });
});

describe("reportsSeed", () => {
  // Copied from `bun test --seed=5` on Bun 1.5.0 with `randomize = true`.
  const shuffled =
    "bun test v1.5.0 (9749a871a)\n\nn1/bbb.test.ts:\n\nn1/aaa.test.ts:\n\n --seed=5\n 2 pass\n 0 fail\n" +
    "Ran 2 tests across 2 files. [35.00ms]\n";
  // The same command with `randomize = false` in bunfig.toml: bun ignores the seed and says nothing.
  const inOrder =
    "bun test v1.5.0 (9749a871a)\n\nn1/aaa.test.ts:\n\n 1 pass\n 0 fail\n" +
    "Ran 1 test across 1 file. [38.00ms]\n";

  it("finds the line bun prints when it shuffles", () => {
    expect(reportsSeed(shuffled, 5)).toBe(true);
  });

  it("does not find it in a run that kept the order given", () => {
    expect(reportsSeed(inOrder, 5)).toBe(false);
  });

  it("does not take another seed for this one: a nested run prints its own", () => {
    expect(reportsSeed(shuffled, 50)).toBe(false);
    expect(reportsSeed(shuffled.replace("--seed=5", "--seed=55"), 5)).toBe(false);
  });

  it("finds it in coloured output once the colour codes are off", () => {
    // What FORCE_COLOR=1 gives on Bun 1.5.0.
    expect(reportsSeed(stripAnsi("\x1b[0m--seed=5\x1b[0m\n"), 5)).toBe(true);
  });
});

describe("repeatCommand", () => {
  const recipe: RepeatRecipe = {
    env: { TEST_SHARD_COUNT: "4" },
    command: ["bun", "scripts/run-tests-main-sharded.ts", "--ci-shards", "--part=1/1"],
    exactSplit: true,
  };

  it("names the whole run", () => {
    expect(repeatCommand(recipe, 77, undefined, undefined)).toBe(
      "TEST_SHARD_COUNT=4 bun scripts/run-tests-main-sharded.ts --ci-shards --part=1/1 --seed=77"
    );
  });

  it("names one process of it", () => {
    expect(repeatCommand(recipe, 77, 2, undefined)).toBe(
      "TEST_SHARD_COUNT=4 bun scripts/run-tests-main-sharded.ts --ci-shards --part=1/1 --seed=77 " +
        "--only-shard=2"
    );
  });

  it("carries the forced time zone of the run over", () => {
    expect(repeatCommand({ ...recipe, env: undefined }, 1, undefined, "Pacific/Kiritimati")).toBe(
      "TZ=Pacific/Kiritimati bun scripts/run-tests-main-sharded.ts --ci-shards --part=1/1 --seed=1"
    );
  });

  it("replaces a seed and a process number that the run was started with", () => {
    const again = { ...recipe, command: [...recipe.command, "--seed=5", "--only-shard=0"] };
    expect(repeatCommand(again, 5, 3, undefined)).toBe(
      "TEST_SHARD_COUNT=4 bun scripts/run-tests-main-sharded.ts --ci-shards --part=1/1 --seed=5 " +
        "--only-shard=3"
    );
  });

  it("quotes what a shell would split", () => {
    const named = { command: ["bun", "scripts/run-tests-hooks.ts", "-t", "it's a name"] };
    expect(repeatCommand({ ...named, exactSplit: true }, 1, undefined, undefined)).toBe(
      "bun scripts/run-tests-hooks.ts -t 'it'\\''s a name' --seed=1"
    );
  });
});

describe("this repository really runs its tests in a random order", () => {
  // The guard against a probe that cannot fail: with `randomize = false` in bunfig.toml a seed
  // changes nothing, and a sweep over seeds would report a clean result having tested nothing.
  it("bun, started here with a seed, says that it shuffled with it", async () => {
    const child = Bun.spawn(
      ["bun", "test", "--seed=20260903", "./packages/domain/src/tasks/task-id.test.ts"],
      { stdout: "ignore", stderr: "pipe" }
    );
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect({ exitCode, shuffled: reportsSeed(stripAnsi(stderr), 20260903) }).toEqual({
      exitCode: 0,
      shuffled: true,
    });
  }, 60_000);
});
