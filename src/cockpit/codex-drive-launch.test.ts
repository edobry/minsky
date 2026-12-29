/* eslint-disable custom/no-real-fs-in-tests -- Verify executable permissions and lifetime at the OS boundary. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  codexRuntime,
  codexAdapterArgs,
  createApiLauncher,
  resolveInstalledAdapter,
} from "./codex-drive-launch";

test("packaged launches retain automatic adapter resolution without using the drive's cwd", () => {
  expect(codexAdapterArgs(() => null)).toEqual([
    "x",
    "--bun",
    "@agentclientprotocol/codex-acp@1.8.0",
  ]);
  expect(codexAdapterArgs(() => "/installed/adapter.js")).toEqual([
    "--no-env-file",
    "/installed/adapter.js",
  ]);
});

test("API launcher is owner-only, reusable until close, and contains no key values", () => {
  const launcher = createApiLauncher();
  const folder = dirname(launcher.path);
  try {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Cannot verify the API launcher's owner");
    for (const file of [folder, launcher.path]) {
      const stat = statSync(file);
      expect(stat.mode & 0o777).toBe(0o700);
      expect(stat.uid).toBe(uid);
    }
    const program = readFileSync(launcher.path, "utf8");
    expect(program).toContain("env_key");
    expect(program).toContain("OPENAI_API_KEY");
    expect(program).not.toContain("account/login");
    expect(program).not.toContain("approval_policy");
    expect(program).not.toContain("sandbox_mode");
    expect(program).not.toContain("process.argv");
    expect(existsSync(launcher.path)).toBe(true);
  } finally {
    launcher.close();
    launcher.close();
  }
  expect(existsSync(folder)).toBe(false);
});

test("a packaged binary can use a locally installed adapter without resolving project dependencies", () => {
  const resolved = "/opt/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js";
  expect(
    resolveInstalledAdapter(
      true,
      () => {
        throw new Error("must not use a virtual root");
      },
      () => resolved
    )
  ).toBe(resolved);
  expect(
    resolveInstalledAdapter(
      true,
      () => null,
      () => "/tmp/another-program"
    )
  ).toBeNull();
});

test("a native Cockpit without Bun on PATH explains the prerequisite before starting a drive", () => {
  expect(() => codexRuntime(() => null)).toThrow(/Bun.*Cockpit.*PATH/);
  expect(codexRuntime(() => "/opt/bin/bun")).toBe("/opt/bin/bun");
});
