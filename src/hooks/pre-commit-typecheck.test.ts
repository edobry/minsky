/**
 * Which projects a commit type-checks, and how they run (mt#5876).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the step-level tests need a real git index: `runTypeCheck` reads the staged set with git, which does not go through the injected exec seam. A per-run mkdtemp keeps the rule's fixed-path race from applying. */
import { describe, test, expect } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { PreCommitHook } from "./pre-commit";
import {
  isTypecheckInput,
  OWN_FOLDERS,
  runTypecheckTargets,
  selectTypecheckTargets,
  TYPECHECK_CONCURRENCY,
  type TypecheckTarget,
} from "./pre-commit-typecheck";
import { TYPECHECK_TIMEOUT_MS } from "./pre-commit-subprocess-failure";
import { DEFAULT_COMMIT_PHASE_TIMEOUT_MS } from "@minsky/domain/session/session-commands";

type Exec = NonNullable<ConstructorParameters<typeof PreCommitHook>[1]>;

const WEB = "src/cockpit/web/tsconfig.json";
const SCRIPTS = "tsconfig.scripts.json";
const HOOKS = "tsconfig.hooks.json";
const DOMAIN = "packages/domain/tsconfig.json";
const SHARED = "packages/shared/tsconfig.json";

/** A tree that declares one project of each kind the repo has. */
const TREE: Record<string, string> = {
  "package.json": JSON.stringify({
    workspaces: ["packages/*", "services/*"],
    scripts: {
      "typecheck:scripts": `tsgo --noEmit -p ${SCRIPTS}`,
      "typecheck:hooks": `tsgo --noEmit -p ${HOOKS}`,
      "typecheck:packages": `tsgo --noEmit -p ${DOMAIN} && tsgo --noEmit -p ${SHARED}`,
      "typecheck:minikube": "tsgo --noEmit -p deploy/minikube/tsconfig.json",
      "typecheck:infra": "tsgo --noEmit -p infra/tsconfig.json",
      "typecheck:cockpit-web": `tsgo --noEmit -p ${WEB}`,
    },
  }),
  [SCRIPTS]: "{}",
  [HOOKS]: "{}",
  [DOMAIN]: "{}",
  [SHARED]: "{}",
  "deploy/minikube/tsconfig.json": "{}",
  "infra/tsconfig.json": "{}",
  [WEB]: "{}",
  "services/reviewer/tsconfig.json": "{}",
  "services/reviewer/package.json": JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }),
};

const ALWAYS = ["root", "cockpit-web"];
const ADDED = [SCRIPTS, HOOKS, DOMAIN, SHARED];

async function withRepo<T>(staged: string[], run: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "mt5876-"));
  try {
    for (const [path, content] of Object.entries(TREE)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "--quiet");
    for (const path of staged) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "x\n");
      git("add", path);
    }
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Run the real step against a staged set, recording the checker commands it spawns. */
async function commandsFor(staged: string[]): Promise<string[]> {
  return withRepo(staged, async (root) => {
    const commands: string[] = [];
    const exec = (async (command: string) => {
      commands.push(command);
      return { stdout: "", stderr: "" };
    }) as unknown as Exec;
    const hook = new PreCommitHook(root, exec, () => ({
      kind: "resolved",
      binaryPath: "tsgo",
      installRoot: root,
    })) as unknown as { runTypeCheck: () => Promise<{ success: boolean }> };

    expect((await hook.runTypeCheck()).success).toBe(true);
    return commands;
  });
}

const project = (command: string) => command.split(" -p ")[1]?.replace(/'/g, "") ?? "root";

describe("runTypeCheck: which commits run which projects (mt#5876)", () => {
  test("a Markdown-only commit runs none of the added projects", async () => {
    const commands = await commandsFor(["notes.md"]);

    expect(commands.map(project)).toEqual(["root", WEB]);
  });

  test.each([
    ["src/code.ts", []],
    ["scripts/a.ts", [SCRIPTS]],
    ["vite.config.ts", [SCRIPTS]],
    [".minsky/hooks/a.ts", [HOOKS]],
    ["packages/domain/src/a.test.ts", [DOMAIN]],
    ["packages/shared/src/a.ts", [SHARED]],
    ["scripts/README.md", []],
  ])("a commit staging %s adds only the projects it belongs to", async (file, added) => {
    const commands = await commandsFor([file]);

    expect(commands.map(project)).toEqual(["root", WEB, ...added]);
  });
});

test("every project the hook can add has its folders in OWN_FOLDERS", async () => {
  const targets = await selectTypecheckTargets(join(import.meta.dir, "..", ".."), null);
  const added = targets.slice(ALWAYS.length).map((t) => t.tsconfig);

  expect(added.sort()).toEqual(Object.keys(OWN_FOLDERS).sort());
});

describe("selectTypecheckTargets", () => {
  const labels = (targets: TypecheckTarget[]) => targets.map((t) => t.label);

  test("checks everything when the staged files could not be read", async () => {
    await withRepo([], async (root) => {
      expect(labels(await selectTypecheckTargets(root, null))).toEqual([...ALWAYS, ...ADDED]);
    });
  });

  test("fails on a package.json that does not parse, rather than finding no projects", async () => {
    await withRepo([], async (root) => {
      writeFileSync(join(root, "package.json"), "{{{");

      await expect(selectTypecheckTargets(root, ["a.ts"])).rejects.toThrow();
    });
  });

  test("code, JSON and the lockfile count as inputs; prose and shell do not", () => {
    for (const path of ["a.ts", "a.tsx", "a.d.ts", "a.mjs", "data/a.json", "bun.lock"]) {
      expect([path, isTypecheckInput(path)]).toEqual([path, true]);
    }
    for (const path of ["README.md", "a.sh", "a.yml", "rules/a.mdc", "a.ts.snap", "xbun.lock"]) {
      expect([path, isTypecheckInput(path)]).toEqual([path, false]);
    }
  });
});

describe("runTypecheckTargets", () => {
  const targets = ["a", "b", "c", "d", "e"].map((label) => ({ label, tsconfig: `${label}.json` }));

  test("runs at most TYPECHECK_CONCURRENCY at once, and more than one", async () => {
    let running = 0;
    let peak = 0;
    const exec = (async () => {
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      return { stdout: "", stderr: "" };
    }) as unknown as Exec;

    expect(await runTypecheckTargets(targets, "tsgo", "/repo", exec)).toEqual([]);
    expect(peak).toBe(TYPECHECK_CONCURRENCY);
  });

  test("reports every failing project in order, telling a killed checker from errors", async () => {
    const ran: string[] = [];
    const exec = (async (command: string) => {
      const name = project(command);
      ran.push(name);
      if (name === "b.json") {
        throw Object.assign(new Error("Command failed"), {
          killed: false,
          stdout: "scripts/x.ts(1,7): error TS2322: nope",
        });
      }
      if (name === "d.json") {
        throw Object.assign(new Error("Command failed"), { killed: false, signal: "SIGKILL" });
      }
      return { stdout: "", stderr: "" };
    }) as unknown as Exec;

    const failures = await runTypecheckTargets(targets, "tsgo", "/repo", exec);

    expect(ran.sort()).toEqual(targets.map((t) => t.tsconfig));
    expect(failures.map((f) => f.label)).toEqual([
      expect.stringContaining("(b) failed"),
      expect.stringContaining("(d) was killed by SIGKILL"),
    ]);
    expect(failures[0]?.output).toContain("scripts/x.ts(1,7): error TS2322");
  });
});

/**
 * mt#5933. The fakes model a checker by how long it needs: `execAsync` kills it when that is past
 * the limit it was given, so no test waits.
 */
describe("runTypeCheck: the time limit (mt#5933)", () => {
  async function checkNeeding(neededMs: number): Promise<{ success: boolean; message: string }> {
    return withRepo([], async (root) => {
      const exec = (async (command: string, options: { timeout?: number }) => {
        if (neededMs > (options.timeout ?? Infinity)) {
          throw Object.assign(new Error(`Command failed: ${command}`), {
            killed: true,
            signal: "SIGTERM",
          });
        }
        return { stdout: "", stderr: "" };
      }) as unknown as Exec;
      const hook = new PreCommitHook(root, exec, () => ({
        kind: "resolved",
        binaryPath: "tsgo",
        installRoot: root,
      })) as unknown as { runTypeCheck: () => Promise<{ success: boolean; message: string }> };
      return hook.runTypeCheck();
    });
  }

  test("a checker that hangs is stopped, and the refusal says time and not type errors", async () => {
    const result = await checkNeeding(Infinity);

    expect(result.success).toBe(false);
    expect(result.message).toContain("timed out after 180s");
    expect(result.message).not.toContain("type errors found");
  });

  test("a checker that needs 100 seconds and then passes does not refuse the commit", async () => {
    // Past the old 60 s limit, and past the longest whole step recorded on a busy Mac (97.6 s).
    expect((await checkNeeding(100_000)).success).toBe(true);
  });

  test("two rounds of hung checkers end before the commit phase does", async () => {
    const targets = await selectTypecheckTargets(join(import.meta.dir, "..", ".."), null);
    const rounds = Math.ceil(targets.length / TYPECHECK_CONCURRENCY);

    expect(rounds * TYPECHECK_TIMEOUT_MS).toBeLessThan(DEFAULT_COMMIT_PHASE_TIMEOUT_MS);
  });
});
