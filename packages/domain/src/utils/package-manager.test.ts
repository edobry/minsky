/* eslint-disable custom/no-real-fs-in-tests -- the default command runner starts a real shell, and the file through which the test and that shell meet has to be real too; each test has its own mkdtemp folder. */
import { afterEach, describe, test, expect, beforeEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clock, untilTrue } from "@minsky/shared/test-support/fake-clock";
import {
  detectPackageManager,
  getInstallCommand,
  installDependencies,
  formatInstallError,
  defaultPackageManagerDependencies,
} from "./package-manager";
import type { PackageManagerDependencies } from "./package-manager";
import { createPartialMock } from "../../../../src/utils/test-utils/mocking";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // intentional-swallow: signal 0 to a process that is gone throws, and that is the answer.
    return false;
  }
}

describe("Package Manager Utilities with Dependency Injection", () => {
  let mockDeps: PackageManagerDependencies;

  beforeEach(() => {
    // Use established createPartialMock pattern instead of manual mock creation
    mockDeps = createPartialMock<PackageManagerDependencies>({
      fs: {
        existsSync: () => false, // Default: no files exist
      },
      process: {
        runCommand: async () => "Success",
      },
      logger: {
        debug: () => {},
        error: () => {},
      },
    });
  });

  describe("detectPackageManager", () => {
    test("detects bun from bun.lock", () => {
      // Override specific method using established pattern
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("bun.lock"),
        },
      });

      const result = detectPackageManager("/fake/repo", mockDeps);
      expect(result).toBe("bun");
    });

    test("detects yarn from yarn.lock", () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("yarn.lock"),
        },
      });

      const result = detectPackageManager("/fake/repo", mockDeps);
      expect(result).toBe("yarn");
    });

    test("detects pnpm from pnpm-lock.yaml", () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("pnpm-lock.yaml"),
        },
      });

      const result = detectPackageManager("/fake/repo", mockDeps);
      expect(result).toBe("pnpm");
    });

    test("detects npm from package-lock.json", () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package-lock.json"),
        },
      });

      const result = detectPackageManager("/fake/repo", mockDeps);
      expect(result).toBe("npm");
    });

    test("defaults to npm if only package.json exists", () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package.json"),
        },
      });

      const result = detectPackageManager("/fake/repo", mockDeps);
      expect(result).toBe("npm");
    });

    test("returns undefined if no package files exist", () => {
      // Uses default mock that returns false for all files
      const result = detectPackageManager("/fake/repo", mockDeps);
      expect(result).toBeUndefined();
    });
  });

  describe("getInstallCommand", () => {
    test("returns correct command for bun", () => {
      const result = getInstallCommand("bun");
      expect(result).toBe("bun install");
    });

    test("returns correct command for npm", () => {
      const result = getInstallCommand("npm");
      expect(result).toBe("npm install");
    });

    test("returns correct command for yarn", () => {
      const result = getInstallCommand("yarn");
      expect(result).toBe("yarn");
    });

    test("returns correct command for pnpm", () => {
      const result = getInstallCommand("pnpm");
      expect(result).toBe("pnpm install");
    });

    test("returns undefined for unknown package manager", () => {
      const result = getInstallCommand("unknown" as any);
      expect(result).toBeUndefined();
    });
  });

  describe("installDependencies", () => {
    test("successfully installs dependencies", async () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package.json"),
        },
        process: {
          runCommand: async () => "Success",
        },
      });

      const result = await installDependencies("/fake/repo", {}, mockDeps);
      expect(result.success).toBe(true);
    });

    test("uses provided package manager if specified", async () => {
      const result = await installDependencies(
        "/fake/repo",
        {
          packageManager: "bun",
          quiet: false,
        },
        mockDeps
      );

      expect(result.success).toBe(true);
    });

    test("handles no package manager detected", async () => {
      // Uses default mock that returns false for all files
      const result = await installDependencies("/fake/repo", {}, mockDeps);

      expect(result.success).toBe(false);
      expect(result.error).toBe("No package manager detected for this project");
    });

    test("handles unsupported package manager", async () => {
      const result = await installDependencies(
        "/fake/repo",
        {
          packageManager: "unknown" as any,
        },
        mockDeps
      );

      expect(result.success).toBe(false);
      // An explicit-but-unrecognized packageManager is truthy, so detection is
      // skipped and getInstallCommand returns undefined → this message (not the
      // "no package manager detected" path, which only fires when detection runs).
      expect(result.error).toBe("Unsupported package manager: unknown");
    });

    test("runs one install at a time in a directory", async () => {
      const running: string[] = [];
      let most = 0;
      const deps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        process: {
          runCommand: async (command: string) => {
            most = Math.max(most, running.push(command));
            await Bun.sleep(5);
            running.pop();
            return "";
          },
        },
      });
      const install = () => installDependencies("/fake/repo", { packageManager: "bun" }, deps);

      const results = await Promise.all([install(), install(), install()]);

      expect(results.every(({ success }) => success)).toBe(true);
      expect(most).toBe(1);
    });

    test("handles installation errors", async () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package.json"),
        },
        process: {
          runCommand: async () => {
            throw new Error("Installation failed");
          },
        },
      });

      const result = await installDependencies("/fake/repo", {}, mockDeps);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Installation failed");
    });

    test("discards the output when quiet", async () => {
      let executedOptions: any = null;

      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package.json"),
        },
        process: {
          runCommand: async (command: string, options: any) => {
            executedOptions = options;
            return "Success";
          },
        },
      });

      await installDependencies("/fake/repo", { quiet: true }, mockDeps);

      expect(executedOptions.captureOutput).toBe(false);
    });

    test("captures the output when not quiet (mt#2209)", async () => {
      let executedOptions: any = null;

      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package.json"),
        },
        process: {
          runCommand: async (command: string, options: any) => {
            executedOptions = options;
            return "Success";
          },
        },
      });

      await installDependencies("/fake/repo", { quiet: false }, mockDeps);

      expect(executedOptions).toMatchObject({ cwd: "/fake/repo", captureOutput: true });
    });

    test("surfaces captured stderr/stdout when the install fails (mt#2209)", async () => {
      mockDeps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        fs: {
          existsSync: (filepath: string) => filepath.includes("package.json"),
        },
        process: {
          runCommand: async () => {
            // The runner's failure shape: the error carries the captured streams.
            const err: any = new Error("Command failed: bun install");
            err.stderr = Buffer.from("error: lockfile had changes, but lockfile is frozen");
            err.stdout = Buffer.from("bun install v1.2.21");
            throw err;
          },
        },
      });

      const result = await installDependencies("/fake/repo", {}, mockDeps);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Command failed: bun install");
      expect(result.error).toContain("lockfile is frozen");
      expect(result.error).toContain("bun install v1.2.21");
    });
  });

  describe("the default command runner (mt#5905)", () => {
    const { runCommand } = defaultPackageManagerDependencies.process;
    const options = { cwd: import.meta.dir, captureOutput: true, timeoutMs: 10_000 };
    let folder = "";

    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), "package-manager-"));
    });
    afterEach(() => {
      clock.useRealTimers();
      rmSync(folder, { recursive: true, force: true });
    });

    test("leaves the event loop free while the command runs", async () => {
      // One long-lived server runs installs for every caller. A command that holds
      // the event loop stops every other call until it ends, so no timer fires.
      // This one ends only when a timer has written the file.
      const go = join(folder, "go");
      const running = runCommand(
        `while [ ! -e '${go}' ]; do sleep 0.02; done; echo released`,
        options
      );
      setTimeout(() => writeFileSync(go, ""), 10);

      expect(await running).toBe("released\n");
    });

    test("resolves with the captured standard output", async () => {
      expect(await runCommand("echo installed", options)).toBe("installed\n");
    });

    test("an install's variables reach the command, beside the caller's own environment", async () => {
      const deps = createPartialMock<PackageManagerDependencies>({
        ...mockDeps,
        process: {
          runCommand: (_command, given) =>
            runCommand('echo "$MADE_UP_VARIABLE ${PATH:+with a path}"', given),
        },
      });

      const result = await installDependencies(
        import.meta.dir,
        { packageManager: "bun", env: { MADE_UP_VARIABLE: "made-up" } },
        deps
      );

      expect(result.output).toBe("made-up with a path\n");
    });

    test("rejects with both captured streams when the command fails", async () => {
      const failure = await runCommand(
        "echo partial; echo broken lockfile >&2; exit 3",
        options
      ).catch((error: unknown) => error);

      const message = formatInstallError(failure);
      expect(message).toContain("exit code 3");
      expect(message).toContain("partial");
      expect(message).toContain("broken lockfile");
    });

    test("rejects when the command cannot be started", async () => {
      const failure = await runCommand("echo never", {
        ...options,
        cwd: "/no/such/directory/mt5905",
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
    });

    test("stops a command that runs too long, and keeps what it printed", async () => {
      // Prints its own process id, then becomes a process that would outlive the test. The limit
      // runs on the test's clock and is reached only when the output is there.
      clock.useFakeTimers();
      const printed = join(folder, "printed");
      const stopped = runCommand(`echo $$; : > '${printed}'; exec sleep 60`, {
        ...options,
        timeoutMs: 300,
      }).catch((error: unknown) => error);
      await untilTrue(() => existsSync(printed));
      // The output is in the pipe; these turns of the event loop take it out.
      for (let turn = 0; turn < 10; turn++) await new Promise((done) => setImmediate(done));
      clock.advanceTimersByTime(300);
      const failure = await stopped;

      expect(formatInstallError(failure)).toContain("stopped after 0.3 s");
      const pid = Number((failure as { stdout?: string }).stdout);
      expect(pid).toBeGreaterThan(0);
      await untilTrue(() => !isRunning(pid));
    });
  });

  describe("formatInstallError (mt#2209)", () => {
    test("falls back to the error message when no captured streams are present", () => {
      expect(formatInstallError(new Error("detection error, no streams"))).toBe(
        "detection error, no streams"
      );
    });

    test("appends captured stderr and stdout (Buffer) to the base message", () => {
      const err: any = new Error("Command failed");
      err.stderr = Buffer.from("stderr text");
      err.stdout = Buffer.from("stdout text");
      const formatted = formatInstallError(err);
      expect(formatted).toContain("Command failed");
      expect(formatted).toContain("stderr text");
      expect(formatted).toContain("stdout text");
    });

    test("accepts string streams as well as Buffers", () => {
      const err: any = new Error("Command failed");
      err.stderr = "string stderr";
      const formatted = formatInstallError(err);
      expect(formatted).toContain("string stderr");
    });
  });
});
