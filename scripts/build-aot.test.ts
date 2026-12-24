import { describe, expect, test } from "bun:test";
import {
  AOT_ENTRY,
  AOT_EXTERNALS,
  MIN_AOT_BUN_VERSION,
  buildNativeCommand,
  buildNativeTypeCheckCommand,
  healthProblem,
  isolatedSmokeEnv,
  meetsMinimumVersion,
  parseArgs,
} from "./build-aot";
import packageJson from "../package.json" with { type: "json" };

describe("check:native-types", () => {
  const check = buildNativeTypeCheckCommand("/opt/bun");
  const build = buildNativeCommand({
    mode: "aot",
    assetDirectory: ".minsky-native-assets-abc",
    bunPath: "/opt/bun",
    entry: AOT_ENTRY,
    outfile: "dist/minsky-aot",
  });
  const definedNames = (cmd: string[]) =>
    cmd.flatMap((arg, i) => (arg === "--define" ? [cmd[i + 1]?.split(":")[0]] : []));

  test("is the script CI runs", () => {
    expect<string | undefined>(packageJson.scripts["check:native-types"]).toBe(
      "bun scripts/build-aot.ts --check-types"
    );
  });

  test("type-checks the entry that build:aot compiles", () => {
    expect(check.slice(0, 3)).toEqual(["/opt/bun", "check", "--aot"]);
    expect(check[check.length - 1]).toBe(AOT_ENTRY);
  });

  test("substitutes the same constants as the build", () => {
    expect(definedNames(check).length).toBeGreaterThan(0);
    expect(definedNames(check)).toEqual(definedNames(build));
  });
});

describe("meetsMinimumVersion", () => {
  test("accepts the minimum and anything newer", () => {
    expect(meetsMinimumVersion("1.5.0", MIN_AOT_BUN_VERSION)).toBe(true);
    expect(meetsMinimumVersion("1.5.3", MIN_AOT_BUN_VERSION)).toBe(true);
    expect(meetsMinimumVersion("1.10.0", MIN_AOT_BUN_VERSION)).toBe(true);
    expect(meetsMinimumVersion("2.0.0", MIN_AOT_BUN_VERSION)).toBe(true);
  });

  test("rejects older Bun, including the current repo pin line", () => {
    expect(meetsMinimumVersion("1.4.2", MIN_AOT_BUN_VERSION)).toBe(false);
    expect(meetsMinimumVersion("1.2.21", MIN_AOT_BUN_VERSION)).toBe(false);
    expect(meetsMinimumVersion("0.9.9", MIN_AOT_BUN_VERSION)).toBe(false);
  });

  test("ignores pre-release and build suffixes when comparing", () => {
    expect(meetsMinimumVersion("1.5.0-canary.3+9749a871a", MIN_AOT_BUN_VERSION)).toBe(true);
    expect(meetsMinimumVersion("1.4.9-canary.1", MIN_AOT_BUN_VERSION)).toBe(false);
  });

  test("rejects an unparseable version rather than guessing", () => {
    expect(meetsMinimumVersion("not-a-version", MIN_AOT_BUN_VERSION)).toBe(false);
  });
});

describe("buildNativeCommand", () => {
  const options = {
    mode: "aot",
    assetDirectory: ".minsky-native-assets-abc",
    bunPath: "/opt/bun",
    entry: AOT_ENTRY,
    outfile: "dist/minsky-aot",
  } as const;
  const cmd = buildNativeCommand(options);

  test("the AOT build always requests both --aot and --compile", () => {
    expect(cmd).toContain("--compile");
    expect(cmd).toContain("--aot");
  });

  test("compiles from TypeScript source, not the minified JS bundle", () => {
    expect(cmd[cmd.length - 1]).toBe("src/native-cli.ts");
    expect(cmd).toContain("--env=disable");
    expect(cmd).not.toContain("--minify");
    expect(cmd.some((a) => a.endsWith("dist/minsky.js"))).toBe(false);
  });

  test("release keeps ordinary compilation and embeds the same files as AOT", () => {
    const release = buildNativeCommand({ ...options, mode: "release" });
    expect(release).toEqual(cmd.filter((arg) => arg !== "--aot"));
    for (const command of [cmd, release]) {
      expect(command).toContain(`--asset=${options.assetDirectory}`);
      expect(command).toContain(`MINSKY_NATIVE_ASSET_DIR:"${options.assetDirectory}"`);
      expect(command.some((arg) => arg.endsWith(".assets"))).toBe(false);
    }
  });

  test("never suppresses type diagnostics", () => {
    expect(cmd.some((a) => a.startsWith("--no-check"))).toBe(false);
    expect(cmd.some((a) => a.includes("skip"))).toBe(false);
  });

  test("externalizes only the AOT externals", () => {
    const externals = cmd.flatMap((a, i) => (a === "--external" ? [cmd[i + 1]] : []));
    expect(externals).toEqual([...AOT_EXTERNALS]);
  });

  test("statically imported packages are embedded, not external", () => {
    for (const pkg of ["typescript", "tiktoken", "@pnpm/tabtab"]) {
      expect(AOT_EXTERNALS).not.toContain(pkg);
    }
  });

  test("starts with the given bun binary and its build subcommand", () => {
    expect(cmd.slice(0, 2)).toEqual(["/opt/bun", "build"]);
    expect(cmd).toContain("--outfile=dist/minsky-aot");
  });
});

describe("isolatedSmokeEnv", () => {
  test("points every home/state root at the isolated directory", () => {
    const env = isolatedSmokeEnv("/tmp/iso", { PATH: "/usr/bin", HOME: "/Users/me" });
    expect(env.HOME).toBe("/tmp/iso");
    expect(env.XDG_CONFIG_HOME).toBe("/tmp/iso/.config");
    expect(env.XDG_STATE_HOME).toBe("/tmp/iso/.local/state");
    expect(env.PATH).toBe("/usr/bin");
  });

  test("drops inherited Minsky configuration so the probe cannot reach real state", () => {
    const env = isolatedSmokeEnv("/tmp/iso", {
      PATH: "/usr/bin",
      MINSKY_PERSISTENCE_POSTGRES_URL: "postgres://x",
      MINSKY_POSTGRES_URL: "postgres://y",
      MINSKY_MCP_AUTH_TOKEN: "t",
      DATABASE_URL: "postgres://example",
      GH_TOKEN: "example",
    });
    expect(Object.keys(env).filter((k) => k.startsWith("MINSKY_"))).toEqual([]);
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
  });
});

describe("healthProblem", () => {
  const ok = { status: "ok", service: "minsky-mcp", pid: 4242 };

  test("accepts a healthy body from the spawned process", () => {
    expect(healthProblem(ok, 4242)).toBeNull();
  });

  test("rejects a healthy minsky-mcp answered by a different process", () => {
    expect(healthProblem({ ...ok, pid: 999 }, 4242)).toMatch(/not the spawned executable/);
  });

  test("rejects a body with no pid rather than assuming it matches", () => {
    expect(healthProblem({ status: "ok", service: "minsky-mcp" }, 4242)).toMatch(/pid/);
  });

  test("rejects the wrong service identity and a non-ok status", () => {
    expect(healthProblem({ ...ok, service: "minsky-cockpit" }, 4242)).toMatch(/service/);
    expect(healthProblem({ ...ok, status: "degraded" }, 4242)).toMatch(/status/);
  });

  test("rejects a health reply that identifies the wrong native build commit", () => {
    expect(healthProblem({ ...ok, commit: "old" }, 4242, "current")).toMatch(/commit/);
    expect(healthProblem({ ...ok, commit: "current" }, 4242, "current")).toBeNull();
  });

  test("rejects no response", () => {
    expect(healthProblem(null, 4242)).toMatch(/no \/health response/);
  });
});

describe("parseArgs", () => {
  test("defaults to a native output outside the portable package without verification", () => {
    expect(parseArgs([])).toEqual({ outfile: "dist-native/minsky-aot", verify: false });
  });

  test("reads --outfile and --verify", () => {
    expect(parseArgs(["--outfile=/tmp/m", "--verify"])).toEqual({
      outfile: "/tmp/m",
      verify: true,
    });
  });

  test("rejects unknown flags instead of silently ignoring them", () => {
    expect(() => parseArgs(["--no-aot"])).toThrow(/Unknown argument/);
  });
});
