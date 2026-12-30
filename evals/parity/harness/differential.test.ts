// The comparison core, checked without Python: each test hands it a stand-in for the oracle.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { PyValue } from "../py/values";
import {
  type Answer,
  assertParity,
  assertStillAnswered,
  collectGolden,
  compareCase,
  type DeclaredInputs,
  declaredCases,
  inputsDrift,
  ParityMismatch,
  recordChecked,
  type RecordingOracle,
  type RecordRequest,
} from "./differential";
import { type Golden, summarizeCoverage } from "./golden";
import { type CoverageReport, OracleFault } from "./oracle";
import { assertRecordingStands } from "./suite";
import { encodeWire, type Wire } from "./wire";

const TARGET = { module: "accounting", fn: "target", sysPath: ["agent"] };
const SOURCE = "agent/accounting.py";
const ADAPTER = { file: "parity/accounting_adapter.py", enters: "tree_digest" };
const WITH_MESSAGES = { messages: true };
const CLASSES_ONLY = { messages: false };

function raising(type: string, message: string): Answer {
  return { outcome: { ok: false, error: { type, message } }, argsAfter: ["a"], kwargsAfter: {} };
}

const INT_FIRST = "'<' not supported between instances of 'int' and 'str'";
const STR_FIRST = "'<' not supported between instances of 'str' and 'int'";

function returning(value: PyValue, argsAfter: Wire[] = ["a"]): Answer {
  return { outcome: { ok: true, value: encodeWire(value) }, argsAfter, kwargsAfter: {} };
}

/** An oracle that gives a fixed answer and reports a fixed file and coverage. */
function standIn(
  answer: Answer,
  file: string | null = null,
  coverage: CoverageReport = {}
): RecordingOracle {
  return {
    hello: () => Promise.resolve({ python: "3.13.18", hashSeed: "0" }),
    sha256: () => Promise.resolve("0".repeat(64)),
    cover: () => Promise.resolve(),
    covered: () => Promise.resolve(coverage),
    callWire: () => Promise.resolve({ ...answer, file }),
  };
}

function request(source: string | null): RecordRequest {
  return {
    name: "stand-in",
    target: TARGET,
    source,
    inputs: "hand-written",
    cases: [{ args: ["a"] }],
  };
}

async function rejection(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => null,
    (error: unknown) => error
  );
}

describe("taking a recording", () => {
  test("it is kept when a second Python process gives the same answers", async () => {
    const kept: Golden[] = [];
    await recordChecked(
      request(null),
      standIn(returning(1n)),
      standIn(returning(1n)),
      (golden) => {
        kept.push(golden);
      },
      WITH_MESSAGES
    );
    expect(kept.length).toBe(1);
    expect(kept[0]?.header.coverage).toBeNull();
  });

  test("it is not kept when the second process returns something else", async () => {
    const kept: Golden[] = [];
    const attempt = recordChecked(
      request(null),
      standIn(returning(1n)),
      standIn(returning(2n)),
      (golden) => {
        kept.push(golden);
      },
      WITH_MESSAGES
    );
    expect(await rejection(attempt)).toBeInstanceOf(ParityMismatch);
    expect(kept).toEqual([]);
  });

  test("it is not kept when the second process leaves other arguments behind", async () => {
    const kept: Golden[] = [];
    const attempt = recordChecked(
      request(null),
      standIn(returning(null, [[encodeWire(1n)]])),
      standIn(returning(null, [[]])),
      (golden) => {
        kept.push(golden);
      },
      WITH_MESSAGES
    );
    const thrown = await rejection(attempt);
    expect(thrown).toBeInstanceOf(ParityMismatch);
    expect(thrown instanceof ParityMismatch && thrown.difference.path).toBe("argsAfter[0]");
    expect(kept).toEqual([]);
  });

  test("an answer from another file than the named source is refused", async () => {
    // Two folders of the benchmark hold a module of the same bare name.
    const attempt = collectGolden(
      standIn(returning(1n), "instructions/score.py"),
      request("agent/comparison/score.py")
    );
    const thrown = await rejection(attempt);
    expect(thrown).toBeInstanceOf(OracleFault);
    expect(String(thrown)).toContain("answered from instructions/score.py");
  });

  test("a recording whose cases never enter the target function is refused", async () => {
    const coverage = { target: { lines: [3, 4], hit: [] }, other: { lines: [7], hit: [7] } };
    const attempt = collectGolden(standIn(returning(1n), SOURCE, coverage), request(SOURCE));
    const thrown = await rejection(attempt);
    expect(thrown).toBeInstanceOf(OracleFault);
    expect(String(thrown)).toContain("no recorded case entered target");
  });

  test("a recording from a benchmark file carries its coverage", async () => {
    const coverage = { target: { lines: [3, 4], hit: [3] }, other: { lines: [7, 8], hit: [] } };
    const golden = await collectGolden(standIn(returning(1n), SOURCE, coverage), request(SOURCE));
    expect(golden.header.coverage).toEqual({
      coveredFunctions: ["target"],
      uncoveredLines: [4],
      unenteredFunctions: { other: [7, 8] },
    });
  });

  test("a recording through an adapter names the adapter and is measured in the source", async () => {
    const coverage = { tree_digest: { lines: [3, 4], hit: [3, 4] } };
    const golden = await collectGolden(standIn(returning(1n), ADAPTER.file, coverage), {
      ...request(SOURCE),
      adapter: ADAPTER,
    });
    expect(golden.header.source?.path).toBe(SOURCE);
    expect(golden.header.adapter).toEqual({
      path: ADAPTER.file,
      sha256: "0".repeat(64),
      enters: "tree_digest",
    });
    expect(golden.header.coverage?.coveredFunctions).toEqual(["tree_digest"]);
  });

  test("an adapter recording answered from the source itself is refused", async () => {
    const coverage = { tree_digest: { lines: [3], hit: [3] } };
    const attempt = collectGolden(standIn(returning(1n), SOURCE, coverage), {
      ...request(SOURCE),
      adapter: ADAPTER,
    });
    const thrown = await rejection(attempt);
    expect(thrown).toBeInstanceOf(OracleFault);
    expect(String(thrown)).toContain(`the recording names ${ADAPTER.file}`);
  });

  test("an adapter recording that never enters the function it is about is refused", async () => {
    const coverage = { tree_digest: { lines: [3], hit: [] }, digest: { lines: [9], hit: [9] } };
    const attempt = collectGolden(standIn(returning(1n), ADAPTER.file, coverage), {
      ...request(SOURCE),
      adapter: ADAPTER,
    });
    const thrown = await rejection(attempt);
    expect(thrown).toBeInstanceOf(OracleFault);
    expect(String(thrown)).toContain("no recorded case entered tree_digest");
  });

  test("an adapter without a source file to call into is refused", async () => {
    const attempt = collectGolden(standIn(returning(1n)), { ...request(null), adapter: ADAPTER });
    expect(String(await rejection(attempt))).toContain("an adapter needs the file it calls into");
  });
});

describe("asking for recorded answers again", () => {
  async function recorded(answer: Answer): Promise<Golden> {
    return collectGolden(standIn(answer), request(null));
  }

  test("a check of exception classes accepts a message Python words differently now", async () => {
    const golden = await recorded(raising("TypeError", INT_FIRST));
    const now = standIn(raising("TypeError", STR_FIRST));
    await assertStillAnswered(golden, now, "now", CLASSES_ONLY);
    await assertRecordingStands({}, golden, now);
    await assertRecordingStands({ messages: false }, golden, now);
  });

  test("a check that compares messages does not", async () => {
    const golden = await recorded(raising("TypeError", INT_FIRST));
    const now = standIn(raising("TypeError", STR_FIRST));
    const direct = await rejection(assertStillAnswered(golden, now, "now", WITH_MESSAGES));
    expect(direct).toBeInstanceOf(ParityMismatch);
    const throughSuite = await rejection(assertRecordingStands({ messages: true }, golden, now));
    expect(throughSuite).toBeInstanceOf(ParityMismatch);
  });

  test("another exception class is a changed answer either way", async () => {
    const golden = await recorded(raising("TypeError", INT_FIRST));
    const now = standIn(raising("ValueError", INT_FIRST));
    expect(await rejection(assertRecordingStands({}, golden, now))).toBeInstanceOf(ParityMismatch);
    expect(await rejection(assertRecordingStands({ messages: true }, golden, now))).toBeInstanceOf(
      ParityMismatch
    );
  });

  test("a recording is kept across a reworded message only when classes are all it compares", async () => {
    const kept: Golden[] = [];
    const keep = (golden: Golden): void => {
      kept.push(golden);
    };
    const first = standIn(raising("TypeError", INT_FIRST));
    const second = standIn(raising("TypeError", STR_FIRST));
    const refused = await rejection(
      recordChecked(request(null), first, second, keep, WITH_MESSAGES)
    );
    expect(refused).toBeInstanceOf(ParityMismatch);
    expect(kept).toEqual([]);
    await recordChecked(request(null), first, second, keep, CLASSES_ONLY);
    expect(kept.length).toBe(1);
  });
});

describe("the inputs of a recording", () => {
  const CHECK: DeclaredInputs = {
    examples: [[1n], ["a"]],
    inputs: fc.integer().map((n): PyValue[] => [BigInt(n)]),
    recorded: 3,
    seed: 7,
  };

  /** A recording of the inputs a check names, with a stand-in for Python. */
  async function recordingOf(check: DeclaredInputs): Promise<Golden> {
    const cases = await declaredCases(check);
    return collectGolden(standIn(returning(null)), { ...request(null), cases });
  }

  test("a recording of the inputs its check names has no drift, however often they are generated", async () => {
    const golden = await recordingOf(CHECK);
    expect(golden.cases.length).toBe(5);
    expect(await inputsDrift(CHECK, golden)).toBeNull();
    expect(await inputsDrift(CHECK, await recordingOf(CHECK))).toBeNull();
  });

  test("an example replaced by another is drift, though the counts and the seed are the same", async () => {
    const golden = await recordingOf(CHECK);
    const replaced = { ...CHECK, examples: [[1n], ["b"]] };
    expect(await inputsDrift(replaced, golden)).toBe(
      "1 of 5 recorded cases are not the inputs the check names now, the first at position 1"
    );
    const swapped = { ...CHECK, examples: [["a"], [1n]] };
    expect(await inputsDrift(swapped, golden)).toContain("2 of 5 recorded cases");
    // An int and a float that are equal as numbers are two inputs.
    const float = { ...CHECK, examples: [[1], ["a"]] };
    expect(await inputsDrift(float, golden)).toContain("the first at position 0");
  });

  test("a row taken out of a recording, or put into it, is drift", async () => {
    const golden = await recordingOf(CHECK);
    const shorter = { ...golden, cases: golden.cases.filter((_, index) => index !== 3) };
    expect(await inputsDrift(CHECK, shorter)).toBe(
      "the recording holds 4 cases and the check names 5"
    );
    const longer = {
      ...golden,
      cases: [...golden.cases, ...golden.cases.filter((_, i) => i === 0)],
    };
    expect(await inputsDrift(CHECK, longer)).toBe(
      "the recording holds 6 cases and the check names 5"
    );
  });

  test("another seed, another generator or another count is drift", async () => {
    const golden = await recordingOf(CHECK);
    expect(await inputsDrift({ ...CHECK, seed: 8 }, golden)).toContain("the first at position 2");
    const shifted = fc.integer().map((n): PyValue[] => [BigInt(n) + 1n]);
    expect(await inputsDrift({ ...CHECK, inputs: shifted }, golden)).toContain(
      "3 of 5 recorded cases"
    );
    expect(await inputsDrift({ ...CHECK, recorded: 4 }, golden)).toBe(
      "the recording holds 5 cases and the check names 6"
    );
  });

  test("other keyword arguments are drift in every case", async () => {
    const named = { ...CHECK, kwargs: { flag: true } };
    const golden = await recordingOf(named);
    expect(await inputsDrift(named, golden)).toBeNull();
    expect(await inputsDrift({ ...named, kwargs: { flag: false } }, golden)).toContain(
      "5 of 5 recorded cases"
    );
    expect(await inputsDrift(CHECK, golden)).toContain("5 of 5 recorded cases");
  });
});

describe("the coverage summary", () => {
  test("names the functions no case entered, and counts a one-line body as entered", () => {
    const summary = summarizeCoverage({
      one_line: { lines: [5], hit: [5] },
      entered: { lines: [7, 8, 9], hit: [7, 8] },
      "entered.<locals>.<lambda>": { lines: [8], hit: [] },
      never: { lines: [11, 12], hit: [] },
      "never.<locals>.<genexpr>": { lines: [12], hit: [] },
    });
    expect(summary).toEqual({
      coveredFunctions: ["entered", "one_line"],
      // Line 8 ran in `entered`, but the lambda written on it never did.
      uncoveredLines: [8, 9],
      unenteredFunctions: { never: [11, 12] },
    });
  });
});

describe("comparing a port with Python", () => {
  const inputs = fc.constant<PyValue[]>(["a"]);
  const options = { runs: 5, seed: 1 };

  test("a port that differs is reported as a mismatch", async () => {
    const thrown = await rejection(
      assertParity(standIn(returning(1n)), TARGET, inputs, () => 2n, options)
    );
    expect(thrown).toBeInstanceOf(ParityMismatch);
    expect(thrown instanceof ParityMismatch && thrown.difference.path).toBe("value");
  });

  test("an oracle that cannot be asked is a fault, never a mismatch", async () => {
    const broken: RecordingOracle = {
      ...standIn(returning(1n)),
      callWire: () => Promise.reject(new OracleFault("the Python oracle exited with code 1")),
    };
    const thrown = await rejection(assertParity(broken, TARGET, inputs, () => 2n, options));
    expect(thrown).toBeInstanceOf(OracleFault);
    expect(thrown).not.toBeInstanceOf(ParityMismatch);
  });

  test("a port is compared on the keyword arguments it leaves behind", () => {
    const python: Answer = {
      outcome: { ok: true, value: encodeWire(1n) },
      argsAfter: ["x"],
      kwargsAfter: { into: ["x"] },
    };
    const forgets = () => 1n;
    const appends = ([value]: PyValue[], kwargs: Record<string, PyValue>) => {
      const into = kwargs.into;
      if (Array.isArray(into)) into.push(value ?? null);
      return 1n;
    };
    expect(compareCase(python, forgets, ["x"], { into: [] })?.path).toBe("kwargsAfter.into");
    expect(compareCase(python, appends, ["x"], { into: [] })).toBeNull();
  });

  test("a port is compared on the positional arguments it leaves behind", () => {
    const python: Answer = {
      outcome: { ok: true, value: null },
      argsAfter: [["x"]],
      kwargsAfter: {},
    };
    expect(compareCase(python, () => null, [[]], {})?.path).toBe("argsAfter[0]");
  });
});
