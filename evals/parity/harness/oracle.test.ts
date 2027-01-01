import { afterAll, describe, expect, test } from "bun:test";
import { pyRound } from "../py/float";
import { liveTest } from "./live";
import { closeSharedOracles, liveRequested, Oracle, OracleFault, sharedOracle } from "./oracle";
import { decodeWire } from "./wire";

/** The Python module whose functions exist to check the oracle itself. */
const SELFCHECK = "parity.selfcheck";

if (liveRequested()) afterAll(closeSharedOracles);

describe("the Python oracle", () => {
  test("the rounding example that started this: Python keeps 0.000976562, toFixed does not", () => {
    expect(pyRound(0.0009765625, 9n)).toBe(0.000976562);
    expect(Number((0.0009765625).toFixed(9))).toBe(0.000976563);
  });

  liveTest("answers with the value Python computes", async () => {
    const oracle = await sharedOracle();
    const reply = await oracle.call({ module: "builtins", fn: "round" }, [0.0009765625, 9n]);
    expect(reply.outcome.ok && decodeWire(reply.outcome.value)).toBe(0.000976562);
  });

  liveTest("reports a Python exception by class, message and base classes", async () => {
    const oracle = await sharedOracle();
    const reply = await oracle.call({ module: "operator", fn: "truediv" }, [1n, 0n]);
    expect(reply.outcome).toEqual({
      ok: false,
      error: {
        type: "ZeroDivisionError",
        message: "division by zero",
        mro: ["ZeroDivisionError", "ArithmeticError", "Exception", "BaseException"],
      },
    });
  });

  liveTest("refuses a module that is neither the benchmark's nor a named reference", async () => {
    const oracle = await sharedOracle();
    for (const module of ["os", "subprocess", "harbor", "no_such_module"]) {
      const attempt = oracle.call({ module, fn: "getcwd" }, []);
      await expect(attempt).rejects.toThrow(OracleFault);
      await expect(attempt).rejects.toThrow(/refused/);
    }
  });

  liveTest("refuses the built-ins that run or load what they are handed", async () => {
    const oracle = await sharedOracle();
    for (const fn of ["eval", "exec", "open", "__import__"]) {
      await expect(oracle.call({ module: "builtins", fn }, ["1"])).rejects.toThrow(/refused/);
    }
  });

  liveTest("refuses a dotted path that leaves the named module", async () => {
    const oracle = await sharedOracle();
    // A built-in function knows its module, and that module holds `eval`.
    const viaBuiltin = oracle.call({ module: "builtins", fn: "print.__self__.eval" }, ["1"]);
    await expect(viaBuiltin).rejects.toThrow(/refused: .*reaches the module builtins/);
    // A benchmark file imports other modules, and their names are attributes of it.
    const viaImport = oracle.call({ module: "accounting", fn: "json.loads", sysPath: ["agent"] }, [
      "[1]",
    ]);
    await expect(viaImport).rejects.toThrow(/refused: .*reaches the module json/);
  });

  liveTest("refuses a name a benchmark file only imported", async () => {
    const oracle = await sharedOracle();
    const attempt = oracle.call({ module: "accounting", fn: "Path", sysPath: ["agent"] }, ["x"]);
    await expect(attempt).rejects.toThrow(/refused: Path is not defined in accounting/);
  });

  liveTest("refuses a second file under a module name it has already loaded", async () => {
    // `instructions/score.py` and `agent/comparison/score.py` are both imported as `score`.
    // Python keeps whichever a process loaded first, so the second request must not be served
    // from it. This uses an oracle of its own: the shared one must stay free of either.
    const oracle = await Oracle.start({ hashSeed: 0 });
    try {
      const first = oracle.call({ module: "score", fn: "absent", sysPath: ["instructions"] }, []);
      await expect(first).rejects.toThrow(/AttributeError/);
      const second = oracle.call(
        { module: "score", fn: "absent", sysPath: ["agent/comparison"] },
        []
      );
      await expect(second).rejects.toThrow(/refused: score resolves to .*instructions/);
    } finally {
      await oracle.close();
    }
  });

  liveTest("says which file answered", async () => {
    const oracle = await sharedOracle();
    const digest = await oracle.call({ module: "accounting", fn: "digest", sysPath: ["agent"] }, [
      "",
    ]);
    expect(digest.file).toBe("agent/accounting.py");
    const round = await oracle.call({ module: "builtins", fn: "round" }, [1.5]);
    expect(round.file).toBeNull();
  });

  liveTest("reports what a call leaves in an argument passed by keyword", async () => {
    const oracle = await sharedOracle();
    const reply = await oracle.call({ module: SELFCHECK, fn: "keep" }, ["x"], {
      into: ["w"],
    });
    expect(reply.outcome.ok && decodeWire(reply.outcome.value)).toBe(2n);
    expect(reply.kwargsAfter).toEqual({ into: ["w", "x"] });
  });

  liveTest("keeps its own input out of reach of the called code", async () => {
    const oracle = await sharedOracle();
    // The second request is already waiting on the pipe while the first one runs. Code that
    // could read the oracle's input would take a byte of it.
    const [empty, hello] = await Promise.all([
      oracle.call({ module: SELFCHECK, fn: "stdin_is_empty" }, []),
      oracle.hello(),
    ]);
    expect(empty.outcome.ok && decodeWire(empty.outcome.value)).toBe(true);
    expect(hello.python).toMatch(/^3\./);
  });

  liveTest("reports a one-line function as entered and names the ones nobody entered", async () => {
    const oracle = await Oracle.start({ hashSeed: 0 });
    try {
      await oracle.cover("parity/selfcheck.py");
      await oracle.call({ module: SELFCHECK, fn: "one_line" }, [1n]);
      const report = await oracle.covered();
      const oneLine = report.one_line ?? { lines: [], hit: [] };
      expect(oneLine.lines.length).toBe(1);
      expect(oneLine.hit).toEqual(oneLine.lines);
      const never = report.never_called ?? { lines: [], hit: [0] };
      expect(never.lines.length).toBeGreaterThan(0);
      expect(never.hit).toEqual([]);
    } finally {
      await oracle.close();
    }
  });

  liveTest("calls a file of the benchmark, imported the way the benchmark imports it", async () => {
    const oracle = await sharedOracle();
    const bare = await oracle.call({ module: "accounting", fn: "digest", sysPath: ["agent"] }, [
      "",
    ]);
    const packaged = await oracle.call({ module: "agent.accounting", fn: "digest" }, [""]);
    expect(bare.outcome).toEqual(packaged.outcome);
    expect(bare.outcome.ok && decodeWire(bare.outcome.value)).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });

  liveTest("a result with no place on the wire is a fault, never a value", async () => {
    const oracle = await sharedOracle();
    const attempt = oracle.call({ module: "builtins", fn: "object" }, []);
    await expect(attempt).rejects.toThrow(/Unencodable/);
  });
});
