/**
 * Unit tests for the cli-entry.ts bin entry logic (mt#1740).
 *
 * Bundle decisions use injected dependencies. The linked launcher tests use
 * isolated repositories and tiny programs to observe real process replacement.
 */

import { spawnSync } from "child_process";
import { minskyEnvironment } from "../../src/utils/test-utils/isolated-environment";
import { afterEach, beforeEach, describe, test, expect } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- reads the real committed source of the file under test (mt#3735's import-ordering check), not test-state faking; same exemption shape as tests/integration/short-id-conflict-inference reading the committed migration journal
import {
  copyFileSync,
  realpathSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- for buildAside, which works on real files
import { tmpdir } from "os";
import { join, dirname } from "path";
import { ACTIVE, buildId, cacheDirectory, executableStamp } from "../../scripts/lib/cli-aot-cache";
import {
  buildAside,
  bunBuildArgs,
  bunBuildCommand,
  computeBundleDecision,
} from "../../scripts/cli-entry";
import type { FsDeps, ExecDeps, StderrDeps } from "../../scripts/cli-entry";

// ─── Test helpers ─────────────────────────────────────────────────────────────

const PACKAGE_ROOT = "/fake/package/root";
const BUNDLE_PATH = `${PACKAGE_ROOT}/dist/minsky.js`;
const STAMP_PATH = `${PACKAGE_ROOT}/dist/.build-stamp`;
const SOURCE_PATH = `${PACKAGE_ROOT}/src/cli.ts`;

const CURRENT_HEAD = "abc123def456abc123def456abc123def456abc1";
const OLD_HEAD = "000000000000000000000000000000000000dead";

/** Build a FsDeps mock with configurable state. */
function makeFsDeps(opts: {
  sourceExists?: boolean;
  bundleExists?: boolean;
  stampContent?: string | null; // null = throw (missing stamp)
  realpathResult?: string;
  writeFileThrows?: boolean;
}): FsDeps & { writtenFiles: Record<string, string> } {
  const writtenFiles: Record<string, string> = {};

  return {
    writtenFiles,

    existsSync(path: string): boolean {
      if (path === SOURCE_PATH) return opts.sourceExists ?? true;
      if (path === BUNDLE_PATH) {
        // After a write, reflect the written state
        if (path in writtenFiles) return true;
        return opts.bundleExists ?? false;
      }
      return false;
    },

    readFileSync(path: string): string {
      if (path === STAMP_PATH) {
        if (opts.stampContent === null || opts.stampContent === undefined) {
          throw new Error("ENOENT: no such file");
        }
        return opts.stampContent;
      }
      throw new Error(`Unexpected readFileSync path: ${path}`);
    },

    writeFileSync(path: string, data: string): void {
      if (opts.writeFileThrows) {
        throw new Error("EACCES: permission denied");
      }
      writtenFiles[path] = data;
    },

    realpathSync(path: string): string {
      return opts.realpathResult ?? path;
    },
  };
}

/** Build an ExecDeps mock. */
function makeExecDeps(opts: {
  gitHead?: string;
  bunBuildExitCode?: number;
}): ExecDeps & { buildCalls: Array<{ cwd: string; bundlePath: string; sourcePath: string }> } {
  const buildCalls: Array<{ cwd: string; bundlePath: string; sourcePath: string }> = [];

  return {
    buildCalls,

    gitRevParseHead(_cwd: string): string {
      return opts.gitHead ?? CURRENT_HEAD;
    },

    bunBuild(args): number {
      buildCalls.push(args);
      return opts.bunBuildExitCode ?? 0;
    },
  };
}

/** Build a StderrDeps mock. */
function makeStderrDeps(): StderrDeps & { messages: string[] } {
  const messages: string[] = [];
  return {
    messages,
    write(message: string): void {
      messages.push(message);
    },
  };
}

// ─── Source-install detection ─────────────────────────────────────────────────

describe("computeBundleDecision / source-install detection", () => {
  test("detects source install when src/cli.ts exists", () => {
    const fs = makeFsDeps({ sourceExists: true, bundleExists: true, stampContent: CURRENT_HEAD });
    const exec = makeExecDeps({});
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.isSourceInstall).toBe(true);
  });

  test("detects published install when src/cli.ts is absent", () => {
    const fs = makeFsDeps({ sourceExists: false, bundleExists: true, stampContent: null });
    const exec = makeExecDeps({});
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.isSourceInstall).toBe(false);
  });

  test("published install: does not attempt rebuild even if no bundle yet", () => {
    const fs = makeFsDeps({ sourceExists: false, bundleExists: false, stampContent: null });
    const exec = makeExecDeps({});
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(false);
    expect(exec.buildCalls).toHaveLength(0);
  });
});

// ─── Freshness check ─────────────────────────────────────────────────────────

describe("computeBundleDecision / freshness check", () => {
  test("stamp matches HEAD → skips rebuild, reports no rebuild", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: true,
      stampContent: CURRENT_HEAD,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(false);
    expect(exec.buildCalls).toHaveLength(0);
  });

  test("stamp is stale (different HEAD) → triggers rebuild", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: OLD_HEAD,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 0 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(true);
    expect(exec.buildCalls).toHaveLength(1);
    expect(exec.buildCalls[0]).toEqual({
      cwd: PACKAGE_ROOT,
      bundlePath: BUNDLE_PATH,
      sourcePath: SOURCE_PATH,
    });
  });

  test("stamp missing (ENOENT) → treats as stale → triggers rebuild", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null, // throws ENOENT
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 0 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(true);
  });

  test("after successful rebuild, stamp is updated to current HEAD", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 0 });
    const stderr = makeStderrDeps();

    computeBundleDecision(PACKAGE_ROOT, BUNDLE_PATH, STAMP_PATH, SOURCE_PATH, fs, exec, stderr);

    expect(fs.writtenFiles[STAMP_PATH]).toBe(CURRENT_HEAD);
  });
});

// ─── Build failure handling ───────────────────────────────────────────────────

describe("computeBundleDecision / build failure", () => {
  test("build failure → rebuildSucceeded=false, logs error to stderr", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 1 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(true);
    expect(result.rebuildSucceeded).toBe(false);
    expect(stderr.messages.some((m) => m.includes("bundle build failed"))).toBe(true);
  });

  test("build failure → stamp is NOT updated", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 1 });
    const stderr = makeStderrDeps();

    computeBundleDecision(PACKAGE_ROOT, BUNDLE_PATH, STAMP_PATH, SOURCE_PATH, fs, exec, stderr);

    expect(fs.writtenFiles[STAMP_PATH]).toBeUndefined();
  });

  test("build failure with existing bundle → bundlePresent stays true (uses old bundle)", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: true, // old bundle present
      stampContent: OLD_HEAD, // stale → triggers rebuild
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 1 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    // Old bundle still present even though rebuild failed
    expect(result.bundlePresent).toBe(true);
  });
});

// ─── Bundle-missing fallback ─────────────────────────────────────────────────

describe("computeBundleDecision / bundle missing fallback", () => {
  test("no bundle and build failure → bundlePresent=false (caller should fall back to source)", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 1 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.bundlePresent).toBe(false);
  });

  test("R1 fix: stamp matches HEAD but bundle is missing → treat as stale, trigger rebuild", () => {
    // The bug this guards against: dist/.build-stamp could match HEAD but
    // dist/minsky.js itself could have been deleted (dist/ cleaned, or stamp
    // resurrected from elsewhere). Without this guard, the bin entry would
    // silently fall back to source forever until HEAD next advances.
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: CURRENT_HEAD, // matches HEAD → would NOT trigger rebuild on stamp alone
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 0 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(true);
    expect(result.rebuildSucceeded).toBe(true);
  });

  test("source install with no src present (hypothetical) → no rebuild attempted", () => {
    // This tests the published-install path: no src, only bundle present
    const fs = makeFsDeps({
      sourceExists: false,
      bundleExists: true,
      stampContent: null,
    });
    const exec = makeExecDeps({});
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(false);
    expect(result.bundlePresent).toBe(true);
  });
});

// ─── Git unavailable edge case ────────────────────────────────────────────────

describe("computeBundleDecision / git unavailable", () => {
  test("empty git HEAD → treats as stale → triggers rebuild", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: CURRENT_HEAD, // has a stamp, but git returns empty
    });
    const exec = makeExecDeps({ gitHead: "" }); // git not available
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    // When head is empty, stale defaults to true → rebuild attempted
    expect(result.rebuildAttempted).toBe(true);
  });

  test("empty git HEAD and successful build → stamp NOT written (no head to write)", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null,
    });
    const exec = makeExecDeps({ gitHead: "", bunBuildExitCode: 0 });
    const stderr = makeStderrDeps();

    computeBundleDecision(PACKAGE_ROOT, BUNDLE_PATH, STAMP_PATH, SOURCE_PATH, fs, exec, stderr);

    // No stamp written when HEAD is empty (nothing to stamp with)
    expect(fs.writtenFiles[STAMP_PATH]).toBeUndefined();
  });
});

// ─── Stamp write failure edge case ───────────────────────────────────────────

describe("computeBundleDecision / stamp write failure", () => {
  test("stamp write fails → logs warning, but still marks rebuild as succeeded", () => {
    const fs = makeFsDeps({
      sourceExists: true,
      bundleExists: false,
      stampContent: null,
      writeFileThrows: true,
    });
    const exec = makeExecDeps({ gitHead: CURRENT_HEAD, bunBuildExitCode: 0 });
    const stderr = makeStderrDeps();

    const result = computeBundleDecision(
      PACKAGE_ROOT,
      BUNDLE_PATH,
      STAMP_PATH,
      SOURCE_PATH,
      fs,
      exec,
      stderr
    );

    expect(result.rebuildAttempted).toBe(true);
    // Stamp write failed but the build itself succeeded
    expect(result.rebuildSucceeded).toBe(true);
    expect(stderr.messages.some((m) => m.includes("could not write build stamp"))).toBe(true);
  });
});

// ─── Canonical bun-build invocation (mt#3091) ────────────────────────────────

describe("bunBuildArgs / bunBuildCommand (mt#3091)", () => {
  test("default args match the three build sites' canonical invocation", () => {
    expect(bunBuildArgs()).toEqual([
      "build",
      "--target=bun",
      "--outdir=dist",
      "--entry-naming",
      "minsky.js",
      "--sourcemap=external",
      "--minify",
      "--external",
      "tiktoken",
      "--external",
      "@pnpm/tabtab",
      "--external",
      "typescript",
      "--external",
      "vite",
      "src/cli.ts",
    ]);
  });

  test("bunBuildCommand() renders the default args as a shell-ready string", () => {
    expect(bunBuildCommand()).toBe(
      "bun build --target=bun --outdir=dist --entry-naming minsky.js --sourcemap=external --minify --external tiktoken --external @pnpm/tabtab --external typescript --external vite src/cli.ts"
    );
  });

  test("accepts overrides for outDir/entryName/sourceEntry (used by the self-rebuild path)", () => {
    expect(
      bunBuildArgs({ outDir: "/tmp/out", entryName: "custom.js", sourceEntry: "/tmp/src/cli.ts" })
    ).toEqual([
      "build",
      "--target=bun",
      "--outdir=/tmp/out",
      "--entry-naming",
      "custom.js",
      "--sourcemap=external",
      "--minify",
      "--external",
      "tiktoken",
      "--external",
      "@pnpm/tabtab",
      "--external",
      "typescript",
      "--external",
      "vite",
      "/tmp/src/cli.ts",
    ]);
  });

  test("uses --outdir + --entry-naming, never --outfile (mt#3023: bun rejects an external source map through --outfile)", () => {
    const args = bunBuildArgs();
    expect(args).toContain("--outdir=dist");
    expect(args.some((a) => a.startsWith("--outfile"))).toBe(false);
  });
});

describe("reflect-metadata polyfill ordering (mt#3735, reshaped mt#3812 R1)", () => {
  /**
   * Reads the file's SOURCE rather than importing it, because the thing under
   * test is import ORDER within this module — and by the time the test module
   * has imported `cli-entry`, whatever order it used has already happened and
   * left no observable trace. Importing it also cannot reproduce the failure:
   * `bun:test` has its own preload chain, and the bundle the ordering protects
   * is never loaded here (the entry point is guarded by `import.meta.main`).
   *
   * So this is a presence check, and it is honest about being one: it pins the
   * INTENT (the polyfill is imported, AWAITED ahead of the dynamic bundle
   * import) and will catch a refactor that drops the line or reorders it.
   * It cannot catch a runtime regression where the import is present and no
   * longer sufficient. The behavioral gate for that is the
   * `bundle-boot-smoke (installed-CLI shim)` step in
   * `.github/workflows/bundle-boot-smoke.yml`, which actually runs the shim
   * against a freshly built bundle.
   *
   * mt#3812 R1: the polyfill import moved from a STATIC top-level import to a
   * dynamic, AWAITED import scoped inside the non-shim (`else`) branch — a
   * static top-level import ran unconditionally even for `mcp shim`, which
   * never touches tsyringe/DI and whose entire resource case rests on
   * staying off every import the normal CLI path needs. `await` on the
   * dynamic import preserves the same "fully evaluated before the dynamic
   * bundle import runs" guarantee the static form gave, since a dynamic
   * import's promise does not resolve until the target module has finished
   * evaluating.
   */
  // `.toString()` on the Buffer rather than the "utf8" encoding argument: Bun's
  // overloads for the latter resolve to `string & Buffer` here, which makes
  // `indexOf` unusable (its parameter narrows to `never`).
  // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import above: the committed source IS the subject under test here
  const source = readFileSync(join(import.meta.dir, "../../scripts/cli-entry.ts")).toString();

  test("awaits a dynamic reflect-metadata import (not a static top-level import)", () => {
    expect(source).toMatch(/^\s*await import\("reflect-metadata"\);$/m);
    expect(source).not.toMatch(/^import "reflect-metadata";$/m);
  });

  test("the polyfill import precedes the dynamic bundle import, and is scoped inside the non-shim branch", () => {
    // All three patterns are anchored to the start of a line so they match
    // the CODE and not the docblocks, which discuss these statements in
    // prose well ahead of where they actually appear.
    const shimBranchAt = source.search(/^\s*if \(isShimInvocation\) \{$/m);
    const polyfillAt = source.search(/^\s*await import\("reflect-metadata"\);$/m);
    const dynamicImportAt = source.search(/^\s*await import\(bundlePath\);$/m);
    expect(shimBranchAt).toBeGreaterThanOrEqual(0);
    expect(polyfillAt).toBeGreaterThanOrEqual(0);
    expect(dynamicImportAt).toBeGreaterThanOrEqual(0);
    // The polyfill import must come AFTER the shim branch is decided (so the
    // shim path never reaches it) and BEFORE the bundle import it protects.
    expect(polyfillAt).toBeGreaterThan(shimBranchAt);
    expect(polyfillAt).toBeLessThan(dynamicImportAt);
  });
});

describe("buildAside (mt#5975)", () => {
  /* eslint-disable custom/no-real-fs-in-tests -- other processes load the bundle from the real folder */
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "minsky-build-aside-"));
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/minsky.js"), "old");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const bundle = () => String(readFileSync(join(root, "dist/minsky.js"), "utf8"));

  test.each([
    ["the new bundle appears only when it is complete", 0, "new"],
    ["the old bundle stays when the build fails", 1, "old"],
  ])("%s", (_, exitCode, expected) => {
    const result = buildAside(join(root, "dist/minsky.js"), (outDir, entryName) => {
      writeFileSync(join(outDir, entryName), "new");
      expect(bundle()).toBe("old");
      return exitCode;
    });
    expect(result).toBe(exitCode);
    expect(bundle()).toBe(expected);
    expect(readdirSync(root)).toEqual(["dist"]);
  });
  /* eslint-enable custom/no-real-fs-in-tests */
});

describe("source-linked and standalone launcher boundaries", () => {
  /* eslint-disable custom/no-real-fs-in-tests -- exercise execve, checkout provenance and the package layout across process boundaries */
  let home: string;
  let root: string;
  let caller: string;
  let cli: string;
  let env: Record<string, string>;
  const inFixture = (cwd: string, command: string[]) => {
    const result = Bun.spawnSync(command, { cwd, env, timeout: 5000 });
    if (!result.success) throw new Error(`Cannot prepare launcher fixture: ${result.stderr}`);
    return result.stdout.toString().trim();
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-install", cli, ...args], {
      cwd: caller,
      env,
      input: "read me",
      encoding: "utf8",
      timeout: 5000,
    });
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "minsky-launcher-")));
    root = join(home, "linked checkout");
    caller = join(home, "caller");
    cli = join(home, "minsky");
    env = minskyEnvironment(
      home,
      {},
      {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        GIT_CONFIG_NOSYSTEM: "1",
        PROBE_VALUE: "from caller",
      }
    );
    mkdirSync(caller);
    for (const folder of ["src", "scripts/lib", "dist", "node_modules/reflect-metadata"]) {
      mkdirSync(join(root, folder), { recursive: true });
    }
    for (const path of [
      "scripts/cli-entry.ts",
      "scripts/lib/cli-aot.ts",
      "scripts/lib/cli-aot-cache.ts",
    ]) {
      copyFileSync(join(import.meta.dir, "../..", path), join(root, path));
    }
    symlinkSync(join(root, "scripts/cli-entry.ts"), cli);
    writeFileSync(join(root, ".gitignore"), "dist-native/\ndist/\nnode_modules/\n");
    writeFileSync(join(root, "src/cli.ts"), 'console.log("source");');
    writeFileSync(join(root, "dist/minsky.js"), 'console.log("bundle");');
    writeFileSync(join(root, "dist/mcp-shim.js"), 'console.log("shim");');
    writeFileSync(join(root, "node_modules/reflect-metadata/index.js"), "export {};");
    // These repositories contain only the fixture. Nothing uses the developer's Git config.
    for (const cwd of [caller, root]) inFixture(cwd, ["git", "init", "--quiet"]);
    inFixture(root, ["git", "add", "."]);
    inFixture(root, [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ]);
    const head = inFixture(root, ["git", "rev-parse", "HEAD"]);
    writeFileSync(join(root, "dist/.build-stamp"), head);
    const dir = cacheDirectory(root, true);
    if (!dir) throw new Error("Missing fixture cache");
    const name = `minsky-${crypto.randomUUID()}`;
    const file = join(dir, name);
    writeFileSync(
      file,
      [
        "#!/usr/bin/env bun",
        "console.log(JSON.stringify([process.argv.slice(2),process.cwd(),process.env.PROBE_VALUE,await Bun.stdin.text()]));",
        'console.error("native stderr");',
        'if(process.argv.includes("--all")) process.kill(process.pid,"SIGTERM");',
        "process.exit(27);",
      ].join("\n"),
      { mode: 0o700 }
    );
    writeFileSync(
      join(dir, ACTIVE),
      JSON.stringify({ key: buildId(head), name, stamp: executableStamp(file) })
    );
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("the real link executes once, preserving streams, failure and caller state", () => {
    const args = ["rules", "list", "--tag", "two words"];
    const child = run(...args);
    expect(child.status).toBe(27);
    expect(child.stderr.toString().trim()).toBe("native stderr");
    expect(JSON.parse(child.stdout.toString())).toEqual([args, caller, "from caller", "read me"]);
    expect(run("tasks", "list", "--all").signal).toBe("SIGTERM");
  });

  test("only eligible reads can reach a current executable", () => {
    expect(run("--version").status).toBe(27);
    for (const args of [
      ["tasks", "edit"],
      ["mcp", "start"],
      ["rules", "compile"],
      ["tasks", "list", "--unknown"],
    ]) {
      expect(
        run(...args)
          .stdout.toString()
          .trim()
      ).toBe("bundle");
    }
    writeFileSync(join(root, "dist-native/disable-cli-aot"), "");
    expect(run("--version").stdout.toString().trim()).toBe("bundle");
    rmSync(join(root, "dist-native/disable-cli-aot"));
    writeFileSync(join(root, "src/cli.ts"), "// changed");
    expect(run("--version").stdout.toString().trim()).toBe("bundle");
    inFixture(root, ["git", "add", "src/cli.ts"]);
    expect(run("--version").stdout.toString().trim()).toBe("bundle");
  });

  test("shim and package need neither checkout helpers nor the native cache", () => {
    writeFileSync(join(root, "scripts/lib/cli-aot-cache.ts"), 'throw Error("unexpected import");');
    expect(run("mcp", "shim").stdout.toString().trim()).toBe("shim");
    rmSync(join(root, "src/cli.ts"));
    rmSync(join(root, "scripts/lib"), { recursive: true });
    expect(run("--version").stdout.toString().trim()).toBe("bundle");
  });
  /* eslint-enable custom/no-real-fs-in-tests */
});
