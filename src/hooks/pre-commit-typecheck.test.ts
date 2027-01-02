/**
 * Which projects a commit type-checks, and how they run (mt#5876).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the step-level tests need a real git index: `runTypeCheck` reads the staged set with git, which does not go through the injected exec seam. A per-run mkdtemp keeps the rule's fixed-path race from applying. */
import { describe, test, expect } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { execAsync } from "@minsky/shared/exec";
import { DEFAULT_COMMIT_PHASE_TIMEOUT_MS } from "@minsky/domain/session/session-commands";
import { PreCommitHook } from "./pre-commit";
import { liveValidateCommandDeps, runChecksInPlaces } from "../adapters/shared/commands/validate";
import type { ProofStore } from "../utils/typecheck-proof";
import { TYPECHECK_TIMEOUT_MS } from "./pre-commit-subprocess-failure";
import { POLL_MS, takeMachineSlot, type SlotClock } from "../utils/machine-slots";
import {
  isTypecheckInput,
  OWN_FOLDERS,
  runTypecheckTargets,
  selectTypecheckTargets,
  TYPECHECK_CONCURRENCY,
  TYPECHECK_PLACE_WAIT_MS,
  type TypecheckTarget,
  worstCaseStepMs,
} from "./pre-commit-typecheck";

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
    [SCRIPTS, [SCRIPTS]],
    [HOOKS, [HOOKS]],
    ["tsconfig.json", ADDED],
    ["bun.lock", ADDED],
    ["services/reviewer/bun.lock", []],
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

/** A clock that only sleeping moves. */
function fakeClock(onSleep?: (now: number) => void): SlotClock {
  let at = 0;
  return {
    now: () => at,
    sleep: async (ms) => {
      at += ms;
      onSleep?.(at);
    },
  };
}

async function withPlaces<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "mt6167-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("validation followed by pre-commit", () => {
  const root = "/work";
  const checker = "/work/node_modules/.bin/tsgo";
  const input = "/work/consumer.ts";
  const trace = [
    "======== Resolving module './global' from '/work/consumer.ts'. ========",
    "File '/work/global.d.ts' exists.",
    "======== Module name './global' was successfully resolved to '/work/global.d.ts'. ========",
    "",
  ].join("\n");
  const stdout = `${trace}${input}\nFiles: 1\nLines: 2\nTotal time: 0.01s\n`;
  const env = { CI: "false", PATH: "/earlier:/verified" };
  const targets = [{ label: "root" }, { label: "web", tsconfig: WEB }];

  function fixture() {
    const saved = new Map<string, string>();
    const files = new Map([[input, "original"]]);
    const store: ProofStore = {
      lock: async () => () => {},
      now: () => 100,
      read: (key) => saved.get(key) ?? "",
      write: (key, value) => {
        saved.set(key, value);
      },
      fingerprint: (_request, names) => JSON.stringify(names.map((name) => files.get(name))),
    };
    const launched: string[][] = [];
    const environments: Array<Record<string, string | undefined> | undefined> = [];
    const validate = (exitCode = 0, signalCode: "SIGKILL" | null = null) =>
      runChecksInPlaces(
        targets.map(({ label, tsconfig }) => ({
          label,
          tsconfig,
          check: (record) =>
            liveValidateCommandDeps.runTypecheckTarget(
              root,
              label,
              checker,
              tsconfig,
              {
                env,
                spawn: (argv, options) => {
                  environments.push(options.env);
                  launched.push(argv);
                  return {
                    stdout: new Blob([stdout]).stream(),
                    stderr: new Blob().stream(),
                    exited: Promise.resolve(exitCode),
                    signalCode,
                  };
                },
              },
              record
            ),
        })),
        { proof: { store, root, checker, env } }
      );
    const committed: string[] = [];
    const exec = (async (cmd: string) => {
      committed.push(cmd);
      return { stdout, stderr: "" };
    }) as Exec;
    return { validate, store, files, exec, committed, launched, environments };
  }

  test("pins only the executable and leaves PATH available to the launcher's children", async () => {
    const { validate, store, environments, launched } = fixture();
    const interpreter = "/verified/node";
    store.ancestors = () => ({ interpreter, identity: "unchanged" });
    expect((await validate()).errors).toEqual([]);
    // Both the verified and ordinary command must inherit the unmodified environment.
    expect(environments).toEqual(targets.map(() => undefined));
    for (const argv of launched) expect(argv.slice(0, 2)).toEqual([interpreter, checker]);
    expect(env.PATH).toBe("/earlier:/verified");

    store.lock = async () => undefined;
    expect((await validate()).errors).toEqual([]);
    expect(environments.slice(targets.length)).toEqual(targets.map(() => undefined));
    for (const argv of launched.slice(targets.length)) expect(argv[0]).toBe(checker);
  });

  test.each(["identity", "interpreter", "permission", "flags"])(
    "a change to %s during machine admission runs the ordinary check and cannot publish",
    async (change) => {
      await withPlaces(async (dir) => {
        const { store, exec, committed } = fixture();
        const places = { dir, defaultLimit: 1 };
        const other = await takeMachineSlot({ ...places, waitUntil: 0 });
        expect(other.held).toBe(true);
        const runtimeEnv = { ...env };
        const interpreter = "/verified/node";
        let changed = false;
        const clock = fakeClock(() => {
          changed = true;
          if (change === "flags") runtimeEnv.CI = "true";
          other.release();
        });
        store.interpreter = interpreter;
        store.ancestors = () => {
          if (changed && change === "permission") throw new Error("EACCES");
          return {
            interpreter: changed && change === "interpreter" ? "/other/node" : interpreter,
            identity: changed && change === "identity" ? "modified" : "original",
          };
        };
        const launched: string[][] = [];
        const label = "root";
        const runtime = {
          env: runtimeEnv,
          spawn: (argv: string[]) => {
            launched.push(argv);
            // Restore before publication. A post-check alone cannot detect this.
            changed = false;
            runtimeEnv.CI = env.CI;
            return {
              stdout: new Blob([stdout]).stream(),
              stderr: new Blob().stream(),
              exited: Promise.resolve(0),
              signalCode: null,
            };
          },
        };
        try {
          const result = await runChecksInPlaces(
            [
              {
                label,
                check: (record) =>
                  liveValidateCommandDeps.runTypecheckTarget(
                    root,
                    label,
                    checker,
                    undefined,
                    runtime,
                    record
                  ),
              },
            ],
            { places, clock, proof: { store, checker, root, env: runtimeEnv } }
          );
          expect(result).toEqual({ errors: [], waitedForPlaceMs: POLL_MS, ranWithoutPlace: [] });
          const flags = change === "flags" ? [] : ["--checkers", "2"];
          expect(launched).toEqual([[checker, "--noEmit", ...flags]]);
          expect(
            await runTypecheckTargets([{ label }], checker, root, exec, undefined, env, store)
          ).toEqual([]);
          expect(committed).toHaveLength(1);
        } finally {
          if (!clock.now()) other.release();
        }
      });
    }
  );

  test("reports the wait for a shared pass in both callers without taking a machine place", async () => {
    const { validate, store, exec, committed, launched } = fixture();
    expect((await validate()).errors).toEqual([]);
    const waitMs = 1500;
    store.lock = async (_key, _until, reportWait) => {
      reportWait(waitMs);
      return () => {};
    };
    expect((await validate()).waitedForPlaceMs).toBe(waitMs * targets.length);
    expect(launched).toHaveLength(targets.length);
    await withPlaces(async (dir) => {
      const lines: string[] = [];
      const machine = {
        places: { dir, defaultLimit: 1 },
        report: (line: string) => lines.push(line),
      };
      expect(await runTypecheckTargets(targets, checker, root, exec, machine, env, store)).toEqual(
        []
      );
      expect(committed).toEqual([]);
      expect(lines).toHaveLength(targets.length);
      expect(lines.every((line) => line.includes("1.5s"))).toBe(true);
    });
  });

  test("a proof wait uses the same deadline as machine admission on fallback", async () => {
    await withPlaces(async (dir) => {
      const { store, exec, committed } = fixture();
      const places = { dir, defaultLimit: 1 };
      const other = await takeMachineSlot({ ...places, waitUntil: 0 });
      expect(other.held).toBe(true);
      const waitMs = 3000;
      const clock = fakeClock();
      store.lock = async (_key, until, reportWait) => {
        const waited = until - clock.now();
        await clock.sleep(waited);
        reportWait(waited);
        return undefined;
      };
      const lines: string[] = [];
      const machine = { places, clock, waitMs, report: (line: string) => lines.push(line) };
      try {
        const result = await runChecksInPlaces([{ label: "root", check: async () => [] }], {
          ...machine,
          proof: { store, root, checker, env },
        });
        expect(result).toEqual({ errors: [], waitedForPlaceMs: waitMs, ranWithoutPlace: ["root"] });
        expect(clock.now()).toBe(waitMs);
        expect(
          await runTypecheckTargets([{ label: "root" }], checker, root, exec, machine, env, store)
        ).toEqual([]);
        expect(clock.now()).toBe(2 * waitMs);
        expect(committed).toHaveLength(1);
        expect(lines).toEqual([expect.stringContaining("no place after waiting 3.0s")]);
      } finally {
        other.release();
      }
    });
  });

  test.each([true, false])(
    "a standalone commit reserves the full buffer for ordinary diagnostics (pass=%s)",
    async (pass) => {
      const { store, launched, validate } = fixture();
      const commands: string[] = [];
      const error = "src/index.ts(1,1): error TS2322: mismatch";
      const exec: Exec = async (command) => {
        commands.push(command);
        if (command.includes("--listFiles")) {
          throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            killed: true,
            stdout: input,
          });
        }
        if (!pass) throw Object.assign(new Error("Command failed"), { code: 1, stdout: error });
        return { stdout, stderr: "" };
      };
      const failures = await runTypecheckTargets(
        [{ label: "root" }],
        checker,
        root,
        exec,
        undefined,
        env,
        store
      );
      const plain = `'${checker}' --noEmit --checkers 2`;
      // The hook consumes validation results only. It needs no inventory or retry.
      expect(commands).toEqual([plain]);
      expect(failures.map((f) => f.output)).toEqual(pass ? [] : [error]);
      expect((await validate()).errors).toEqual([]);
      expect(launched).toHaveLength(targets.length);
    }
  );

  test("concurrent commit misses each run the ordinary checker without publishing", async () => {
    const { store, exec, committed, validate, launched } = fixture();
    const commit = () =>
      runTypecheckTargets([{ label: "root" }], checker, root, exec, undefined, env, store);
    expect(await Promise.all([commit(), commit()])).toEqual([[], []]);
    const plain = `'${checker}' --noEmit --checkers 2`;
    expect(committed).toEqual([plain, plain]);
    expect((await validate()).errors).toEqual([]);
    expect(launched).toHaveLength(targets.length);
    expect(await commit()).toEqual([]);
    expect(committed).toEqual([plain, plain]);
  });

  test("matches both default and quoted project arguments and rechecks changed inputs", async () => {
    const { validate, store, files, exec, committed, launched } = fixture();
    expect((await validate()).errors).toEqual([]);
    expect(launched).toHaveLength(2);
    expect(await runTypecheckTargets(targets, checker, root, exec, undefined, env, store)).toEqual(
      []
    );
    expect(committed).toEqual([]);
    files.set(input, "edited");
    expect(await runTypecheckTargets(targets, checker, root, exec, undefined, env, store)).toEqual(
      []
    );
    expect(committed).toHaveLength(2);
  });

  test("neither a killed checker nor a timed out commit supplies a pass", async () => {
    const { validate, store, launched } = fixture();
    const failed = await validate(137, "SIGKILL");
    expect(failed.errors.map((err) => err.code)).toEqual(["TSGO_RUNNER", "TSGO_RUNNER"]);
    const timeout = (async () => {
      throw Object.assign(new Error("timeout"), { killed: true, signal: "SIGTERM" });
    }) as Exec;
    const failures = await runTypecheckTargets(
      targets,
      checker,
      root,
      timeout,
      undefined,
      env,
      store
    );
    expect(failures).toHaveLength(2);
    expect((await validate()).errors).toEqual([]);
    expect(launched).toHaveLength(4);
  });
});

describe("runTypecheckTargets", () => {
  const targets = ["a", "b", "c", "d", "e"].map((label) => ({ label, tsconfig: `${label}.json` }));

  // The executable is one shell argument, just like the project path.
  test("passes an executable path containing spaces and quotes as one shell word", async () => {
    const ran: string[] = [];
    const exec = (async (command: string) => {
      ran.push(command);
      return { stdout: "", stderr: "" };
    }) as Exec;
    const path = "/a user's checkout/node_modules/.bin/tsgo";
    const failures = await runTypecheckTargets(
      [{ label: "root" }],
      path,
      "/repo",
      exec,
      undefined,
      {
        CI: "false",
      }
    );
    expect(failures).toEqual([]);
    expect(ran).toEqual([
      String.raw`'/a user'\''s checkout/node_modules/.bin/tsgo' --noEmit --checkers 2`,
    ]);
  });

  test.each([
    ["false", "'tsgo' --noEmit --checkers 2"],
    ["true", "'tsgo' --noEmit"],
  ])(
    "uses the same checker policy for default and explicit projects with CI=%s",
    async (CI, expected) => {
      const ran: string[] = [];
      const exec = (async (command: string) => {
        ran.push(command);
        return { stdout: "", stderr: "" };
      }) as unknown as Exec;
      const projects = [{ label: "root" }, { label: "web", tsconfig: WEB }];

      const failures = await runTypecheckTargets(projects, "tsgo", "/repo", exec, undefined, {
        CI,
      });

      expect(failures).toEqual([]);
      expect(ran).toEqual([expected, `${expected} -p '${WEB}'`]);
    }
  );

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

describe("runTypecheckTargets with the places of the whole machine", () => {
  /** A checker that always passes: the real `exec` starts a real process with the real limit. */
  const PASSES = "true";
  const one = [{ label: "root" }];

  test("a check that waits longer than its own time limit is not reported as timed out", async () => {
    await withPlaces(async (dir) => {
      const places = { dir, defaultLimit: 1 };
      const other = await takeMachineSlot({ ...places, waitUntil: 0 });
      expect(other.held).toBe(true);
      const waitMs = TYPECHECK_TIMEOUT_MS + 30_000;
      const clock = fakeClock((now) => {
        if (now === waitMs) other.release();
      });
      const lines: string[] = [];
      const limits: unknown[] = [];
      const exec = ((command: string, options?: { timeout?: number }) => {
        limits.push(options?.timeout);
        return execAsync(command, options);
      }) as Exec;

      const failures = await runTypecheckTargets(one, PASSES, dir, exec, {
        places,
        waitMs: waitMs + POLL_MS,
        clock,
        report: (line) => lines.push(line),
      });

      expect(failures).toEqual([]);
      // The whole limit, although the wait alone was longer than it.
      expect(limits).toEqual([TYPECHECK_TIMEOUT_MS]);
      expect(lines).toEqual([
        "   root: waited 90.0s for a place (at most 1 type checks run at once on this machine)",
      ]);
    });
  });

  test("releases the place if reporting the wait throws before the launch", async () => {
    await withPlaces(async (dir) => {
      const places = { dir, defaultLimit: 1 };
      const other = await takeMachineSlot({ ...places, waitUntil: 0 });
      const clock = fakeClock((now) => {
        if (now >= 1000) other.release();
      });

      await expect(
        runTypecheckTargets(one, PASSES, dir, execAsync, {
          places,
          clock,
          report: () => {
            throw new Error("output closed");
          },
        })
      ).rejects.toThrow("output closed");

      const next = await takeMachineSlot({ ...places, waitUntil: 0 });
      next.release();
      expect(next.held).toBe(true);
    });
  });

  test("after the time limit for waiting the check runs without a place and says so", async () => {
    await withPlaces(async (dir) => {
      const places = { dir, defaultLimit: 1 };
      const other = await takeMachineSlot({ ...places, waitUntil: 0 });
      const ran: string[] = [];
      const exec = (async (command: string) => {
        ran.push(command);
        return { stdout: "", stderr: "" };
      }) as unknown as Exec;
      const lines: string[] = [];

      try {
        const failures = await runTypecheckTargets(
          one,
          "tsgo",
          dir,
          exec,
          {
            places,
            clock: fakeClock(),
            report: (line) => lines.push(line),
          },
          {}
        );

        expect(failures).toEqual([]);
        // The local worker limit still applies when the machine slot wait expires.
        expect(ran).toEqual(["'tsgo' --noEmit --checkers 2"]);
        expect(lines).toEqual([
          "   root: no place after waiting 120.0s (at most 1 type checks run at once on this " +
            "machine), checking anyway",
        ]);
      } finally {
        other.release();
      }
    });
  });

  test("each checker process takes a place, not each commit", async () => {
    await withPlaces(async (dir) => {
      let running = 0;
      let peak = 0;
      const exec = (async () => {
        peak = Math.max(peak, ++running);
        await Promise.resolve();
        running--;
        return { stdout: "", stderr: "" };
      }) as unknown as Exec;
      const five = ["a", "b", "c", "d", "e"].map((label) => ({ label }));

      const failures = await runTypecheckTargets(five, "tsgo", dir, exec, {
        places: { dir, defaultLimit: 2 },
        clock: fakeClock(),
        report: () => {},
      });

      expect(failures).toEqual([]);
      expect(peak).toBe(2);
    });
  });

  test("the commit phase of session_commit has room for the wait", () => {
    // Ten minutes were the bound before the checks waited for places.
    expect(DEFAULT_COMMIT_PHASE_TIMEOUT_MS).toBeGreaterThanOrEqual(
      10 * 60 * 1000 + TYPECHECK_PLACE_WAIT_MS
    );
  });

  test("the longest the step can take is the figure its comment gives", () => {
    // Seven targets in three lanes are three rounds: 120 s of waiting and 3 x 60 s of checks.
    // A project added to OWN_FOLDERS can add a round. When this number moves, correct the
    // comment on TYPECHECK_PLACE_WAIT_MS and look at the commit phase's bound again.
    expect(worstCaseStepMs()).toBe(300_000);
    // The other steps of the commit phase have bounds of their own that sum to about five
    // minutes (see DEFAULT_COMMIT_PHASE_TIMEOUT_MS). That much must be left for them.
    expect(DEFAULT_COMMIT_PHASE_TIMEOUT_MS - worstCaseStepMs()).toBeGreaterThanOrEqual(
      5 * 60 * 1000
    );
  });
});
