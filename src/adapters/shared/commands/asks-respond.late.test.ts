/**
 * Late or concurrent typed-word replies against an Ask resolved in Cockpit (mt#6916).
 */
import { describe, expect, test } from "bun:test";
import { blockingWaitDigest, waitForBlockingAsk } from "@minsky/domain/ask/blocking-wait";
import { BLOCKING_WAIT_KEY } from "@minsky/domain/ask/edit";
import { FakeAskRepository, respondAndCloseAsk } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import { fromApp, fromTerminal } from "@minsky/domain/principal-words/fixtures";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";
import { OPERATOR, respondWithTypedWords, type TypedAnswerDeps } from "./asks-respond";

const OWNER = "com.openai.codex:conv:99990000-1111-4222-8333-444444444401";
const CHAT_ID = "99990000-1111-4222-8333-444444444401";
const RECEIPT = "dddd1111-2222-4333-8444-555555555501";
const CONTROL_RECEIPT = "eeee1111-2222-4333-8444-555555555502";
const COCKPIT_NOTE = "Cockpit note stays immutable.";
const OPENING = fromTerminal("Review the synthetic migration plan.", 0);

const QUESTION = {
  kind: "authorization.approve" as const,
  title: "Run synthetic staging cleanup?",
  question: "Approve running the synthetic staging cleanup fixture.",
  options: [
    { label: "Approve", value: "approve" },
    { label: "Decline", value: "decline" },
  ],
};

function secondsAfter(ask: Ask, seconds: number, line: Record<string, unknown>) {
  return {
    ...line,
    timestamp: new Date(Date.parse(ask.createdAt) + seconds * 1000).toISOString(),
  };
}

/** Return a different observation without changing the stored Ask. */
class ScriptedAskRepository extends FakeAskRepository {
  constructor(private readonly observe: (current: Ask) => Ask) {
    super();
  }

  override async getById(id: string) {
    const current = await super.getById(id);
    return current ? this.observe(current) : current;
  }

  stored(id: string) {
    return super.getById(id);
  }
}

async function fileSuspendedAsk(repo: FakeAskRepository, receipt = RECEIPT) {
  const created = await repo.create({
    ...QUESTION,
    classifierVersion: "v1",
    requestor: OWNER,
    filedByAgentId: OWNER,
    routingTarget: "operator",
    blockingWaitDigest: blockingWaitDigest(receipt, QUESTION),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(created.id, state);
  }
  return (await repo.getById(created.id)) as Ask;
}

async function resolveInCockpit(repo: FakeAskRepository, id: string) {
  const { ask } = await respondAndCloseAsk(repo, {
    id,
    responder: OPERATOR,
    answeredVia: "cockpit-local",
    payload: { chosen: "approve" },
    note: COCKPIT_NOTE,
    attentionCost: { transport: "inbox", resolvedIn: "inbox" },
  });
  return ask;
}

function unregisterAsks() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

describe("late typed replies after Cockpit resolution (mt#6916)", () => {
  test("arrival after Cockpit resolution rejects matching and conflicting replies without altering state or emitting a second event", async () => {
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo);
    const digest = blockingWaitDigest(RECEIPT, QUESTION);
    await resolveInCockpit(repo, ask.id);
    // Claim once so the receipt is also consumed.
    const claimed = await waitForBlockingAsk(ask.id, RECEIPT, {
      repo,
      callerActorId: OWNER,
      claim: true,
    });
    expect(claimed.status).toBe("answered");

    let eventCount = 0;
    unregisterAsks();
    registerAsksCommands(undefined, {
      repo,
      answerSinks: {
        emitEvent: async () => {
          eventCount += 1;
        },
        buildWakeSink: async () => ({
          emit: async () => {
            eventCount += 1;
          },
        }),
      },
    });
    const command = sharedCommandRegistry.getCommand("asks.respond");
    if (!command) throw new Error("asks.respond not registered");

    try {
      for (const [quote, option] of [
        ["yes, approve", "approve"],
        ["no, decline", "decline"],
      ] as const) {
        await expect(
          command.execute(
            { id: ask.id, chat: CHAT_ID, quote, option, callerActorId: OWNER },
            { interface: "mcp" }
          )
        ).rejects.toThrow(/closed/i);
      }

      const stored = await repo.getById(ask.id);
      expect(stored?.state).toBe("closed");
      expect(stored?.response).toMatchObject({
        responder: OPERATOR,
        answeredVia: "cockpit-local",
        payload: { chosen: "approve" },
        note: COCKPIT_NOTE,
      });
      expect(stored?.metadata[BLOCKING_WAIT_KEY]).toBeUndefined();
      expect(eventCount).toBe(0);
      // Consumed receipt cannot be recovered.
      expect(
        await waitForBlockingAsk(ask.id, RECEIPT, { repo, callerActorId: OWNER, claim: true })
      ).toMatchObject({ status: "unarmed", approved: false });
      expect(digest.length).toBeGreaterThan(0);
    } finally {
      unregisterAsks();
    }
  });

  test.each([
    ["matching words", "yes, approve", "approve"],
    ["conflicting decline words", "no, decline", "decline"],
    ["ambiguous question words", "wait, can we check first?", "approve"],
  ])(
    "Cockpit resolution during typed lookup (%s) never reports the Ask as open or prompts again",
    async (_label, words, option) => {
      const repo = new FakeAskRepository();
      const ask = await fileSuspendedAsk(repo);
      const replyLine = secondsAfter(ask, 45, fromApp(words, 0));
      let resolved = false;
      const deps: TypedAnswerDeps = {
        readChat: (chat) => {
          if (chat !== CHAT_ID) return null;
          return resolved ? [[OPENING, replyLine]] : [[OPENING]];
        },
        sleep: async () => {
          if (!resolved) {
            resolved = true;
            await resolveInCockpit(repo, ask.id);
          }
        },
        waitMs: 6_000,
        everyMs: 2_000,
      };

      const result = await respondWithTypedWords(
        repo,
        { id: ask.id, chat: CHAT_ID, quote: words, option, recordedBy: OWNER },
        deps
      );

      expect(result).toMatchObject({ recorded: false, refusal: "ask-changed" });
      expect(result.ask.state).toBe("closed");
      expect(result.notice).not.toContain("still open");
      expect(result.notice).not.toContain("ask him once more");
      expect(result.notice).not.toContain("Please have the operator answer");

      const stored = await repo.getById(ask.id);
      expect(stored?.response).toMatchObject({
        responder: OPERATOR,
        answeredVia: "cockpit-local",
        payload: { chosen: "approve" },
        note: COCKPIT_NOTE,
      });
      expect(stored?.metadata[BLOCKING_WAIT_KEY]).toBe(blockingWaitDigest(RECEIPT, QUESTION));
    }
  );

  for (const field of [
    "id",
    "owner",
    "route",
    "receipt",
    "project",
    "parent task",
    "parent workspace",
    "context",
  ] as const) {
    test.each(["yes, approve", "wait, is this approved?"])(
      `a different ${field} after lookup cannot prompt or record an answer (%s)`,
      async (words) => {
        let afterLookup = false;
        const repo = new ScriptedAskRepository((current) => {
          if (!afterLookup) return current;
          const next = { ...current, metadata: { ...current.metadata } };
          if (field === "id") next.id = crypto.randomUUID();
          if (field === "owner") next.filedByAgentId = "another-fixture";
          if (field === "route") next.routingTarget = "reviewer";
          if (field === "project") next.projectId = "other-project";
          if (field === "parent task") next.parentTaskId = "other-task";
          if (field === "parent workspace") next.parentSessionId = "other-workspace";
          if (field === "context") next.contextRefs = [{ kind: "test", ref: "new-target" }];
          if (field === "receipt") {
            next.metadata[BLOCKING_WAIT_KEY] = blockingWaitDigest(CONTROL_RECEIPT, QUESTION);
          }
          return next;
        });
        const ask = await fileSuspendedAsk(repo);
        const reply = secondsAfter(ask, 30, fromApp(words, 0));
        const result = await respondWithTypedWords(
          repo,
          { id: ask.id, chat: CHAT_ID, quote: words, option: "approve", recordedBy: OWNER },
          {
            readChat: () => {
              afterLookup = true;
              return [[OPENING, reply]];
            },
            sleep: async () => {},
            waitMs: 0,
          }
        );
        expect(afterLookup).toBe(true);
        expect((await repo.stored(ask.id))?.response).toBeUndefined();
        expect(result).toMatchObject({ recorded: false, refusal: "ask-changed" });
        expect(result.ask.id).toBe(ask.id);
        expect(result.notice).not.toMatch(/still open|ask him once more|have the operator answer/i);
      }
    );
  }

  test.each([
    ["yes, approve", "approve"],
    ["no, decline", "decline"],
  ])("registered command sends no event or wake on a crossed %s", async (quote, option) => {
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo);
    // A colon makes this synthetic source ineligible for the machine's file reader.
    const chat = "fixture:registered-late";
    const events: unknown[] = [];
    const wakes: unknown[] = [];
    let reply: ReturnType<typeof secondsAfter> | undefined;
    let reads = 0;
    unregisterAsks();
    try {
      registerAsksCommands(undefined, {
        repo,
        typedChat: {
          readChat: (id: string) => {
            if (id !== chat) return null;
            reads += 1;
            return reply ? [[OPENING, reply]] : [[OPENING]];
          },
          sleep: async () => {
            await resolveInCockpit(repo, ask.id);
            reply = secondsAfter(ask, 45, fromApp(quote, 0));
          },
        },
        answerSinks: {
          emitEvent: async (event) => {
            events.push(event);
          },
          buildWakeSink: async () => ({
            emit: async (wake) => {
              wakes.push(wake);
            },
          }),
        },
      });
      const command = sharedCommandRegistry.getCommand("asks.respond");
      if (!command) throw new Error("asks.respond not registered");
      const send = (id: string, words: string, choice: string) =>
        command.execute(
          { id, chat, quote: words, option: choice, callerActorId: OWNER },
          { interface: "mcp" }
        );
      const late = await send(ask.id, quote, option);
      expect(late).toMatchObject({
        recorded: false,
        refusal: "ask-changed",
        ask: {
          id: ask.id,
          state: "closed",
          response: { responder: OPERATOR, answeredVia: "cockpit-local", note: COCKPIT_NOTE },
        },
      });
      expect(reads).toBe(2);
      expect(events).toEqual([]);
      expect(wakes).toEqual([]);

      // The same command and both sinks still deliver a real winning write in the fake repo.
      const control = await fileSuspendedAsk(repo, CONTROL_RECEIPT);
      reply = secondsAfter(control, 45, fromApp("yes, approve", 0));
      expect(await send(control.id, "yes, approve", "approve")).toMatchObject({
        ask: { id: control.id, state: "closed", response: { answeredVia: "chat" } },
      });
      expect(events).toMatchObject([{ eventType: "ask.answered", payload: { askId: control.id } }]);
      expect(wakes).toMatchObject([{ kind: "ask.answered", askId: control.id }]);
    } finally {
      unregisterAsks();
    }
  });

  test("an unreadable Ask state after lookup is never described as open", async () => {
    let failRead = false;
    const repo = new ScriptedAskRepository((current) => {
      if (failRead) throw new Error("synthetic lookup reconciliation error");
      return current;
    });
    const ask = await fileSuspendedAsk(repo);
    const deps: TypedAnswerDeps = {
      readChat: () => {
        failRead = true;
        return [[OPENING]];
      },
      sleep: async () => {},
      waitMs: 0,
      everyMs: 2_000,
    };

    const result = await respondWithTypedWords(
      repo,
      { id: ask.id, chat: CHAT_ID, quote: "yes, approve", option: "approve", recordedBy: OWNER },
      deps
    );

    expect(result).toMatchObject({ recorded: false, refusal: "ask-changed" });
    expect(result.notice).not.toContain("still open");
    expect(result.notice).not.toContain("Please have the operator answer");
  });

  test("a still-open control Ask with valid typed evidence continues to close cleanly", async () => {
    const repo = new FakeAskRepository();
    const control = await fileSuspendedAsk(repo, CONTROL_RECEIPT);
    const replyLine = secondsAfter(control, 30, fromApp("yes, approve", 0));
    const deps: TypedAnswerDeps = {
      readChat: (chat) => (chat === CHAT_ID ? [[OPENING, replyLine]] : null),
      sleep: async () => {},
      waitMs: 0,
      everyMs: 2_000,
    };

    const result = await respondWithTypedWords(
      repo,
      {
        id: control.id,
        chat: CHAT_ID,
        quote: "yes, approve",
        option: "approve",
        recordedBy: OWNER,
      },
      deps
    );

    expect(result.recorded).toBeUndefined();
    expect(result.ask.state).toBe("closed");
    expect(result.ask.response).toMatchObject({
      responder: OPERATOR,
      answeredVia: "chat",
      payload: { chosen: "approve" },
    });
  });
});
