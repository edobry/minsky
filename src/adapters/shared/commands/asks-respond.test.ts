/** Who an answer is recorded from, and what that name opens (mt#2898). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { waitForBlockingAsk } from "@minsky/domain/ask/blocking-wait";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { evaluateAskRows } from "../../../../.minsky/hooks/ask-verification";
import { createAskWithFormLint, registerAsksCommands } from "./asks";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { sharedCommandRegistry } from "../command-registry";
import type { AnsweredAskSinks } from "./asks-answered-wake";
import type { WakeSignalPayload } from "@minsky/domain/ask/wake-on-respond";
import type { SystemEventInput } from "@minsky/domain/events/emitter";
import {
  agentOfThisShell,
  describeAgentAnswer,
  OPERATOR,
  respondAsCaller,
  resolveAnswerSource,
  respondToAsk,
} from "./asks-respond";

const AGENT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-00000000abcd";
const ordinaryTerminal = () => null;
const agentShell = () => AGENT;

test("asks.respond notifies once with the recorded actor and canonical ID", async () => {
  const repo = new FakeAskRepository();
  const owner = "com.openai.codex:conv:owner";
  const ASK_UUID = "483dbcb0-0000-0000-0000-000000000099";
  const ask = {
    id: ASK_UUID,
    shortId: "ask#7",
    filedByAgentId: owner,
    kind: "direction.decide",
    classifierVersion: "v1",
    requestor: AGENT,
    routingTarget: "operator",
    title: "Choose A or B",
    question: "Which approach should we ship?",
    state: "suspended",
    createdAt: "2026-07-13T18:00:00.000Z",
    metadata: {},
  } as const;
  const database = {
    select: () => ({ from: () => ({ where: async () => [{ id: ask.id }] }) }),
  };
  const container = {
    has: (key: string) => key === "persistence",
    get: () => ({ getDatabaseConnection: async () => database }),
  } as unknown as AppContainerInterface;
  repo.seed(ask);
  const events: SystemEventInput[] = [];
  const wakes: WakeSignalPayload[] = [];
  const answerSinks: AnsweredAskSinks = {
    emitEvent: async (event) => {
      events.push(event);
    },
    buildWakeSink: async () => ({
      emit(signal) {
        wakes.push(signal);
      },
    }),
  };
  const registered = () =>
    sharedCommandRegistry.getAllCommands().filter(({ id }) => id.startsWith("asks."));
  const saved = registered();
  for (const { id } of saved) sharedCommandRegistry.unregisterCommand(id);
  try {
    registerAsksCommands(container, { repo, answerSinks });
    const command = sharedCommandRegistry.getCommand("asks.respond");
    if (!command) throw new Error("asks.respond was not registered");
    const answer = (callerActorId: string) =>
      command.execute(
        { id: ask.shortId, message: "Pick B", callerActorId, responder: "operator" },
        { interface: "mcp" }
      );

    expect(await answer(owner)).toMatchObject({ recorded: false, ask: { state: "suspended" } });
    expect(events).toEqual([]);
    expect(wakes).toEqual([]);

    const source = { responder: AGENT, answeredVia: "mcp" };
    expect(await answer(source.responder)).toMatchObject({
      ask: { id: ASK_UUID, state: "closed", response: source },
      notice: expect.stringContaining(source.responder),
    });
    expect(events).toEqual([
      { eventType: "ask.answered", payload: { askId: ASK_UUID, ...source } },
    ]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      askId: ASK_UUID,
      kind: "ask.answered",
      agentId: owner,
      reviewAuthor: source.responder,
    });
  } finally {
    for (const { id } of registered()) sharedCommandRegistry.unregisterCommand(id);
    for (const command of saved) sharedCommandRegistry.registerCommand(command);
  }
});

describe("resolveAnswerSource", () => {
  test.each([undefined, OPERATOR, "Eugene (principal)", "system:agent-cancelled"])(
    "an answer over MCP is the caller's, whatever name it sends (%p)",
    (requested) => {
      expect(resolveAnswerSource({ interface: "mcp", callerActorId: AGENT, requested })).toEqual({
        responder: AGENT,
        answeredVia: "mcp",
      });
    }
  );

  test.each(["mcp", undefined])("without a caller id it is still not the operator's (%p)", (i) => {
    const { responder } = resolveAnswerSource({ interface: i, requested: OPERATOR });
    expect(responder).toBe("unknown:caller:unidentified");
  });

  test("an ordinary terminal answers as the operator", () => {
    expect(resolveAnswerSource({ interface: "cli", shellAgent: ordinaryTerminal })).toEqual({
      responder: OPERATOR,
      answeredVia: "cli",
    });
  });

  test("a weaker name given in a terminal is kept, not raised to operator", () => {
    const requested = "agent-triage";
    expect(
      resolveAnswerSource({ interface: "cli", requested, shellAgent: ordinaryTerminal }).responder
    ).toBe(requested);
  });

  test("an agent's shell answers as that agent, also when it asks for operator", () => {
    expect(
      resolveAnswerSource({ interface: "cli", requested: OPERATOR, shellAgent: agentShell })
    ).toEqual({ responder: AGENT, answeredVia: "cli" });
  });
});

describe("agentOfThisShell", () => {
  const VARIABLES = [
    "CLAUDE_AGENT_ID",
    "CLAUDECODE",
    "CLAUDE_CODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PROJECT_DIR",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "CURSOR_TRACE_ID",
  ];
  let saved: Array<[string, string | undefined]> = [];
  beforeEach(() => {
    saved = VARIABLES.map((name) => [name, process.env[name]]);
    for (const name of VARIABLES) delete process.env[name];
  });
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test.each([
    ["CLAUDE_CODE_SESSION_ID", "s-1", "com.anthropic.claude-code:conv:s-1"],
    ["CLAUDECODE", "1", "com.anthropic.claude-code:caller:unidentified"],
    ["CODEX_THREAD_ID", "t-1", "com.openai.codex:conv:t-1"],
  ])("%s marks an agent's shell", (name, value, agent) => {
    process.env[name] = value;
    expect(agentOfThisShell()).toBe(agent);
  });

  test("a terminal without them, or a Cursor terminal, is not an agent's", () => {
    expect(agentOfThisShell()).toBeNull();
    process.env.CURSOR_TRACE_ID = "c-1";
    expect(agentOfThisShell()).toBeNull();
  });
});

describe("what an answer opens", () => {
  const WAITER = "8563653b-eaf7-4355-9df9-7a30d8001c22";
  const ASKER = "com.openai.codex:proc:fixture";
  const cockpit = { responder: OPERATOR, answeredVia: "cockpit-local" } as const;
  const overMcp = resolveAnswerSource({
    interface: "mcp",
    callerActorId: AGENT,
    requested: OPERATOR,
  });

  async function waitingAsk() {
    const repo = new FakeAskRepository();
    let time = 0;
    const clock = {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    const { ask } = await createAskWithFormLint(
      repo,
      {
        title: "Isolated choice",
        kind: "authorization.approve",
        question: "Approve this fixture?",
        options: [
          { label: "Proceed", value: "approve" },
          { label: "Stop", value: "decline" },
        ],
        blocking: true,
        waiterId: WAITER,
        callerActorId: ASKER,
      },
      { workspaceRoot: "/__nonexistent_test_dir_for_asks_create__" },
      clock
    );
    return { repo, ask, wait: { repo, ...clock, callerActorId: ASKER } };
  }

  /** The structured approval a guard accepts, stored under the given name. */
  async function approve(
    repo: FakeAskRepository,
    id: string,
    source: typeof cockpit | typeof overMcp
  ) {
    const input = { response: { ...source, payload: { chosen: "approve" } } };
    return repo.respondAndClose(id, input, input);
  }

  test("the merge guard accepts the Cockpit's approval and refuses the same one over MCP", async () => {
    const fromCockpit = await waitingAsk();
    const fromAgent = await waitingAsk();
    const good = await approve(fromCockpit.repo, fromCockpit.ask.id, cockpit);
    const bad = await approve(fromAgent.repo, fromAgent.ask.id, overMcp);
    expect(evaluateAskRows([good], good.id).verdict).toBe("approved");
    expect(evaluateAskRows([bad], bad.id).verdict).toBe("not-approved");
  });

  test("a blocking wait ends on the Cockpit's answer and not on an agent's", async () => {
    const fromCockpit = await waitingAsk();
    const fromAgent = await waitingAsk();
    await approve(fromCockpit.repo, fromCockpit.ask.id, cockpit);
    await respondToAsk(fromAgent.repo, { id: fromAgent.ask.id, message: "approve", ...overMcp });
    expect((await waitForBlockingAsk(fromCockpit.ask.id, WAITER, fromCockpit.wait)).status).toBe(
      "ready"
    );
    expect(await waitForBlockingAsk(fromAgent.ask.id, WAITER, fromAgent.wait)).toMatchObject({
      status: "unarmed",
      reason: "Non-operator response",
    });
  });

  test("an agent is told whose answer was recorded; the operator is not", async () => {
    const { repo, ask } = await waitingAsk();
    const answered = await respondToAsk(repo, { id: ask.id, message: "yes", ...overMcp });
    expect(answered.ask.response).toMatchObject({ responder: AGENT, answeredVia: "mcp" });
    expect(describeAgentAnswer(answered.ask, overMcp)).toContain("not from the operator");
    expect(describeAgentAnswer(answered.ask, cockpit)).toBeUndefined();
  });

  test("the notice says the ask is gone, so nobody waits for the operator (mt#6055)", async () => {
    const { repo, ask } = await waitingAsk();
    const answered = await respondToAsk(repo, { id: ask.id, message: "yes", ...overMcp });
    const notice = describeAgentAnswer(answered.ask, overMcp);
    expect(notice).toContain("the operator can no longer answer it");
    expect(notice).not.toContain("The operator answers in the Cockpit");
  });

  // Updating test expectation: the notice used to say "file a new ask". The command
  // reference says not to file the question again, and the notice now says the same.
  test("the notice says what the command reference says: do not file the question again", async () => {
    const { repo, ask } = await waitingAsk();
    const answered = await respondToAsk(repo, { id: ask.id, message: "yes", ...overMcp });
    const notice = describeAgentAnswer(answered.ask, overMcp);
    expect(notice).toContain("Do not file the question again.");
    expect(notice).toContain("only to report what happened");
    expect(notice).toContain("only when the operator confirms separately");
    expect(notice).not.toContain("file a new ask");
  });
});

describe("an answer without `chat` and `quote` from the chat that filed the ask (mt#6237)", () => {
  const FILED_BY = AGENT;
  const OTHER = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-00000000ffff";

  async function filedAsk(routingTarget: "operator" | "peer" | undefined) {
    const repo = new FakeAskRepository();
    const ask = await repo.create({
      kind: "authorization.approve",
      classifierVersion: "v1",
      requestor: "fixture",
      title: "Isolated choice",
      question: "Approve this fixture?",
      filedByAgentId: FILED_BY,
    });
    const suspended = { ...ask, state: "suspended" as const, routingTarget };
    repo._seedAtState(suspended);
    return { repo, ask: suspended };
  }
  const by = (responder: string, answeredVia: "mcp" | "cli" = "mcp") => ({
    message: "approve",
    responder,
    answeredVia,
  });

  test.each(["operator", undefined] as const)(
    "is refused and stores nothing when the operator has to answer (target %p)",
    async (target) => {
      for (const via of ["mcp", "cli"] as const) {
        const { repo, ask } = await filedAsk(target);
        const result = await respondAsCaller(repo, { id: ask.id, ...by(FILED_BY, via) });
        expect(result).toMatchObject({ recorded: false, refusal: "asker-answers-itself" });
        for (const name of ["`chat`", "`quote`", "`option`", "asks_cancel"]) {
          expect(result.notice).toContain(name);
        }
        const stored = await repo.getById(ask.id);
        expect(stored?.state).toBe("suspended");
        expect(stored?.response).toBeUndefined();
      }
    }
  );

  test("another agent, and the operator himself, answer as before", async () => {
    for (const responder of [OTHER, OPERATOR]) {
      const { repo, ask } = await filedAsk("operator");
      const result = await respondAsCaller(repo, { id: ask.id, ...by(responder) });
      expect(result.recorded).toBeUndefined();
      expect(result.ask).toMatchObject({ state: "closed", response: { responder } });
    }
  });

  test("an ask that goes to somebody else is answered as before", async () => {
    const { repo, ask } = await filedAsk("peer");
    const result = await respondAsCaller(repo, { id: ask.id, ...by(FILED_BY) });
    expect(result.ask.state).toBe("closed");
  });

  test("an ask that is no longer open is an error, as before", async () => {
    const { repo, ask } = await filedAsk("operator");
    repo._seedAtState({ ...ask, state: "cancelled" });
    await expect(respondAsCaller(repo, { id: ask.id, ...by(FILED_BY) })).rejects.toThrow(
      "cancelled"
    );
  });
});
