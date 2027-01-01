import { describe, expect, test } from "bun:test";
import { refuseUnauthorizedImplementationHold } from "@minsky/domain/session/implementation-hold";
import { offlineDispatchInput } from "./clove-start/workflow";
import { checks, options, result } from "./verify-clove-start";

const binary = "/opt/bin/clove";
const execute = "--execute";
const flag = "--clove";

describe("isolated Clove start verification", () => {
  test("the offline dispatch supplies no authorization to withhold publication", () => {
    const request = offlineDispatchInput(binary);
    expect(request.type).toBe("implementation");
    expect(request.cloveBinary).toBe(binary);
    expect(Object.hasOwn(request, "principalHoldQuote")).toBe(true);
    expect(request.principalHoldQuote).toBeUndefined();
    expect(() => refuseUnauthorizedImplementationHold(request)).not.toThrow();
    expect(() =>
      refuseUnauthorizedImplementationHold({ ...request, instructions: "Do not push." })
    ).toThrow(/principal-quoted authorization/);
  });

  test("previews without a binary and with an explicit binary", () => {
    expect(options([]).execute).toBe(false);
    expect(options([flag, binary])).toEqual({ execute: false, clove: binary });
    expect(options([execute, flag, binary])).toEqual({ execute: true, clove: binary });
  });

  test("refuses ambiguous inputs before allocating a fixture", () => {
    for (const args of [
      [execute],
      [flag, "./clove"],
      [execute, execute, flag, binary],
      [flag, binary, flag, binary],
      ["--apply"],
      ["untrusted"],
    ]) {
      expect(() => options(args)).toThrow();
    }
  });

  test("requires every check in order and a clean exit", () => {
    expect(result(checks, 0).status).toBe("passed");
    expect(result(checks, 1).status).toBe("failed");
    expect(result(checks.slice(1), 0).status).toBe("failed");
    expect(result([...checks, checks[0]], 0).status).toBe("failed");
    const interrupted = result(checks.slice(0, 2), 0);
    expect(interrupted.status).toBe("failed");
    expect(interrupted.failedCheck).toBe(checks[2]);
    expect(interrupted.checks[checks[0]]).toBe("passed");
    expect(interrupted.checks[checks[3]]).toBe("pending");
  });

  test("a source update alone cannot attest to preserving a dirty manifest", () => {
    const edit = "manifest-edit-update";
    const proof = checks.filter((check: string) => check !== edit);
    expect(result(proof, 0)).toMatchObject({ status: "failed", failedCheck: edit });
  });

  test("requires the same workspace to become usable after restoring the manifest", () => {
    const retry = "manifest-retry";
    const proof = checks.filter((check: string) => check !== retry);
    expect(result(proof, 0)).toMatchObject({ status: "failed", failedCheck: retry });
  });

  test("never repeats unexpected child output as evidence", () => {
    const unexpected = "private error";
    const failure = result([checks[0], unexpected], 1);
    expect(failure.failedCheck).toBe(checks[1]);
    expect(JSON.stringify(failure)).not.toContain(unexpected);
  });
});
