/**
 * Saved checker state must never turn a rejected program into a pass (mt#5876).
 *
 * These run the real checker: what is under test is what `tsgo` does with a state file.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real checker process reads and writes on disk; a per-test mkdtemp keeps the rule's fixed-path race from applying */
import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { execAsync } from "@minsky/shared/exec";
import { resolveTsgoBinary } from "../utils/tsgo-binary";
import { runTypecheckTargets, selectTypecheckTargets } from "./pre-commit-typecheck";
import {
  openSavedState,
  TYPECHECK_STATE_DIR,
  typecheckStateKey,
} from "./pre-commit-typecheck-state";

const REPO = join(import.meta.dir, "..", "..");

function checker(): { binaryPath: string; installRoot: string } {
  const resolution = resolveTsgoBinary(REPO);
  if (resolution.kind === "missing") throw new Error(resolution.message);
  return resolution;
}

const BASE: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, moduleDetection: "force", types: [] },
    include: ["src"],
  }),
};

interface Workspace {
  write(path: string, content: string): void;
  /** The error lines of a commit-time check; empty when it passes. */
  check(): Promise<string>;
  saved(): string[];
  root: string;
}

async function inWorkspace(
  files: Record<string, string>,
  run: (workspace: Workspace) => Promise<void>
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "mt5876-state-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const { binaryPath, installRoot } = checker();
  try {
    for (const [path, content] of Object.entries({ ...BASE, ...files })) write(path, content);
    await run({
      root,
      write,
      check: async () => {
        const failures = await runTypecheckTargets(
          [{ label: "root" }],
          binaryPath,
          root,
          execAsync,
          await openSavedState(root, installRoot)
        );
        return failures.map((f) => f.output).join("\n");
      },
      saved: () => readdirSync(join(root, TYPECHECK_STATE_DIR)).sort(),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SOURCE = "src/a.ts";
const GOOD = "export const a: number = 1;";
const BROKEN = 'export const a: number = "x";';
const ONE_GOOD_FILE = { [SOURCE]: GOOD };

/** A consumer of a global, and the global's declaration in each of the two forms. */
const GLOBAL_FORMS = [
  ["a .d.ts script", "src/g.d.ts", (type: string) => `interface G { v: ${type} }`],
  [
    "a declare global block",
    "src/g.ts",
    (type: string) => `export {}; declare global { interface G { v: ${type} } }`,
  ],
] as const;
const CONSUMER = { "src/use.ts": "export const f = (g: G): number => g.v;" };

describe("saved state and the checker (mt#5876)", () => {
  test.each(GLOBAL_FORMS)(
    "reports a type changed in %s, which --incremental alone misses",
    async (_form, path, declaration) => {
      await inWorkspace({ ...CONSUMER, [path]: declaration("number") }, async (ws) => {
        expect(await ws.check()).toBe("");
        ws.write(path, declaration("string"));

        expect(await ws.check()).toContain("TS2322");
      });
    }
  );

  test("reports an error again, and saves nothing from a failed check", async () => {
    await inWorkspace(ONE_GOOD_FILE, async (ws) => {
      expect(await ws.check()).toBe("");
      ws.write(SOURCE, BROKEN);

      expect(await ws.check()).toContain("TS2322");
      expect(ws.saved()).toEqual([]);
      expect(await ws.check()).toContain("TS2322");
    });
  });

  test.each([
    ["half written", '{"version":"7.0.0-dev.20260419.1","fileNames":["lib.es5'],
    ["not JSON", "garbage{{"],
  ])("checks in full when the saved file is %s", async (_case, damage) => {
    await inWorkspace(ONE_GOOD_FILE, async (ws) => {
      expect(await ws.check()).toBe("");
      const [name] = ws.saved();
      ws.write(join(TYPECHECK_STATE_DIR, name as string), damage);
      ws.write(SOURCE, BROKEN);

      expect(await ws.check()).toContain("TS2322");
    });
  });

  test("two checks at once in one workspace leave one whole saved file", async () => {
    await inWorkspace(ONE_GOOD_FILE, async (ws) => {
      expect(await Promise.all([ws.check(), ws.check()])).toEqual(["", ""]);
      expect(ws.saved()).toEqual([expect.stringMatching(/^root--[0-9a-f]{16}\.tsbuildinfo$/)]);

      ws.write(SOURCE, BROKEN);
      expect(await ws.check()).toContain("TS2322");
    });
  });

  test("checks without saved state when it cannot be written", async () => {
    // A file where the directory should be.
    const blocked = { node_modules: "not a directory", [SOURCE]: GOOD };
    await inWorkspace(blocked, async (ws) => {
      expect(await ws.check()).toBe("");
      ws.write(SOURCE, BROKEN);
      expect(await ws.check()).toContain("TS2322");
    });
  });
});

describe("typecheckStateKey", () => {
  test("changes with the checker version, a tsconfig and a global file, not other code", async () => {
    const install = mkdtempSync(join(tmpdir(), "mt5876-install-"));
    const packageJson = join(install, "node_modules", "@typescript", "native-preview");
    const version = (v: string) => writeFileSync(join(packageJson, "package.json"), v);
    mkdirSync(packageJson, { recursive: true });
    version("1");
    try {
      await inWorkspace({ "src/a.ts": "export const a = 1;" }, async (ws) => {
        const key = () => typecheckStateKey(ws.root, install);
        const first = await key();
        ws.write("src/a.ts", "export const a = 2;");
        expect(await key()).toBe(first);

        const seen = new Set([first]);
        version("2");
        seen.add(await key());
        ws.write("tsconfig.json", "{}");
        seen.add(await key());
        ws.write("src/g.d.ts", "interface G {}");
        seen.add(await key());
        ws.write("src/g.ts", "export {}; declare global { interface H {} }");
        seen.add(await key());
        expect(seen.size).toBe(5);
      });
    } finally {
      rmSync(install, { recursive: true, force: true });
    }
  });
});

describe("the projects the hook checks", () => {
  test("all treat every non-declaration file as a module, which the key relies on", async () => {
    for (const { tsconfig = "tsconfig.json" } of await selectTypecheckTargets(REPO, null)) {
      const { stdout } = await execAsync(`${checker().binaryPath} --showConfig -p ${tsconfig}`, {
        cwd: REPO,
      });
      const shown = JSON.parse(String(stdout)) as { compilerOptions: { moduleDetection?: string } };

      expect([tsconfig, shown.compilerOptions.moduleDetection]).toEqual([tsconfig, "force"]);
    }
  });
});
