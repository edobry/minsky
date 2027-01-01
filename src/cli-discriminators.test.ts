/**
 * mt#4338 — hosted-mode DERIVATION.
 *
 * The distinction this file exists to hold: `guard.test.ts` asserts what the
 * hosted guard DOES once the flag is set (it calls `setHostedMode(true)`
 * directly, then checks that `git.*` is refused). Those assertions were correct
 * and passing throughout the incident. Nothing asserted how the flag GETS its
 * value, so `mcp start --local-daemon` — the tray's own daemon, on the
 * developer's laptop — set it to true and lost every `git.*` and most
 * `session.*` commands.
 *
 * A flag whose value is asserted and whose ASSIGNMENT is not is the gap; these
 * tests close it for this flag.
 */

import { describe, test, expect } from "bun:test";

import { spawnSync } from "child_process";
import { Command } from "commander";
import { leaked } from "@minsky/domain/capacity/sign-in-fixtures";
import completionManifest from "./generated/completion-manifest.json";
import { isolatedMinsky } from "./utils/test-utils/isolated-environment";
import {
  isCapacityPaceInvocation,
  isCapacityPlansInvocation,
  isCapacityPromotionInvocation,
  isCapacityRecommendInvocation,
  isCapacityWaitInvocation,
  isBehaviorsInvocation,
  isCompileInvocation,
  isPrimeInvocation,
  needsSharedCommands,
  registrationCommand,
  isHostedMcpServer,
  commandLineServesStdio,
  isMcpStartStdio,
  resolveMcpTransport,
  type McpStartCommandLike,
} from "./cli-discriminators";

const command = (...segments: string[]) =>
  segments.reduce((parent, name) => parent.command(name), new Command("minsky"));

describe("loading shared CLI commands", () => {
  // The completion manifest lists the public tree independently of this invocation.
  // A request for a shared command does not also construct the direct command groups.
  // Updating expectation per mt#7171: `prime` is registered directly in src/cli.ts
  // (offline hook command, not in the shared MCP command registry).
  const direct = new Set([
    "behaviors",
    "cockpit",
    "compile",
    "completions",
    "context",
    "github",
    "init",
    "lint",
    "mcp",
    "ops",
    "prime",
    "setup",
  ]);
  interface ListedCommand {
    name: string;
    subcommands?: ListedCommand[];
  }
  function pathsOf(commands: ListedCommand[], prefix = ""): string[] {
    return commands.flatMap(({ name, subcommands }) => {
      const path = `${prefix}${name}`;
      return [path, ...pathsOf(subcommands ?? [], `${path} `)];
    });
  }
  const sharedPaths = pathsOf(
    completionManifest.subcommands.filter(({ name }) => !direct.has(name))
  );
  // The hidden shell entry point is deliberately absent from the public manifest.
  const allPaths = [...pathsOf(completionManifest.subcommands), "completion-server"];

  // The root command and registry are singletons. Use a clean process for each construction
  // so a previous command cannot make the compiler appear to register shared commands.
  function registeredCommands(
    argument: string | string[],
    expectedPaths: string[],
    readSql = false
  ) {
    const args = typeof argument === "string" ? [argument] : argument;
    const probe = `
      process.argv = [process.execPath, "minsky", ...${JSON.stringify(args)}];
      const { createCli } = await import("./src/cli");
      const { createCliContainer } = await import("./src/composition/cli");
      const container = await createCliContainer();
      try {
        const root = await createCli(container);
        const names = root.commands.map(command => command.name());
        function pathsOf(commands, prefix = "") {
          return commands.flatMap(command => {
            const path = prefix + command.name();
            return [path, ...pathsOf(command.commands, path + " ")];
          });
        }
        const shared = require.resolve("./src/adapters/shared/commands/index");
        const factory = require.resolve("./src/adapters/cli/cli-command-factory");
        const parser = require.resolve("libpg-query");
        const tokenizer = require.resolve("@minsky/domain/ai/tokenization/index");
        const registration = {
          paths: pathsOf(root.commands).sort(),
          loaded: Object.hasOwn(require.cache, shared),
          factoryLoaded: Object.hasOwn(require.cache, factory),
          tokenizerLoaded: Object.hasOwn(require.cache, tokenizer),
          tasks: names.includes("tasks"),
          compile: names.includes("compile"),
          context: names.includes("context"),
        };
        // A registration might start a parser import without awaiting it. Observe it through
        // container shutdown and the end of the child process.
        process.once("exit", () => {
          console.log(JSON.stringify({
            ...registration,
            parserLoaded: Object.hasOwn(require.cache, parser),
          }));
        });
        if (${readSql}) {
          const { readTreeFacts } = await import("./packages/domain/src/persistence/migration-rule");
          const tree = await readTreeFacts(["CREATE TABLE example (id integer);"]);
          if (!tree.readable || !tree.tables.includes("public.example")) {
            throw new Error("the SQL control did not read its table");
          }
        }
      } finally {
        await container.close();
      }
    `;
    const result = spawnSync(process.execPath, ["--no-env-file", "--no-install", "-e", probe], {
      env: { HOME: "/nonexistent", MINSKY_SKIP_CLI_AUTORUN: "1" },
      encoding: "utf8",
      timeout: 15000,
      killSignal: "SIGKILL",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const { paths, ...registration } = JSON.parse(result.stdout);
    // Compare arrays to retain duplicate registrations as well as missing and extra paths.
    expect(paths).toEqual(expectedPaths.toSorted());
    return registration;
  }

  test("constructs the direct compiler without loading or exposing shared commands", () => {
    expect(registeredCommands("compile", ["compile"])).toEqual({
      loaded: false,
      factoryLoaded: false,
      tokenizerLoaded: false,
      parserLoaded: false,
      tasks: false,
      compile: true,
      context: false,
    });
  }, 20000);

  test("the registration probe detects a real SQL read before shutdown", () => {
    expect(registeredCommands("compile", ["compile"], true).parserLoaded).toBe(true);
  }, 20000);

  const nonInteractive = "--non-interactive";
  test("a leading noninteractive flag keeps the direct compiler and its startup shortcuts", () => {
    expect(registeredCommands([nonInteractive, "compile"], ["compile"])).toEqual({
      loaded: false,
      factoryLoaded: false,
      tokenizerLoaded: false,
      parserLoaded: false,
      tasks: false,
      compile: true,
      context: false,
    });
  }, 20000);

  const leading = isolatedMinsky();
  const trailing = isolatedMinsky();
  test("both flag positions compile identical instructions in noninteractive mode", () => {
    function compile(workspace: ReturnType<typeof isolatedMinsky>, args: string[]) {
      // The subprocess needs real input in its own empty home. Capture only
      // the structured observation after the command, independent of its progress text.
      const observationPrefix = "OBSERVATION=";
      const probe = `
        process.argv = [process.execPath, "minsky", ...${JSON.stringify(args)}, "--target", "claude.md"];
        await Bun.write(".minsky/rules/greeting.mdc",
          "---\\ndescription: Fixture\\nalwaysApply: true\\n---\\nFixture greeting.\\n");
        const { createCli } = await import(${JSON.stringify(`${import.meta.dir}/cli.ts`)});
        const { createCliContainer } = await import(${JSON.stringify(`${import.meta.dir}/composition/cli.ts`)});
        const container = await createCliContainer();
        try {
          const root = await createCli(container);
          let mode;
          root.hook("preAction", () => { mode = process.env.MINSKY_NON_INTERACTIVE; });
          // This is Bun -e. Pass the user arguments explicitly to exclude the synthetic script name.
          await root.parseAsync(process.argv.slice(2), { from: "user" });
          console.log("\\n${observationPrefix}" + JSON.stringify({
            mode,
            bytes: Buffer.from(await Bun.file("CLAUDE.md").bytes()).toString("base64"),
          }));
        } finally {
          await container.close();
        }
      `;
      const result = spawnSync(process.execPath, ["--no-env-file", "--no-install", "-e", probe], {
        ...workspace.place({ MINSKY_SKIP_CLI_AUTORUN: "1" }),
        encoding: "utf8",
        timeout: 15000,
        killSignal: "SIGKILL",
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const observation = result.stdout
        .split("\n")
        .find((line) => line.startsWith(observationPrefix));
      const data = JSON.parse(observation?.slice(observationPrefix.length) ?? "") as {
        mode: string;
        bytes: string;
      };
      expect(data.mode).toBe("1");
      return Buffer.from(data.bytes, "base64");
    }
    const before = compile(leading, [nonInteractive, "compile"]);
    const after = compile(trailing, ["compile", nonInteractive]);
    expect(before.toString()).toContain("Fixture greeting.");
    expect(before.equals(after)).toBe(true);
  }, 40000);

  test("constructs the shared command requested by an ordinary invocation", () => {
    expect(registeredCommands("tasks", sharedPaths)).toMatchObject({
      loaded: true,
      factoryLoaded: true,
      parserLoaded: false,
      tasks: true,
    });
  }, 20000);

  test("exposes shared and direct commands together for enumeration", () => {
    // Listing context must not pay for token counting before a command runs.
    expect(registeredCommands("--help", allPaths)).toEqual({
      loaded: true,
      factoryLoaded: true,
      tokenizerLoaded: false,
      parserLoaded: false,
      tasks: true,
      compile: true,
      context: true,
    });
  }, 20000);

  test("only leading copies of the known boolean precede the top-level command", () => {
    const args = Object.freeze([nonInteractive, nonInteractive, "compile", "--help"]);
    expect(registrationCommand(args)).toBe("compile");
    expect(registrationCommand(["compile", nonInteractive])).toBe("compile");
    expect(registrationCommand([nonInteractive])).toBeUndefined();
    expect(registrationCommand([])).toBeUndefined();
    for (const first of [
      "tasks",
      "rules",
      "--",
      "--help",
      "-h",
      "--version",
      "--unknown",
      "--config",
    ]) {
      expect(registrationCommand([nonInteractive, first, "compile"])).toBe(first);
    }
  });

  test("an explicit compile has its own handler", () => {
    expect(needsSharedCommands("compile")).toBe(false);
  });

  test("listing commands still needs the whole registry", () => {
    for (const argument of [undefined, "help", "--help", "-h"]) {
      expect(needsSharedCommands(argument)).toBe(true);
    }
  });

  test("shared commands, flags and unknown names keep their normal handling", () => {
    for (const argument of ["tasks", "rules", "--non-interactive", "compiler"]) {
      expect(needsSharedCommands(argument)).toBe(true);
    }
  });
});

test("only the top-level compile command starts without persistence (mt#5934)", () => {
  expect(isCompileInvocation(command("compile"))).toBe(true);
  expect(isCompileInvocation(command("rules", "compile"))).toBe(false);
  expect(isCompileInvocation(command("rules"))).toBe(false);
});

test("the behaviors subcommands start without persistence: they read files only", () => {
  expect(isBehaviorsInvocation(command("behaviors", "list"))).toBe(true);
  expect(isBehaviorsInvocation(command("behaviors", "status"))).toBe(true);
  expect(isBehaviorsInvocation(command("rules", "list"))).toBe(false);
  expect(isBehaviorsInvocation(command("tasks", "behaviors", "status"))).toBe(false);
});

describe("capacity recommendation startup", () => {
  const category = "observability";
  const group = "capacity";
  const leaf = "recommend";

  test("returns an assignment with unknown pace after a denied history read", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--no-env-file",
        "tests/fixtures/capacity-cli.ts",
        category,
        group,
        leaf,
        "--demand",
        JSON.stringify({ "all/300": 5, "all/10080": 3 }),
        "--detail",
      ],
      {
        env: { HOME: "/nonexistent", MINSKY_SKIP_CLI_AUTORUN: "1" },
        encoding: "utf8",
        timeout: 15000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("uncaughtException");
    const recommendation = JSON.parse(result.stdout);
    expect(recommendation.decision.kind).toBe("assign");
    expect(recommendation.options[0].windows).toContainEqual(
      expect.objectContaining({
        pace: expect.objectContaining({
          recentPerHour: null,
          recentVsSustainable: "unknown",
        }),
      })
    );
  }, 20000);

  test("allows local recommendations without initializing persistence", () => {
    expect(isCapacityRecommendInvocation(command(category, group, leaf))).toBe(true);
  });

  test("keeps normal initialization for siblings and same-named commands elsewhere", () => {
    expect(isCapacityRecommendInvocation(command(category, group, "status"))).toBe(false);
    expect(isCapacityRecommendInvocation(command(category, leaf))).toBe(false);
    expect(isCapacityRecommendInvocation(command(group, leaf))).toBe(false);
  });

  test("allows the local promotion commands without initializing persistence (mt#5692)", () => {
    expect(isCapacityPromotionInvocation(command(category, group, "promotion"))).toBe(true);
    expect(isCapacityPromotionInvocation(command(category, group, "promotions"))).toBe(true);
    expect(isCapacityPromotionInvocation(command(category, group, leaf))).toBe(false);
    expect(isCapacityPromotionInvocation(command(group, "promotion"))).toBe(false);
    expect(isCapacityPromotionInvocation(command(category, "promotions"))).toBe(false);
  });

  describe("promotion commands through the real CLI tree with failing persistence (mt#5692)", () => {
    const BINDING = "0123456789abcdef";
    const runPromotionCli = (...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        ["--no-env-file", "tests/fixtures/capacity-promotion-cli.ts", category, group, ...args],
        {
          env: { HOME: "/nonexistent", MINSKY_SKIP_CLI_AUTORUN: "1" },
          encoding: "utf8",
          timeout: 15000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.stderr).not.toContain("uncaughtException");
      expect(result.status).toBe(0);
      const stored = /\{"stored":(\d+)\}/.exec(result.stderr);
      return { body: JSON.parse(result.stdout), stored: Number(stored?.[1]) };
    };

    test("a change previews without writing", () => {
      const { body, stored } = runPromotionCli(
        "promotion",
        "withdraw",
        "--account-binding",
        BINDING,
        "--id",
        "ultra-reset-2026-12"
      );
      expect(body).toMatchObject({
        kind: "preview",
        plan: { kind: "apply", effect: "withdraw" },
        after: { grants: [expect.objectContaining({ status: "withdrawn" })] },
      });
      expect(stored).toBe(1);
    }, 20000);

    test("the readback returns the structured promotions view", () => {
      const { body } = runPromotionCli("promotions", BINDING);
      expect(body.promotions).toMatchObject({
        providerSignal: "none-verified",
        headroomAdjustment: "none",
        grants: [expect.objectContaining({ id: "ultra-reset-2026-12" })],
      });
    }, 20000);
  });

  test("allows the plans command without initializing persistence (mt#5961)", () => {
    expect(isCapacityPlansInvocation(command(category, group, "plans"))).toBe(true);
    expect(isCapacityPlansInvocation(command(category, group, leaf))).toBe(false);
    expect(isCapacityPlansInvocation(command(category, "plans"))).toBe(false);
  });

  test("allows the pace commands without initializing persistence (mt#6285)", () => {
    expect(isCapacityPaceInvocation(command(category, group, "pace"))).toBe(true);
    expect(isCapacityPaceInvocation(command(category, group, "pace-plan"))).toBe(true);
    expect(isCapacityPaceInvocation(command(category, group, leaf))).toBe(false);
    expect(isCapacityPaceInvocation(command(category, "pace"))).toBe(false);
  });

  test("allows the wait command without initializing persistence", () => {
    expect(isCapacityWaitInvocation(command(category, group, "wait"))).toBe(true);
    expect(isCapacityWaitInvocation(command(category, group, leaf))).toBe(false);
    expect(isCapacityWaitInvocation(command(category, "wait"))).toBe(false);
  });

  describe("plans through the real CLI tree, with debug logging on (mt#5961)", () => {
    const runPlansCli = (state: "healthy" | "damaged", ...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [
          "--no-env-file",
          "tests/fixtures/capacity-plans-cli.ts",
          category,
          group,
          "plans",
          ...args,
        ],
        {
          env: {
            HOME: "/nonexistent",
            MINSKY_SKIP_CLI_AUTORUN: "1",
            LOGLEVEL: "debug",
            MINSKY_LOG_MODE: "STRUCTURED",
            PLANS_FIXTURE: state,
          },
          encoding: "utf8",
          timeout: 15000,
          killSignal: "SIGKILL",
          maxBuffer: 1024 * 1024,
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      // The log level really is on, so a private value in a debug line would be seen here.
      expect(output).toContain("Creating parameter mappings");
      expect(output).toContain('{"requests":0}');
      expect(leaked(output)).toEqual([]);
      return result.stdout;
    };

    test("takes the program as a plain word and prints text", () => {
      const stdout = runPlansCli("healthy", "reviewer");
      expect(stdout).toContain("PR reviewer, ChatGPT reviews: ChatGPT Pro plan\n  Its sign-in");
      expect(stdout).toContain("PR reviewer, Claude reviews: Claude Ultra plan\n");
      expect(stdout).not.toContain("Embeddings");
      // Text only: the structured rows are for MCP.
      expect(stdout).not.toContain('"programs"');
    }, 20000);

    test("damaged sign-ins are named by their role, without their content", () => {
      const stdout = runPlansCli("damaged");
      expect(stdout).toContain("Codex, app and command line: unknown (unreadable)\n");
      expect(stdout).toContain("The reviewer's ChatGPT sign-in could not be read.");
      expect(stdout).toContain("Embeddings for memory, task and rule search: metered OpenAI key");
    }, 20000);
  });
});

/**
 * A minimal stand-in for the `Command` the preAction hook receives (mt#4322).
 *
 * `isMcpStartStdio` reads exactly three things off it — `name()`,
 * `parent?.name()` and `opts()` — so this covers its whole contract. Built by
 * hand rather than by constructing a real commander `Command`: importing the
 * CLI's command tree to test a pure predicate would pull in the bootstrap this
 * module exists to stay out of (see this file's own header, and the module
 * docblock in `cli-discriminators.ts`).
 */
function makeCommand(
  name: string,
  parentName: string | undefined,
  opts: Record<string, unknown>
): McpStartCommandLike {
  return {
    name: () => name,
    parent: parentName ? { name: () => parentName } : undefined,
    opts: () => opts,
  };
}

describe("isHostedMcpServer — mt#4338 hosted-vs-local derivation", () => {
  // The two argv forms that actually exist in production. Both reach this
  // predicate with `http: true` — the local one because the `--local-daemon`
  // mode branch in start-command.ts sets `options.http = true` itself, which
  // is precisely why transport cannot be the discriminator.

  test("`mcp start --http --host 0.0.0.0 --port $PORT --require-auth` (Dockerfile CMD) is hosted", () => {
    expect(isHostedMcpServer({ http: true })).toBe(true);
  });

  test("`mcp start --local-daemon` (tray argv, implies --http) is NOT hosted", () => {
    // The regression. Pre-fix this returned true and the daemon refused
    // `git.*` / `session.*` with "use the local server for this command"
    // while running on the local server.
    expect(isHostedMcpServer({ http: true, localDaemon: true })).toBe(false);
  });

  test("`mcp start --http --local-daemon` (setup local-http argv) is NOT hosted", () => {
    // `minsky setup local-http` spawns with BOTH flags explicit. Same verdict
    // as the tray form — the mode flag wins over the transport flag.
    expect(isHostedMcpServer({ http: true, localDaemon: true })).toBe(false);
  });

  test("bare `mcp start` (stdio) is not hosted", () => {
    expect(isHostedMcpServer({})).toBe(false);
  });

  test("a local daemon is not hosted even if --http was never resolved", () => {
    // Defensive: the mode branch sets options.http itself, but the predicate
    // must not depend on the caller having run that mutation first.
    expect(isHostedMcpServer({ localDaemon: true })).toBe(false);
  });
});

/**
 * mt#4342 — the third deployment `--local-daemon` could not reach.
 *
 * mt#4338's tests above cover two argv forms and both still pass unchanged.
 * The gap they left is a THIRD: a plain `mcp start --http --port N` on a
 * developer machine, which carries no `--local-daemon` and so was
 * indistinguishable from the Dockerfile CMD. It classified hosted and had
 * `git.*` refused with git on PATH.
 *
 * The table these assert, one row per real deployment:
 *
 *   argv                                        | where  | hosted
 *   --http --host 0.0.0.0 --require-auth (CMD)  | hosted | true
 *   --http --local-daemon (tray / setup)        | local  | false
 *   --http --port N (plain local)               | local  | false  <- mt#4342
 */
describe("isHostedMcpServer — mt#4342 capability, not just the launcher flag", () => {
  test("row 3: a plain `--http --port N` WITH a local git workspace is NOT hosted", () => {
    // The defect. Pre-fix this returned true, because the predicate was
    // `http && !localDaemon` and row 3 sets neither discriminating flag.
    expect(isHostedMcpServer({ http: true, hasLocalWorkspace: true })).toBe(false);
  });

  test("row 1: the same argv WITHOUT a local git workspace is still hosted", () => {
    // The container: no `.git` (excluded by .dockerignore) and no git binary.
    // This is the assertion that would break if the fix widened too far.
    expect(isHostedMcpServer({ http: true, hasLocalWorkspace: false })).toBe(true);
  });

  test("an UNDETERMINED capability resolves to hosted — the fail-closed direction", () => {
    // mt#1601: "a false _allow_ reaches the raw `git: not found` … a false
    // _block_ only returns a clean 'use the local server' message." So an
    // absent/unknown answer must land on hosted, never on local.
    expect(isHostedMcpServer({ http: true })).toBe(true);
    expect(isHostedMcpServer({ http: true, hasLocalWorkspace: undefined })).toBe(true);
  });

  test("row 2 is unchanged: --local-daemon alone still proves local", () => {
    // The mt#4338 discriminator is not replaced, only joined. The tray spawns
    // without --repo, so it must not depend on the workspace probe.
    expect(isHostedMcpServer({ http: true, localDaemon: true, hasLocalWorkspace: false })).toBe(
      false
    );
  });

  test("stdio is still never hosted, whatever the capability says", () => {
    expect(isHostedMcpServer({ hasLocalWorkspace: false })).toBe(false);
  });
});

// The capability probe itself moved to `@minsky/domain/utils/git-exec` in
// PR #3233 R1 so it could reuse `isInsideGitWorkTree`'s upward walk; its tests
// live in `packages/domain/src/utils/git-exec.test.ts`.

describe("resolveMcpTransport — the single source (mt#4322)", () => {
  /** Every transport-selecting flag combination the CLI accepts today. */
  const COMBINATIONS: Array<{
    label: string;
    opts: { http?: boolean; localDaemon?: boolean };
    transport: "http" | "stdio";
  }> = [
    { label: "no flags (plain stdio)", opts: {}, transport: "stdio" },
    { label: "--http", opts: { http: true }, transport: "http" },
    {
      label: "--local-daemon alone (mt#4297's case)",
      opts: { localDaemon: true },
      transport: "http",
    },
    { label: "--http --local-daemon", opts: { http: true, localDaemon: true }, transport: "http" },
  ];

  test("AT1 — every flag combination resolves consistently at BOTH sites", () => {
    for (const { label, opts, transport } of COMBINATIONS) {
      // Site 1: the preAction discriminator, which takes a Command.
      const viaDiscriminator = isMcpStartStdio(makeCommand("start", "mcp", opts))
        ? "stdio"
        : "http";
      // Site 2: the action body, which holds resolved options.
      const viaActionBody = resolveMcpTransport(opts).transport;

      expect(viaDiscriminator, `discriminator disagreed for ${label}`).toBe(transport);
      expect(viaActionBody, `action body disagreed for ${label}`).toBe(transport);
      expect(viaDiscriminator).toBe(viaActionBody);
    }
  });

  test("AT1 — a flag added to the single source reaches both sites at once", () => {
    // The property SC1 buys: adding a transport-selecting flag means editing
    // resolveMcpTransport, and every consumer follows. Demonstrated by proving
    // both sites read THIS function rather than testing flags themselves —
    // `--local-daemon` is the flag mt#4297 had to add in two places, and it now
    // resolves identically through both without either naming it.
    const localDaemonOnly = { localDaemon: true };
    expect(resolveMcpTransport(localDaemonOnly).transport).toBe("http");
    expect(isMcpStartStdio(makeCommand("start", "mcp", localDaemonOnly))).toBe(false);
    expect(resolveMcpTransport(localDaemonOnly).isLocalDaemon).toBe(true);
  });

  test("AT2 — the ordering property: idempotent across the action body's mutation", () => {
    // This is the mechanism SC2 requires, and the reason the two sites drifted.
    // `start-command.ts` sets `options.http = true` for --local-daemon INSIDE
    // the action body; preAction runs before it. A resolver that answered from
    // `http` alone would give different answers either side of that assignment.
    const beforeMutation: { http?: boolean; localDaemon?: boolean } = { localDaemon: true };
    const resolvedBefore = resolveMcpTransport(beforeMutation);

    // Simulate exactly what the action body does.
    const afterMutation = { ...beforeMutation, http: true };
    const resolvedAfter = resolveMcpTransport(afterMutation);

    expect(resolvedBefore).toEqual(resolvedAfter);
    expect(resolvedBefore.transport).toBe("http");

    // The negative control this replaces: the pre-mt#4297 predicate, which read
    // `!opts.http` only. It disagrees across the same mutation — which is the
    // divergence AT2 asks to reproduce.
    const preFixPredicate = (o: { http?: boolean }) => (!o.http ? "stdio" : "http");
    expect(preFixPredicate(beforeMutation)).toBe("stdio");
    expect(preFixPredicate(afterMutation)).toBe("http");
    expect(preFixPredicate(beforeMutation)).not.toBe(preFixPredicate(afterMutation));
  });

  test("isLocalDaemon is reported independently of the transport", () => {
    expect(resolveMcpTransport({ http: true }).isLocalDaemon).toBe(false);
    expect(resolveMcpTransport({ localDaemon: true }).isLocalDaemon).toBe(true);
  });

  test("isHostedMcpServer reads the same source and is unchanged for every combination", () => {
    // Regression floor for the refactor: hosted classification must not shift.
    expect(isHostedMcpServer({})).toBe(false);
    expect(isHostedMcpServer({ http: true })).toBe(true);
    expect(isHostedMcpServer({ http: true, hasLocalWorkspace: true })).toBe(false);
    expect(isHostedMcpServer({ localDaemon: true })).toBe(false);
    expect(isHostedMcpServer({ http: true, localDaemon: true })).toBe(false);
  });
});

describe("commandLineServesStdio", () => {
  test.each([
    [["mcp", "start"], true],
    [["--any-flag", "mcp", "start", "--repo", "/made-up"], true],
    [["mcp", "start", "--http", "--port", "3000"], false],
    [["mcp", "start", "--local-daemon"], false],
    [["mcp", "start", "--with-inspector"], false],
    [["mcp", "start", "--help"], false],
    [["mcp", "status"], false],
    [["cockpit", "start"], false],
  ])("%j: %p", (args, expected) => {
    expect(commandLineServesStdio(["bun", "cli.ts", ...args])).toBe(expected);
  });
});

describe("isPrimeInvocation and needsSharedCommands for prime (mt#7171)", () => {
  test("matches top-level minsky prime and rejects subcommands or other commands", () => {
    expect(isPrimeInvocation(command("prime"))).toBe(true);
    expect(isPrimeInvocation(command("compile"))).toBe(false);
    expect(isPrimeInvocation(command("tasks", "prime"))).toBe(false);
  });

  test("needsSharedCommands skips shared registration for explicit prime invocation", () => {
    expect(needsSharedCommands("prime")).toBe(false);
    expect(needsSharedCommands("compile")).toBe(false);
    expect(needsSharedCommands("tasks")).toBe(true);
    expect(needsSharedCommands(undefined)).toBe(true);
  });
});
