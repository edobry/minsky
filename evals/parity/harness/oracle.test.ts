import { afterAll, describe, expect, test } from "bun:test";
import { pyRound } from "../py/float";
import { liveTest } from "./live";
import { closeSharedOracles, liveRequested, OracleFault, sharedOracle } from "./oracle";
import { decodeWire } from "./wire";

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
