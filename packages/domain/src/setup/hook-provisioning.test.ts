/**
 * Tests for observability-hook provisioning (mt#3499).
 *
 * Covers the spec's acceptance tests that do not require a live cockpit
 * daemon: merge-not-overwrite, idempotency, registration shape, and the
 * fail-loud source resolution. The end-to-end "a conversation in a scratch
 * project produces a run-state row" test is the live exercise, run separately
 * and recorded in the PR body.
 */

import { describe, test, expect } from "bun:test";
import * as path from "path";
import { pathToFileURL } from "url";
import { MANUAL_COMPILE_COMMAND, type CompileResult } from "../compile/run-checkout-compile";
import { buildHookContent } from "../compile/targets/hook-copy-target";
import type { FsLike } from "../interfaces/fs-like";
import {
  type SourceCheckoutDeps,
  ensureHookSourceDir,
  BASELINE_INSTALL_FILES,
  BASELINE_HOOK_TIMEOUT_SECONDS,
  OBSERVABILITY_BASELINE_HOOKS,
  PROJECT_LOCAL_SETTINGS_FILENAME,
  buildBaselineRegistration,
  findMissingBaselineRegistration,
  mergeHookRegistration,
  provisionObservabilityHooks,
  resolveHookInstallDir,
  resolveHookSourceDir,
} from "./hook-provisioning";
import { OBSERVED_HOOK_EVENTS } from "../conversation-run-state/event-mapping";

const SOURCE_DIR = "/fake/minsky/.claude/hooks";
const INSTALL_DIR = "/fake/state/minsky/hooks";
const REPO = "/fake/project";
const SETTINGS = path.join(REPO, ".claude", PROJECT_LOCAL_SETTINGS_FILENAME);

/** In-memory FsLike seeded with the baseline sources. Deliberately omits
 *  `chmod` — provisioning must tolerate a double that does not implement it. */
function makeFs(seed: Record<string, string> = {}): FsLike & { files: Map<string, string> } {
  const files = new Map<string, string>(Object.entries(seed));
  for (const name of BASELINE_INSTALL_FILES) {
    files.set(path.join(SOURCE_DIR, name), `// contents of ${name}\n`);
  }
  return {
    files,
    readFile: async (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT: ${p}`);
      return v;
    },
    writeFile: async (p, data) => {
      files.set(p, typeof data === "string" ? data : data.toString());
    },
    mkdir: async () => undefined,
    readdir: async () => [],
    stat: async () => ({ isFile: () => true, isDirectory: () => false }),
    access: async () => undefined,
    unlink: async () => undefined,
    copyFile: async () => undefined,
    exists: async (p) => files.has(p),
    rm: async () => undefined,
  };
}

async function provision(fs: FsLike) {
  return provisionObservabilityHooks(
    { repoPath: REPO, sourceDir: SOURCE_DIR, installDir: INSTALL_DIR },
    fs
  );
}

function readSettings(fs: { files: Map<string, string> }): Record<string, unknown> {
  const raw = fs.files.get(SETTINGS);
  if (raw === undefined) throw new Error("settings file was not written");
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("baseline registration", () => {
  test("registers run-state on every OBSERVED_HOOK_EVENTS event", () => {
    const reg = buildBaselineRegistration(INSTALL_DIR);
    for (const event of OBSERVED_HOOK_EVENTS) {
      const groups = reg[event];
      expect(groups).toBeDefined();
      const commands = (groups ?? []).flatMap((g) => g.hooks.map((h) => h.command));
      expect(commands).toContain(path.join(INSTALL_DIR, "record-conversation-run-state.ts"));
    }
  });

  test("tool-scoped events carry a matcher; lifecycle events do not", () => {
    const reg = buildBaselineRegistration(INSTALL_DIR);
    // PreToolUse fires per tool call and needs a tool-name matcher.
    expect(reg["PreToolUse"]?.[0]?.matcher).toBe("*");
    // Stop is a lifecycle event — a matcher there would be meaningless.
    expect(reg["Stop"]?.[0]?.matcher).toBeUndefined();
  });

  test("SessionEnd carries BOTH run-state and transcript ingest", () => {
    const commands = (buildBaselineRegistration(INSTALL_DIR)["SessionEnd"] ?? []).flatMap((g) =>
      g.hooks.map((h) => h.command)
    );
    expect(commands).toContain(path.join(INSTALL_DIR, "record-conversation-run-state.ts"));
    expect(commands).toContain(path.join(INSTALL_DIR, "transcript-ingest-on-session-end.ts"));
  });

  test("every command carries the harness timeout budget", () => {
    const reg = buildBaselineRegistration(INSTALL_DIR);
    const timeouts = Object.values(reg).flatMap((groups) =>
      groups.flatMap((g) => g.hooks.map((h) => h.timeout))
    );
    expect(timeouts.length).toBeGreaterThan(0);
    expect(new Set(timeouts)).toEqual(new Set([BASELINE_HOOK_TIMEOUT_SECONDS]));
  });
});

describe("findMissingBaselineRegistration (mt#5154)", () => {
  const INGEST_HOOK = "transcript-ingest-on-session-end.ts";

  test("a freshly merged settings file is missing nothing", () => {
    const registration = buildBaselineRegistration(INSTALL_DIR);
    const merged = mergeHookRegistration({}, registration, INSTALL_DIR);
    expect(findMissingBaselineRegistration(merged["hooks"], registration)).toEqual([]);
  });

  test("an empty or absent hooks value is missing every baseline command", () => {
    const registration = buildBaselineRegistration(INSTALL_DIR);
    const expectedCount = Object.values(registration).reduce(
      (n, groups) => n + groups.reduce((m, g) => m + g.hooks.length, 0),
      0
    );
    expect(findMissingBaselineRegistration(undefined, registration)).toHaveLength(expectedCount);
    expect(findMissingBaselineRegistration({}, registration)).toHaveLength(expectedCount);
  });

  test("names the event and command of each gap, and ignores matcher differences", () => {
    const registration = buildBaselineRegistration(INSTALL_DIR);
    const merged = mergeHookRegistration({}, registration, INSTALL_DIR);
    const hooks = merged["hooks"] as Record<string, Array<{ matcher?: string; hooks: unknown[] }>>;
    // Drop the ingest hook from SessionEnd; narrow PreToolUse's matcher.
    hooks["SessionEnd"] = (hooks["SessionEnd"] ?? []).filter(
      (g) => !JSON.stringify(g).includes(INGEST_HOOK)
    );
    hooks["PreToolUse"] = (hooks["PreToolUse"] ?? []).map((g) => ({ ...g, matcher: "Edit" }));
    expect(findMissingBaselineRegistration(hooks, registration)).toEqual([
      {
        event: "SessionEnd",
        command: path.join(INSTALL_DIR, INGEST_HOOK),
      },
    ]);
  });
});

describe("merge semantics", () => {
  test("preserves unrelated top-level keys and unrelated hook groups", () => {
    const foreignGroup = {
      matcher: "Edit",
      hooks: [{ type: "command", command: "/somewhere/else/user-hook.sh", timeout: 3 }],
    };
    const merged = mergeHookRegistration(
      { model: "opus", hooks: { PreToolUse: [foreignGroup], Custom: [foreignGroup] } },
      buildBaselineRegistration(INSTALL_DIR),
      INSTALL_DIR
    );

    expect(merged["model"]).toBe("opus");
    const hooks = merged["hooks"] as Record<string, unknown[]>;
    // The user's own PreToolUse hook survives alongside ours.
    expect(hooks["PreToolUse"]).toContainEqual(foreignGroup);
    // An event we never touch is untouched.
    expect(hooks["Custom"]).toEqual([foreignGroup]);
  });

  test("is idempotent — a second merge does not duplicate our groups", () => {
    const reg = buildBaselineRegistration(INSTALL_DIR);
    const once = mergeHookRegistration({}, reg, INSTALL_DIR);
    const twice = mergeHookRegistration(once, reg, INSTALL_DIR);
    expect(twice).toEqual(once);
  });
});

describe("provisionObservabilityHooks", () => {
  test("installs every baseline file and writes the LOCAL settings file", async () => {
    const fs = makeFs();
    const result = await provision(fs);

    for (const name of BASELINE_INSTALL_FILES) {
      expect(fs.files.has(path.join(INSTALL_DIR, name))).toBe(true);
    }
    expect(result.settingsPath).toBe(SETTINGS);
    // The committed team-shared file must NOT be touched (Claude Code settings
    // docs: settings.json is checked in and shared; local is personal).
    expect(fs.files.has(path.join(REPO, ".claude", "settings.json"))).toBe(false);
    // Nothing is written into the target repo except that one settings file.
    const inRepo = [...fs.files.keys()].filter((p) => p.startsWith(REPO));
    expect(inRepo).toEqual([SETTINGS]);
  });

  test("a pre-existing unrelated hook in settings.local.json survives", async () => {
    const userHook = {
      matcher: "Bash",
      hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh", timeout: 10 }],
    };
    const fs = makeFs({
      [SETTINGS]: JSON.stringify({ statusLine: "custom", hooks: { PreToolUse: [userHook] } }),
    });

    await provision(fs);
    const settings = readSettings(fs);

    expect(settings["statusLine"]).toBe("custom");
    const preToolUse = (settings["hooks"] as Record<string, unknown[]>)["PreToolUse"] ?? [];
    expect(preToolUse).toContainEqual(userHook);
    // Exactly two: the user's own hook, plus ours — not a duplicate of either.
    expect(preToolUse.length).toBe(2);
  });

  test("running twice adds no duplicate registrations", async () => {
    const fs = makeFs();
    await provision(fs);
    const after1 = readSettings(fs);
    await provision(fs);
    const after2 = readSettings(fs);
    expect(after2).toEqual(after1);
  });

  // `init` reports the refusal as a warning and goes on (mt#3499).
  for (const [name, content] of [
    ["cannot be parsed", '{ "permissions": { "deny": ["Read"] },, }'],
    ["holds no object", '["permissions"]'],
  ] as const) {
    test(`leaves a settings file that ${name} as it is, and names it`, async () => {
      const fs = makeFs({ [SETTINGS]: content });

      const refusal = await provision(fs).then(
        () => "",
        (error: unknown) => String(error)
      );

      expect(fs.files.get(SETTINGS)).toBe(content);
      expect(refusal).toContain(SETTINGS);
      expect(refusal).toContain("was not changed");
    });
  }

  test("registered commands point at the install dir, not the project", async () => {
    const fs = makeFs();
    await provision(fs);
    const settings = readSettings(fs);
    const commands = Object.values(
      settings["hooks"] as Record<string, { hooks: { command: string }[] }[]>
    )
      .flat()
      .flatMap((g) => g.hooks.map((h) => h.command));

    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(command.startsWith(INSTALL_DIR)).toBe(true);
    }
  });
});

describe("path resolution", () => {
  test("install dir honors MINSKY_STATE_DIR", () => {
    expect(resolveHookInstallDir({ MINSKY_STATE_DIR: "/tmp/st" } as NodeJS.ProcessEnv)).toBe(
      path.join("/tmp/st", "hooks")
    );
  });

  test("source resolution fails LOUD on a bad override, naming the path", () => {
    expect(() =>
      resolveHookSourceDir({ MINSKY_HOOK_SOURCE_DIR: "/nope/does/not/exist" } as NodeJS.ProcessEnv)
    ).toThrow(/\/nope\/does\/not\/exist/);
  });

  test("resolves the real hook sources from this installation", () => {
    // Guards the production default: whichever tree this runs from, the
    // resolver must find the actual baseline files. A silent miss here is how
    // provisioning would install nothing.
    const dir = resolveHookSourceDir({} as NodeJS.ProcessEnv);
    expect(dir.length).toBeGreaterThan(0);
    expect(OBSERVABILITY_BASELINE_HOOKS.length).toBe(2);
  });

  test("installs grok-conversation-identity with the run-state hook", () => {
    // CI cold-start-hooks: installed record-conversation-run-state.ts exited 1
    // with Cannot find module './grok-conversation-identity' because init copies
    // BASELINE_INSTALL_FILES only. The support module must ship with the hook.
    expect(BASELINE_INSTALL_FILES).toContain("grok-conversation-identity.ts");
  });
});

// ---------------------------------------------------------------------------
// Where the hook sources come from, per layout
// ---------------------------------------------------------------------------

const NO_ENV = {} as NodeJS.ProcessEnv;
const CHECKOUT = "/fake/checkout";
const MODULE_IN_CHECKOUT = "packages/domain/src/setup/hook-provisioning.ts";
const CHECKOUT_MODULE_URL = pathToFileURL(path.join(CHECKOUT, MODULE_IN_CHECKOUT)).href;
const AUTHORED_DIR = path.join(CHECKOUT, ".minsky/hooks");
const GENERATED_DIR = path.join(CHECKOUT, ".claude/hooks");
const BUNDLE_DIR = path.join(CHECKOUT, "dist");
const PACKAGE_DIR = "/fake/project/node_modules/@edobry/minsky/dist";
const BUNDLE_FILE = "minsky.js";

/** A made-up hook source, with the first line the real ones have. */
function authoredText(name: string): string {
  return `#!/usr/bin/env bun\n// a made-up hook: ${name}\nexport const made = "${name}";\n`;
}

function filesIn(dir: string, textOf: (name: string) => string): Record<string, string> {
  return Object.fromEntries(
    BASELINE_INSTALL_FILES.map((name) => [path.join(dir, name), textOf(name)])
  );
}

/** What the compile writes for a hook: the compile target's own builder, over the source. */
function generatedText(name: string): string {
  return buildHookContent(authoredText(name), name);
}

type SeededFs = ReturnType<typeof makeFs>;

/** A lookup over the in-memory files that fails the test when it compiles. */
function depsOver(fs: SeededFs, moduleUrl: string, more: SourceCheckoutDeps = {}) {
  const deps: SourceCheckoutDeps = {
    moduleUrl,
    exists: (p) => fs.files.has(p),
    nativeAssetDir: () => undefined,
    isSourceCheckout: (root) => path.resolve(root) === CHECKOUT,
    compile: async () => {
      throw new Error("the compile must not run for this layout");
    },
    ...more,
  };
  return deps;
}

/** A compile that writes the given files, and records the folder it ran in. */
function compileWriting(fs: SeededFs, written: Record<string, string>, ranIn: string[] = []) {
  return async (root: string): Promise<CompileResult> => {
    ranIn.push(path.resolve(root));
    for (const [file, text] of Object.entries(written)) fs.files.set(file, text);
    return { ok: true, detail: "" };
  };
}

function installed(fs: SeededFs): Record<string, string | undefined> {
  return Object.fromEntries(
    BASELINE_INSTALL_FILES.map((name) => [name, fs.files.get(path.join(INSTALL_DIR, name))])
  );
}

async function provisionFrom(fs: SeededFs, sourceDeps: SourceCheckoutDeps) {
  return provisionObservabilityHooks(
    { repoPath: REPO, installDir: INSTALL_DIR, env: NO_ENV, sourceDeps },
    fs
  );
}

describe("hook sources of a source checkout without the generated folder", () => {
  test("are generated first, and install the bytes a checkout with the folder installs", async () => {
    const withFolder = makeFs({
      ...filesIn(AUTHORED_DIR, authoredText),
      ...filesIn(GENERATED_DIR, generatedText),
    });
    await provisionFrom(withFolder, depsOver(withFolder, CHECKOUT_MODULE_URL));

    const withoutFolder = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const ranIn: string[] = [];
    const compile = compileWriting(withoutFolder, filesIn(GENERATED_DIR, generatedText), ranIn);
    await provisionFrom(withoutFolder, depsOver(withoutFolder, CHECKOUT_MODULE_URL, { compile }));

    expect(ranIn).toEqual([CHECKOUT]);
    expect(installed(withoutFolder)).toEqual(installed(withFolder));
    for (const name of BASELINE_INSTALL_FILES) {
      expect(installed(withoutFolder)[name]).toBe(generatedText(name));
      // The source is not what is installed: reading it in place of a compile would differ.
      expect(installed(withoutFolder)[name]).not.toBe(authoredText(name));
    }
  });

  test("the lookup alone generates nothing and names the command", () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const lookup = () => resolveHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL));
    expect(lookup).toThrow(/\.claude\/hooks \(not there\).*generate \.claude\/hooks there with/);
    expect(lookup).toThrow(MANUAL_COMPILE_COMMAND);
  });

  test("a compile that fails is an error with its output and the command", async () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const compile = async () => ({ ok: false, detail: "exit code 1\nmade-up failure" });
    const attempt = ensureHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL, { compile }));
    await expect(attempt).rejects.toThrow(/failed: exit code 1\nmade-up failure/);
    await expect(attempt).rejects.toThrow(MANUAL_COMPILE_COMMAND);
  });

  test("a baseline hook the compile left out is an error that names it", async () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const compile = async (): Promise<CompileResult> => ({
      ok: true,
      detail: "",
      skipped: [{ kind: "hook", name: "types.ts", reason: "made-up reason" }],
    });
    await expect(
      ensureHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL, { compile }))
    ).rejects.toThrow(/left out 1 source\(s\).*hook types\.ts: made-up reason/);
  });

  test("a source left out that the baseline does not need stops nothing", async () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const write = compileWriting(fs, filesIn(GENERATED_DIR, generatedText));
    const compile = async (root: string): Promise<CompileResult> => ({
      ...(await write(root)),
      skipped: [
        { kind: "hook", name: "another-hook.ts", reason: "made-up reason" },
        { kind: "skill", name: "types.ts", reason: "made-up reason" },
      ],
    });
    const dir = await ensureHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL, { compile }));
    expect(dir).toBe(GENERATED_DIR);
  });

  test("a baseline file the compile did not write is an error that names it", async () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const all = filesIn(GENERATED_DIR, generatedText);
    const missing = BASELINE_INSTALL_FILES[BASELINE_INSTALL_FILES.length - 1] ?? "";
    delete all[path.join(GENERATED_DIR, missing)];
    const compile = compileWriting(fs, all);
    await expect(
      ensureHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL, { compile }))
    ).rejects.toThrow(new RegExp(`still lacks ${missing.replace(".", "\\.")}`));
  });
});

describe("hook sources in a folder that lacks a baseline file", () => {
  const LACKING = "types.ts";

  /** The generated folder without one baseline file, as a compile stopped half way leaves it. */
  function partialFolder(): Record<string, string> {
    const files = filesIn(GENERATED_DIR, generatedText);
    delete files[path.join(GENERATED_DIR, LACKING)];
    return files;
  }

  test("the folder is generated again, and every baseline file is installed", async () => {
    const fs = makeFs({ ...filesIn(AUTHORED_DIR, authoredText), ...partialFolder() });
    const ranIn: string[] = [];
    const compile = compileWriting(fs, filesIn(GENERATED_DIR, generatedText), ranIn);
    await provisionFrom(fs, depsOver(fs, CHECKOUT_MODULE_URL, { compile }));

    expect(ranIn).toEqual([CHECKOUT]);
    for (const name of BASELINE_INSTALL_FILES) {
      expect(installed(fs)[name]).toBe(generatedText(name));
    }
  });

  test("the run after a compile that left a hook out compiles again", async () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const writePartial = compileWriting(fs, partialFolder());
    const leavingOut = async (root: string): Promise<CompileResult> => ({
      ...(await writePartial(root)),
      skipped: [{ kind: "hook", name: LACKING, reason: "made-up reason" }],
    });
    await expect(
      provisionFrom(fs, depsOver(fs, CHECKOUT_MODULE_URL, { compile: leavingOut }))
    ).rejects.toThrow(/left out 1 source\(s\)/);

    // The second run, with the source still broken: the same clear error, and no hook is
    // installed without the module it imports.
    await expect(
      provisionFrom(fs, depsOver(fs, CHECKOUT_MODULE_URL, { compile: leavingOut }))
    ).rejects.toThrow(/left out 1 source\(s\).*hook types\.ts/);
    expect(Object.values(installed(fs)).filter((text) => text !== undefined)).toEqual([]);

    // The second run after the source was repaired.
    const ranIn: string[] = [];
    const repaired = compileWriting(fs, filesIn(GENERATED_DIR, generatedText), ranIn);
    await provisionFrom(fs, depsOver(fs, CHECKOUT_MODULE_URL, { compile: repaired }));
    expect(ranIn).toEqual([CHECKOUT]);
    expect(installed(fs)[LACKING]).toBe(generatedText(LACKING));
  });

  test("the lookup alone names the file the folder lacks, and the command", () => {
    const fs = makeFs({ ...filesIn(AUTHORED_DIR, authoredText), ...partialFolder() });
    const lookup = () => resolveHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL));
    expect(lookup).toThrow(/\.claude\/hooks \(lacks types\.ts\)/);
    expect(lookup).toThrow(MANUAL_COMPILE_COMMAND);
  });

  test("a build whose hooks/ lacks a file is an error that names it", async () => {
    const beside = path.join(PACKAGE_DIR, "hooks");
    const files = filesIn(beside, generatedText);
    delete files[path.join(beside, LACKING)];
    const fs = makeFs(files);
    const deps = depsOver(fs, pathToFileURL(path.join(PACKAGE_DIR, BUNDLE_FILE)).href);
    await expect(provisionFrom(fs, deps)).rejects.toThrow(/hooks \(lacks types\.ts\)/);
    expect(Object.values(installed(fs)).filter((text) => text !== undefined)).toEqual([]);
  });
});

describe("hook sources that cannot be generated", () => {
  test("sources in a folder that is no Minsky source checkout: the error says so", async () => {
    const fs = makeFs(filesIn(AUTHORED_DIR, authoredText));
    const deps = depsOver(fs, CHECKOUT_MODULE_URL, { isSourceCheckout: () => false });
    const attempt = ensureHookSourceDir(NO_ENV, deps);
    await expect(attempt).rejects.toThrow(/is not a Minsky source checkout/);
    await expect(attempt).rejects.toThrow(/record-conversation-run-state\.ts is there/);
    await expect(attempt).rejects.not.toThrow(/record-conversation-run-state\.ts is not there/);
  });
});

describe("hook sources of a build", () => {
  const bundleUrl = (dir: string) => pathToFileURL(path.join(dir, BUNDLE_FILE)).href;

  for (const [layout, dir] of [
    ["a bundle in the checkout", BUNDLE_DIR],
    ["an installed package", PACKAGE_DIR],
  ] as const) {
    test(`${layout} reads hooks/ beside the bundle and compiles nothing`, async () => {
      const beside = path.join(dir, "hooks");
      const fs = makeFs(filesIn(beside, generatedText));
      const deps = depsOver(fs, bundleUrl(dir), {
        isSourceCheckout: () => {
          throw new Error("a build that has its hooks must not ask whether it is a checkout");
        },
      });

      expect(resolveHookSourceDir(NO_ENV, deps)).toBe(beside);
      expect(await ensureHookSourceDir(NO_ENV, deps)).toBe(beside);
      await provisionFrom(fs, deps);
      for (const name of BASELINE_INSTALL_FILES) {
        expect(installed(fs)[name]).toBe(generatedText(name));
      }
    });
  }

  test("the folder beside the module wins over the checkout's generated folder", async () => {
    const beside = path.join(CHECKOUT, path.dirname(MODULE_IN_CHECKOUT), "hooks");
    const fs = makeFs({
      ...filesIn(beside, generatedText),
      ...filesIn(GENERATED_DIR, () => "// an older compile\n"),
    });
    expect(await ensureHookSourceDir(NO_ENV, depsOver(fs, CHECKOUT_MODULE_URL))).toBe(beside);
  });

  test("the native executable's assets are taken, and no folder is looked at", async () => {
    const fs = makeFs();
    const deps = depsOver(fs, bundleUrl(BUNDLE_DIR), {
      nativeAssetDir: (relativePath) => path.join("/fake/native-assets", relativePath),
      exists: () => {
        throw new Error("the native executable must not look for a folder");
      },
    });
    expect(resolveHookSourceDir(NO_ENV, deps)).toBe("/fake/native-assets/hooks");
    expect(await ensureHookSourceDir(NO_ENV, deps)).toBe("/fake/native-assets/hooks");
  });
});

describe("hook sources that are nowhere", () => {
  for (const [layout, moduleUrl] of [
    ["an installed build without hooks/", pathToFileURL(path.join(PACKAGE_DIR, BUNDLE_FILE)).href],
    ["a source checkout without .minsky/hooks", CHECKOUT_MODULE_URL],
  ] as const) {
    test(`${layout}: the error names what is missing and what to run`, async () => {
      const fs = makeFs();
      const deps = depsOver(fs, moduleUrl);
      const attempt = ensureHookSourceDir(NO_ENV, deps);

      await expect(attempt).rejects.toThrow(/Minsky hook sources not found\. Looked in: /);
      // What is missing: the build's copy, the generated folder and its sources.
      await expect(attempt).rejects.toThrow(/hooks \(not there\); .*\.claude\/hooks \(not there\)/);
      await expect(attempt).rejects.toThrow(
        /its sources: \.minsky\/hooks\/record-conversation-run-state\.ts is not there/
      );
      // What to run: the build for an installation, the compile for a checkout.
      await expect(attempt).rejects.toThrow(
        /gets \.\/hooks beside the bundle from `bun run build`/
      );
      await expect(attempt).rejects.toThrow(
        `gets .claude/hooks from \`${MANUAL_COMPILE_COMMAND}\``
      );
      await expect(attempt).rejects.toThrow(/Or set MINSKY_HOOK_SOURCE_DIR/);
      expect(() => resolveHookSourceDir(NO_ENV, deps)).toThrow(/not found/);
    });
  }
});
