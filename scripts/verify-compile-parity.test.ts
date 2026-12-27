/* eslint-disable custom/no-real-fs-in-tests -- the subject reads real folders */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkSourceBreadth } from "./verify-compile-parity";

let root: string;

function rules(folder: string, ...ids: string[]): void {
  mkdirSync(join(root, folder), { recursive: true });
  for (const id of ids) writeFileSync(join(root, folder, `${id}.mdc`), "made up");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "compile-parity-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("checkSourceBreadth", () => {
  test("passes when both sides hold the rules", async () => {
    rules(".minsky/rules", "sample");
    rules(".cursor/rules", "sample");
    expect((await checkSourceBreadth(root)).pass).toBe(true);
  });

  test("does not pass without the generated folder", async () => {
    rules(".minsky/rules", "sample");
    const result = await checkSourceBreadth(root);
    expect(result.pass).toBe(false);
    expect(JSON.stringify(result.details)).toContain("No rule files in: .cursor/rules.");
    expect(JSON.stringify(result.details)).toContain("bun run src/cli.ts compile");
  });

  test("does not pass with no rules on either side", async () => {
    expect((await checkSourceBreadth(root)).pass).toBe(false);
  });
});
