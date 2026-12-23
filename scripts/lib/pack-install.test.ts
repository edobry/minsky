import { describe, expect, test } from "bun:test";
import { installResult, missingPackMembers } from "./pack-install";

const TIMEOUT_MS = 300_000;
const PRIVATE_OUTPUT = "private fixture value";
const output = { stdout: PRIVATE_OUTPUT, stderr: PRIVATE_OUTPUT };
const timeoutError = Object.assign(new Error(PRIVATE_OUTPUT), { code: "ETIMEDOUT" });

describe("tarball install result", () => {
  test("reports a timeout even when the child was terminated by a signal", () => {
    const result = installResult(
      {
        ...output,
        status: null,
        signal: "SIGTERM",
        error: timeoutError,
      },
      TIMEOUT_MS
    );

    expect(result).toEqual({ ok: false, detail: `timed out after ${TIMEOUT_MS} ms (SIGTERM)` });
  });

  test("retains the configured timeout when the runtime returns no signal", () => {
    const result = installResult(
      { ...output, status: null, signal: null, error: timeoutError },
      TIMEOUT_MS
    );

    expect(result).toEqual({ ok: false, detail: `timed out after ${TIMEOUT_MS} ms` });
  });

  test("reports a nonzero exit without copying install output", () => {
    const result = installResult({ ...output, status: 7, signal: null }, TIMEOUT_MS);

    expect(result).toEqual({ ok: false, detail: "exited with status 7" });
  });

  test("distinguishes a signal from a timeout", () => {
    const result = installResult({ ...output, status: null, signal: "SIGTERM" }, TIMEOUT_MS);

    expect(result).toEqual({ ok: false, detail: "terminated by SIGTERM" });
  });

  test("keeps spawn errors private even if the child returned zero", () => {
    const result = installResult(
      { ...output, status: 0, signal: null, error: new Error(PRIVATE_OUTPUT) },
      TIMEOUT_MS
    );

    expect(result).toEqual({ ok: false, detail: "subprocess error" });
  });

  test("fails closed without a status or signal", () => {
    const result = installResult({ ...output, status: null, signal: null }, TIMEOUT_MS);

    expect(result).toEqual({ ok: false, detail: "no exit status" });
  });

  test("accepts a clean exit", () => {
    const result = installResult({ ...output, status: 0, signal: null }, TIMEOUT_MS);

    expect(result).toEqual({ ok: true, detail: "installed" });
  });
});

describe("required files of a packed tarball", () => {
  const listing =
    "package/package.json\npackage/dist/minsky.js\npackage/dist/skills/corpus/plan-task/SKILL.md\n";

  test("a listing that holds every required path has none missing", () => {
    expect(
      missingPackMembers(listing, ["dist/minsky.js", "dist/skills/corpus/plan-task/SKILL.md"])
    ).toEqual([]);
  });

  test("a required path the tarball does not hold is named", () => {
    expect(
      missingPackMembers(listing, [
        "dist/minsky.js",
        "dist/skills/corpus/implement-task/references/after-pr.md",
      ])
    ).toEqual(["dist/skills/corpus/implement-task/references/after-pr.md"]);
  });

  test("a path that is only the beginning of a member does not count as present", () => {
    expect(missingPackMembers(listing, ["dist/skills/corpus/plan-task"])).toEqual([
      "dist/skills/corpus/plan-task",
    ]);
  });
});
