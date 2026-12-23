import { describe, expect, test } from "bun:test";
import { parseInstallArgs, activeRelease } from "./install-aot";

describe("native install plan", () => {
  test("previews every action unless explicitly executed", () => {
    for (const action of ["install", "rollback", "uninstall"]) {
      expect(parseInstallArgs([action, "--prefix=/a b"])).toMatchObject({
        action,
        prefix: "/a b",
        execute: false,
      });
    }
    expect(parseInstallArgs(["install", "--execute"]).execute).toBe(true);
  });

  test("rejects ambiguous operations and empty paths", () => {
    for (const args of [["install", "--prefix="], ["remove"], ["rollback", "--force"]]) {
      expect(() => parseInstallArgs(args)).toThrow();
    }
  });

  test("only accepts the exact managed relative link", () => {
    const id = "a".repeat(64);
    const target = `.minsky-aot/${id}/minsky-aot`;
    expect(activeRelease(target)).toBe(id);
    for (const other of [
      `../${target}`,
      `/${target}`,
      `${target}/extra`,
      ".minsky-aot/../minsky-aot",
    ]) {
      expect(() => activeRelease(other)).toThrow();
    }
  });
});
