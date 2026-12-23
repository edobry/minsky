/**
 * Draft pull requests need a stated reason (mt#5793).
 *
 * The reviewer skips drafts, so a draft sits unreviewed. `draft: true` is
 * refused unless `draftReason` says why the user asked for one, and the reason is
 * written into the PR body. The CLI and MCP both reach the same check.
 */
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import {
  createSessionPrCreateCommand,
  executeSessionPrCreate,
  type SessionPrCreateParams,
} from "./pr-create-command";
import { sessionPrCreate } from "@minsky/domain/session/commands/pr-create-subcommand";
import { sessionPr } from "@minsky/domain/session/commands/pr-command";
import { sessionPrImpl } from "@minsky/domain/session/session-pr-operations";
import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { ParameterProcessor } from "../../bridges/cli/parameter-processor";
import { normalizeCliParameters } from "../../bridges/parameter-mapper";
import type { CommandExecutionContext } from "../../command-registry";
import type { SessionCommandDependencies } from "./types";

type CreatePr = typeof sessionPrCreate;

const SESSION_ID = "draft-test-session";
const BODY = "## Summary\n\nSome change.";
const PR_URL = "https://github.com/edobry/minsky/pull/1";

const mcpContext = { interface: "mcp" } as CommandExecutionContext;

/** Records every member the command reaches for on the session provider. */
function untouchableDeps() {
  const touched: string[] = [];
  const sessionProvider = new Proxy(
    {},
    {
      get: (_target, property) => {
        touched.push(String(property));
        return async () => null;
      },
    }
  );
  return {
    touched,
    deps: { sessionProvider } as unknown as SessionCommandDependencies,
  };
}

function baseParams(extra: Record<string, unknown>): SessionPrCreateParams {
  return {
    sessionId: SESSION_ID,
    title: "Add a thing",
    type: "feat",
    body: BODY,
    noStatusUpdate: true,
    ...extra,
  } as unknown as SessionPrCreateParams;
}

/**
 * Run the real command, domain subcommand, `sessionPr` and `sessionPrImpl`,
 * with fakes only at the session store, git, the pre-PR update and the
 * repository backend. Returns what the backend was asked to create.
 */
async function createThroughAllLayers(extra: Record<string, unknown>) {
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: SESSION_ID,
        repoName: "edobry/minsky",
        repoUrl: "https://github.com/edobry/minsky.git",
        backendType: "github",
        createdAt: new Date(0).toISOString(),
      },
    ],
    sessionWorkdir: "/mock/sessions/draft-test-session",
  });
  const gitService = new FakeGitService();
  const sent: Array<{ draft?: boolean; body?: string }> = [];

  const createPr: CreatePr = (params, deps, options) =>
    sessionPrCreate(
      params,
      {
        ...deps,
        // The draft check asks for a backend and compares its class name.
        createRepositoryBackend: (async () => new (class GitHubBackend {})()) as never,
        sessionPr: (prParams, prDeps, prOptions) =>
          sessionPr(
            prParams,
            {
              ...prDeps,
              gitService,
              sessionPrImpl: (implParams, implDeps, implOptions) =>
                sessionPrImpl(
                  implParams,
                  {
                    ...implDeps,
                    gitService,
                    updateSession: (async () => undefined) as never,
                    createRepositoryBackend: (async () => ({
                      pr: {
                        create: async (options: { draft?: boolean; body?: string }) => {
                          sent.push({ draft: options.draft, body: options.body });
                          return { number: 1, url: PR_URL };
                        },
                      },
                    })) as never,
                  },
                  implOptions
                ),
            },
            prOptions
          ),
      },
      options
    );

  const result = await executeSessionPrCreate(
    { sessionProvider } as unknown as SessionCommandDependencies,
    baseParams(extra),
    mcpContext,
    createPr
  );
  return { sent, result };
}

describe("draft pull requests need a reason (mt#5793)", () => {
  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ["draft with no reason", { draft: true }, /reviewer skips drafts/],
    ["draft with a blank reason", { draft: true, draftReason: "   " }, /reviewer skips drafts/],
    ["a reason without draft", { draftReason: "The user asked" }, /without `draft: true`/],
  ];

  for (const [name, extra, message] of refusals) {
    test(`refuses ${name} before anything is called`, async () => {
      const { touched, deps } = untouchableDeps();
      const created: unknown[] = [];
      const createPr = (async (params: unknown) => {
        created.push(params);
        return {};
      }) as unknown as CreatePr;

      await expect(
        executeSessionPrCreate(deps, baseParams(extra), mcpContext, createPr)
      ).rejects.toThrow(message);
      expect(created).toEqual([]);
      expect(touched).toEqual([]);
    });
  }

  test("a draft with a reason is created as a draft and records the reason", async () => {
    const { sent, result } = await createThroughAllLayers({
      draft: true,
      draftReason: "  The user asked for a draft\nto read the diff first ",
    });

    const expected = `${BODY}\n\nDraft requested: The user asked for a draft to read the diff first`;
    expect(sent).toEqual([{ draft: true, body: expected }]);
    expect(result.body).toBe(expected);
  });

  test("a normal request is not a draft and its body is unchanged", async () => {
    const { sent } = await createThroughAllLayers({});

    expect(sent).toEqual([{ draft: false, body: BODY }]);
  });
});

describe("the CLI handler refuses the same way (mt#5793)", () => {
  /** Parse argv into command params the way the CLI bridge does. */
  async function runCli(argv: string[]) {
    const { touched, deps } = untouchableDeps();
    const definition = createSessionPrCreateCommand(async () => deps);
    const command = new Command("create");
    const processor = new ParameterProcessor();
    processor.setupCommandParameters(command, definition as never, {});
    command.parseOptions([
      "--session-id",
      SESSION_ID,
      "--title",
      "Add a thing",
      "--type",
      "feat",
      "--body",
      BODY,
      ...argv,
    ]);
    const raw = processor.extractRawParameters(
      definition.parameters,
      command.opts(),
      [],
      definition as never,
      {}
    );
    const params = normalizeCliParameters(definition.parameters, raw) as SessionPrCreateParams;
    const run = definition.execute(params, { interface: "cli" } as CommandExecutionContext);
    return { run, touched };
  }

  test("--draft alone is refused before anything is called", async () => {
    const { run, touched } = await runCli(["--draft"]);

    await expect(run).rejects.toThrow(/reviewer skips drafts/);
    expect(touched).toEqual([]);
  });

  test("--draft-reason without --draft is refused before anything is called", async () => {
    const { run, touched } = await runCli(["--draft-reason", "The user asked"]);

    await expect(run).rejects.toThrow(/without `draft: true`/);
    expect(touched).toEqual([]);
  });
});

describe("what comes next (mt#6160)", () => {
  const answer = (extra: Record<string, unknown>) =>
    executeSessionPrCreate(
      { sessionProvider: new FakeSessionProvider() } as unknown as SessionCommandDependencies,
      baseParams(extra),
      mcpContext,
      (async () => ({ url: PR_URL })) as unknown as CreatePr
    );

  test("the answer says to drive the pull request to approval", async () => {
    const { next } = await answer({});
    expect(String(next)).toContain("approval");
    expect(String(next).length).toBeLessThanOrEqual(200);
  });

  test("a draft carries no such sentence, the reviewer skips drafts", async () => {
    expect(await answer({ draft: true, draftReason: "asked for" })).not.toHaveProperty("next");
  });
});
