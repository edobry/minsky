/**
 * Tests for the `capacity.plans` shared command (mt#5961). Sign-ins, clock, environment and MCP
 * transports are injected; the sign-ins are made up and read from memory.
 */
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import { PLAN_PROGRAMS, type PlanProgram, type PlanUseRow } from "@minsky/domain/capacity/plan-use";
import { readSignIns, reviewerSignInPath } from "@minsky/domain/capacity/sign-ins";
import {
  CHATGPT_ROUTE,
  CLAUDE_FILE,
  CLAUDE_ROUTE,
  CODEX_FILE,
  MOCK_HOME,
  MOCK_STATE,
  REPORT_FILE,
  REVIEWER_FILE,
  STARTED_AT,
  claudeState,
  codexAuth,
  leaked,
  loginClaims,
  OTHER_LOGIN,
  reviewerSignIn,
  route,
  routesReport,
  signInFiles,
  signInFs,
} from "@minsky/domain/capacity/sign-in-fixtures";
import { subscriptionTokenFilePath } from "../../../../services/reviewer/src/openai-subscription-auth";
import type { McpServerTransport } from "../../../mcp/transport-locality";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import { CAPACITY_PLANS_COMMAND_ID, registerCapacityPlansCommand } from "./capacity-plans";

const UNTRUSTED_CALLER = "untrusted-caller";
const NOW = STARTED_AT + 5 * 3_600_000;

interface Plans {
  readonly kind: string;
  readonly reason?: string;
  readonly programs: readonly PlanUseRow[];
  readonly message: string;
}

function setup(changes: Record<string, unknown> = {}, ...transports: McpServerTransport[]) {
  const fs = signInFs(signInFiles(changes));
  const registry = createSharedCommandRegistry();
  registerCapacityPlansCommand(registry, () => ({
    env: () => ({}),
    transports: () => new Set(transports),
    now: () => NOW,
    agyUsage: async () => {
      throw new Error("unexpected agy invocation");
    },
    signIns: () =>
      readSignIns({ home: MOCK_HOME, stateDir: MOCK_STATE, fs, isRunning: () => true }),
  }));
  const command = registry.getCommand(CAPACITY_PLANS_COMMAND_ID);
  if (command === undefined) throw new Error("capacity.plans not registered");
  const run = async (caller: "cli" | "mcp" = "cli", program?: PlanProgram) =>
    (await command.execute({ program }, { interface: caller })) as Plans;
  return { command, fs, run };
}

describe("capacity.plans registration", () => {
  test("registers under observability as a read that needs no project", () => {
    const { command } = setup();
    expect(command.category).toBe(CommandCategory.OBSERVABILITY);
    expect(command.mutating).toBeUndefined();
    expect(command.requiresSetup).toBe(false);
    expect(classifyTool(CAPACITY_PLANS_COMMAND_ID)).toBe("reads");
  });

  test("takes only the name of a known program", () => {
    const { command } = setup();
    expect(Object.keys(command.parameters)).toEqual(["program"]);
    const schema = command.parameters.program?.schema;
    for (const program of PLAN_PROGRAMS) expect(schema?.safeParse(program).success).toBe(true);
    expect(schema?.safeParse("~/.codex/auth.json").success).toBe(false);
  });

  test("looks for the reviewer's sign-in where the reviewer keeps it", () => {
    expect(reviewerSignInPath(MOCK_HOME)).toBe(subscriptionTokenFilePath({}, MOCK_HOME));
  });
});

describe("capacity.plans execution", () => {
  test("a local call names the plans, as rows and as text", async () => {
    const result = await setup().run();
    expect(result.kind).toBe("plans");
    expect(result.programs).toHaveLength(9);
    expect(result.message).toContain("Codex, app and command line: ChatGPT Pro plan");
    expect(result.message).toContain("PR reviewer, Claude reviews: Claude Ultra plan");
    expect(result.message).toContain("not confirmed by the running program");
  });

  test("a program name narrows the answer", async () => {
    const { programs } = await setup().run("cli", "reviewer");
    expect(programs.map((row) => row.plan)).toEqual(["ChatGPT Pro", "Claude Ultra"]);
  });

  test("the running reviewer's report replaces the caveat", async () => {
    const report = { [REPORT_FILE]: routesReport(CHATGPT_ROUTE, CLAUDE_ROUTE) };
    const { message } = await setup(report).run("cli", "reviewer");
    expect(message).toContain("Reported by the reviewer when it started");
    expect(message).not.toContain("not confirmed");
    expect(message).toContain("(5 hours ago)");
  });

  test("a process that serves HTTP is refused before any file is opened", async () => {
    for (const [caller, transports] of [
      ["cli", ["http"]],
      ["mcp", ["http"]],
      ["mcp", ["http", "stdio"]],
      ["mcp", []],
    ] as const) {
      const { fs, run } = setup({}, ...transports);
      const result = await run(caller);
      expect(result).toMatchObject({ kind: "unknown", reason: UNTRUSTED_CALLER });
      expect(result.programs).toBeUndefined();
      expect(fs.reads).toEqual([]);
    }
  });

  test("a stdio-only MCP process is served", async () => {
    expect((await setup({}, "stdio").run("mcp")).kind).toBe("plans");
  });

  test("no private value is in an answer, whatever the files hold", async () => {
    const { email } = loginClaims();
    const cases = [
      {},
      { [REVIEWER_FILE]: reviewerSignIn(loginClaims(OTHER_LOGIN)) },
      { [CLAUDE_FILE]: claudeState({ planDisplayName: email }), [CODEX_FILE]: codexAuth(email) },
      { [REPORT_FILE]: routesReport(route("anthropic", "plan", email)) },
      { [CODEX_FILE]: JSON.stringify(codexAuth()).slice(0, -9), [REVIEWER_FILE]: `"${email}"` },
    ];
    for (const changes of cases) {
      const text = JSON.stringify(await setup(changes).run());
      expect(text).toContain("PR reviewer");
      expect(leaked(text)).toEqual([]);
    }
  });
});

describe("Grok Build quota on capacity.plans", () => {
  function probe(
    http = false,
    fails = false,
    payAsYouGo: Record<string, unknown> = { mode: "disabled" }
  ) {
    const registry = createSharedCommandRegistry();
    let calls = 0;
    registerCapacityPlansCommand(registry, () => ({
      env: () => ({}),
      transports: () => new Set<McpServerTransport>(http ? ["http"] : ["stdio"]),
      now: () => NOW,
      signIns: async () => {
        throw new Error("unrelated sign-in");
      },
      agyUsage: async () => {
        throw new Error("unrelated provider");
      },
      grokUsage: async () => {
        calls++;
        if (fails) throw new Error("private-marker");
        return JSON.stringify({
          status: "ok",
          plan: "Premium",
          period: "weekly",
          usedPercent: 24,
          resetsAt: new Date(NOW + 3_600_000).toISOString(),
          payAsYouGo,
          partialFailure: null,
          email: "private-marker",
        });
      },
    }));
    const command = registry.getCommand(CAPACITY_PLANS_COMMAND_ID);
    if (!command) throw new Error("missing command");
    return {
      schema: command.parameters.program?.schema,
      run: async () => (await command.execute({ program: "grok" }, { interface: "mcp" })) as Plans,
      calls: () => calls,
    };
  }

  test("reads only Grok when selected and projects its balance into text and structured output", async () => {
    const local = probe();
    expect(local.schema?.safeParse("grok").success).toBe(true);
    const result = await local.run();
    expect(local.calls()).toBe(1);
    expect(result.programs).toHaveLength(1);
    expect(result.programs[0]).toMatchObject({ program: "grok", availability: "headroom" });
    expect(result.message).toContain("76%");
    expect(JSON.stringify(result)).not.toContain("private-marker");
  });

  test.each([
    { usedCents: 0, detail: "$0.00 of $1.00 in pay-as-you-go usage" },
    { usedCents: 51, detail: "$0.51 of $1.00 in pay-as-you-go usage" },
    { usedCents: null, detail: "$1.00 limit, usage unknown" },
  ])("preserves the CLI amount and caveat for $detail", async ({ usedCents, detail }) => {
    const meter = { mode: "limited", usedCents, limitCents: 100 };
    const result = await probe(false, false, meter).run();
    expect(result.programs[0]).toMatchObject({
      payAsYouGo: meter,
      paidUsage: "unverified",
      includedOnly: false,
    });
    expect(result.message).toContain(`Grok CLI reports ${detail}.`);
    expect(result.message).toContain("Usage & Billing may show a different total.");
  });

  test("authorizes before querying and suppresses client diagnostics", async () => {
    const remote = probe(true);
    expect(await remote.run()).toMatchObject({ reason: UNTRUSTED_CALLER });
    expect(remote.calls()).toBe(0);
    const failed = await probe(false, true).run();
    expect(failed.programs[0]).toMatchObject({ program: "grok", availability: "unknown" });
    expect(JSON.stringify(failed)).not.toContain("private-marker");
  });
});

describe("Antigravity quota on capacity.plans", () => {
  const AGY = "antigravity";
  const PRIVATE = "private-marker";
  function probe(
    plan: string | undefined,
    http = false,
    usage?: { exitCode: number; stdout: string }
  ) {
    const fs = signInFs(signInFiles());
    const registry = createSharedCommandRegistry();
    let calls = 0;
    registerCapacityPlansCommand(registry, () => ({
      env: () => ({ MINSKY_ANTIGRAVITY_PLAN: plan }),
      transports: () => new Set<McpServerTransport>(http ? ["http"] : ["stdio"]),
      now: () => NOW,
      signIns: () =>
        readSignIns({ home: MOCK_HOME, stateDir: MOCK_STATE, fs, isRunning: () => false }),
      agyUsage: async () => {
        calls++;
        if (usage) return usage;
        throw new Error(PRIVATE);
      },
    }));
    const command = registry.getCommand(CAPACITY_PLANS_COMMAND_ID);
    if (!command) throw new Error("missing command");
    const run = async (program?: PlanProgram) =>
      (await command.execute({ program }, { interface: "mcp" })) as Plans;
    return { fs, run, calls: () => calls };
  }

  test("only a successful command can report headroom to local callers", async () => {
    const reset = new Date(NOW + 3_600_000).toISOString();
    const buckets = ["weekly", "5h"].map((window) => ({
      id: `gemini-${window}`,
      window,
      remaining_fraction: 0.2,
      reset_time: reset,
    }));
    const stdout = JSON.stringify({
      status: "SUCCESS",
      response: PRIVATE,
      command: { name: "usage", data: { groups: [{ buckets }] } },
    });

    const success = await probe("pro", false, { exitCode: 0, stdout }).run(AGY);
    const failed = await probe("pro", false, { exitCode: 1, stdout }).run(AGY);

    expect(success.programs[0]).toMatchObject({
      availability: "headroom",
      groups: [
        { models: "Gemini", availability: "headroom" },
        { models: "Claude and GPT", availability: "unknown" },
      ],
    });
    expect(success.message).toContain(reset);
    expect(failed.programs[0]).toMatchObject({ availability: "unavailable", groups: [] });
    expect(JSON.stringify([success, failed])).not.toContain(PRIVATE);
  });

  test("a recorded plan appears in the list even if agy cannot start", async () => {
    const { run, calls } = probe("pro");
    const result = await run();

    expect(calls()).toBe(1);
    expect(result.programs).toContainEqual(
      expect.objectContaining({ program: AGY, plan: "Google AI Pro", availability: "unavailable" })
    );
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  });

  test("a dedicated read needs no unrelated sign-ins and never echoes an unrecognized tier", async () => {
    const { run, calls, fs } = probe(PRIVATE);
    const result = await run(AGY);

    expect(calls()).toBe(1);
    expect(result.programs).toHaveLength(1);
    expect(result.programs[0]).toMatchObject({ program: AGY, plan: null });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    expect(fs.reads).toEqual([]);
  });

  test("HTTP, other program filters and an unconfigured overview never run agy", async () => {
    const untrusted = probe("pro", true);
    const other = probe("pro");
    const offline = probe(undefined);

    expect((await untrusted.run(AGY)).reason).toBe(UNTRUSTED_CALLER);
    expect((await other.run("codex")).programs[0]?.program).toBe("codex");
    expect((await offline.run()).kind).toBe("plans");
    expect([untrusted.calls(), other.calls(), offline.calls()]).toEqual([0, 0, 0]);
  });
});
