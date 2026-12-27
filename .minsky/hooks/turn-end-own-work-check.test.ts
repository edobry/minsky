// Tests for the Stop check on open work and unfiled questions (mt#4658).
import { describe, expect, test } from "bun:test";
import type { TranscriptLine } from "./transcript";
import {
  decideOwnWork,
  filePushStore,
  lookupOwnWork,
  MAX_PUSHES_ALL_CHATS,
  MAX_STORED_PUSHES,
  readRunning,
  renderPush,
  renderWorstCase,
  run,
  type AskRow,
  type OwnWorkDecision,
  type OwnWorkFacts,
  type OwnWorkLookup,
  type OwnWorkStopInput,
  type PushHistory,
  type PushRecord,
  type PushStore,
  type StoreFs,
  type TaskRow,
} from "./turn-end-own-work-check";

const CHAT = "chat-a";
const NOW = Date.UTC(2026, 11, 22, 6, 37);
const MINUTE = 60_000;
const TASK = "mt#5804";
const TITLE = "Separate choosing an answer from sending it";
const ASK_ID = "87480aca-0000-4000-8000-000000000001";
const ASK_WAIT = `minsky tools asks wait-for-response ${ASK_ID} --waiter-id r-1 --until-answered`;
const PR_WATCH = `minsky session pr checks --task ${TASK}`;
const QUESTION = "May I download the images from Docker Hub?";
const NO_ASK_CLOSING = "The fix is merged.";
const NOTHING_STARTABLE = "nothing-startable";
const REFUSED = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

let useCount = 0;
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * MINUTE).toISOString();

/** A tool call and its result, as two transcript lines. A string is a plain-text result. */
function call(name: string, input: unknown, result: unknown = { success: true }): TranscriptLine[] {
  const id = `toolu_${++useCount}`;
  return [
    {
      type: "assistant",
      timestamp: at(30),
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    },
    {
      type: "user",
      timestamp: at(30),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            content: typeof result === "string" ? result : JSON.stringify(result),
          },
        ],
      },
    },
  ];
}

const say = (text: string): TranscriptLine => ({
  type: "assistant",
  timestamp: at(20),
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const filed = (taskId = TASK, spec = "## Summary"): TranscriptLine[] =>
  call("mcp__minsky__tasks_create", { title: TITLE, spec }, { success: true, taskId });
const STOP = { type: "system", subtype: "stop_hook_summary", timestamp: at(10) } as TranscriptLine;
const FROM_EUGENE = {
  type: "user",
  origin: { kind: "human" },
  timestamp: at(5),
  message: { role: "user", content: "How is it going?" },
} as TranscriptLine;
const FROM_WORKER = {
  type: "user",
  isMeta: true,
  origin: { kind: "peer" },
  timestamp: at(5),
  message: { role: "user", content: "Another Claude session sent a message: done" },
} as TranscriptLine;

/** Earlier turns, a stop, then a turn begun by `opener`. */
const chat = (
  before: TranscriptLine[],
  opener: TranscriptLine = FROM_WORKER,
  turn: TranscriptLine[] = []
): TranscriptLine[] => [...before, STOP, opener, ...turn];

const task = (overrides: Partial<TaskRow> = {}): TaskRow => ({
  id: TASK,
  title: TITLE,
  status: "READY",
  kind: "implementation",
  tags: "[]",
  ...overrides,
});
const ask = (overrides: Partial<AskRow> = {}): AskRow => ({
  id: ASK_ID,
  shortId: "ask#15000",
  title: "Which layout?",
  question: "Which layout do you prefer?",
  taskId: null,
  mine: true,
  ...overrides,
});
const facts = (overrides: Partial<OwnWorkFacts> = {}): OwnWorkFacts => ({
  tasks: [task()],
  openDependencies: {},
  withOpenChildren: [],
  claimedElsewhere: [],
  pullRequests: {},
  openAsks: [],
  ...overrides,
});
const finds =
  (found: OwnWorkFacts): OwnWorkLookup =>
  async () => ({ ok: true, facts: found });

const stopInput = (overrides: Partial<OwnWorkStopInput> = {}): OwnWorkStopInput => ({
  session_id: CHAT,
  cwd: "/repo",
  hook_event_name: "Stop",
  stop_hook_active: false,
  last_assistant_message: NO_ASK_CLOSING,
  background_tasks: [],
  session_crons: [],
  ...overrides,
});

interface Case {
  input?: Partial<OwnWorkStopInput>;
  lines?: TranscriptLine[];
  found?: OwnWorkFacts;
  lookup?: OwnWorkLookup;
  history?: PushHistory;
}

const decide = (c: Case = {}): Promise<OwnWorkDecision> =>
  decideOwnWork({
    input: stopInput(c.input),
    lines: c.lines ?? chat(filed()),
    lookup: c.lookup ?? finds(c.found ?? facts()),
    history: c.history ?? { pushes: [] },
    nowMs: NOW,
  });

const push = (overrides: Partial<PushRecord> = {}): PushRecord => ({
  at: NOW - 60 * MINUTE,
  conversationId: CHAT,
  reasons: ["own-work"],
  taskIds: [],
  ...overrides,
});

describe("open work of its own", () => {
  test("pushes once and names the task when nothing runs in a turn a worker began", async () => {
    const decision = await decide();
    expect(decision.outcome).toBe("push");
    expect(decision.reasons).toEqual(["own-work"]);
    expect(decision.text).toContain(`Start ${TASK} now`);
    expect(decision.text).toContain(TITLE);
  });

  test.each<[string, Case, string]>([
    ["a worker runs", { input: { background_tasks: [{ type: "subagent" }] } }, "running"],
    ["a timer is set", { input: { session_crons: [{ id: "c1" }] } }, "timer"],
    ["the principal began the turn", { lines: chat(filed(), FROM_EUGENE) }, "principal-wrote"],
    [
      "another chat holds the task",
      { found: facts({ claimedElsewhere: [TASK] }) },
      NOTHING_STARTABLE,
    ],
    [
      "a dependency is open",
      { found: facts({ openDependencies: { [TASK]: ["mt#1"] } }) },
      NOTHING_STARTABLE,
    ],
    [
      "the task is BLOCKED",
      { found: facts({ tasks: [task({ status: "BLOCKED" })] }) },
      NOTHING_STARTABLE,
    ],
    [
      "the task is done",
      { found: facts({ tasks: [task({ status: "DONE" })] }) },
      NOTHING_STARTABLE,
    ],
    [
      "only its children can start",
      { found: facts({ withOpenChildren: [TASK] }) },
      NOTHING_STARTABLE,
    ],
    [
      "the task waits for an open ask",
      { found: facts({ openAsks: [ask({ taskId: TASK, mine: false })] }) },
      NOTHING_STARTABLE,
    ],
    [
      "this set was pushed before",
      { history: { pushes: [push({ taskIds: [TASK] })] } },
      "already-pushed",
    ],
  ])("is silent when %s", async (_name, given, reason) => {
    const decision = await decide(given);
    expect(decision.outcome).toBe("silent");
    expect(decision.ownWork).toBe(reason);
  });

  test("is silent in the turn after a push, whatever the state", async () => {
    const decision = await decide({
      input: { stop_hook_active: true, last_assistant_message: QUESTION },
    });
    expect(decision.outcome).toBe("silent");
  });

  test("a message the principal typed while the chat was busy counts as their turn", async () => {
    const typed = {
      type: "attachment",
      timestamp: at(3),
      attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "wait" },
    } as TranscriptLine;
    const decision = await decide({ lines: chat(filed(), FROM_WORKER, [typed]) });
    expect(decision.ownWork).toBe("principal-wrote");
  });

  test("a task filed by another chat is not this chat's", async () => {
    const mention = call("mcp__minsky__tasks_get", { taskId: TASK });
    const asked: string[][] = [];
    const decision = await decide({
      lines: chat(mention),
      lookup: async (request) => {
        asked.push(request.taskIds);
        return { ok: true, facts: facts({ tasks: [] }) };
      },
    });
    expect(asked).toEqual([[]]);
    expect(decision.outcome).toBe("silent");
  });

  test("the members of a work package this chat holds count as its own", async () => {
    const decision = await decide({ lines: chat([say("Ready.")]) });
    expect(decision.outcome).toBe("push");
  });

  test.each([
    ["alone", NO_ASK_CLOSING],
    ["with a question whose ask is open", QUESTION],
  ])("a missing list of running work is reported, not guessed: %s", async (_name, closing) => {
    const decision = await decide({
      input: { background_tasks: undefined, last_assistant_message: closing },
      found: facts({ openAsks: [ask()] }),
    });
    expect(decision.outcome).toBe("could-not-look");
    expect(decision.ownWork).toBe("no-running-list");
  });

  test("tasks left over from an earlier push are pushed again once the set changed", async () => {
    const ids = ["mt#1", "mt#2", "mt#3", "mt#4", "mt#5"];
    const decision = await decide({
      lines: chat(ids.flatMap((id) => filed(id))),
      found: facts({ tasks: ids.map((id, i) => task({ id, status: i < 3 ? "DONE" : "TODO" })) }),
      history: { pushes: [push({ taskIds: ids })] },
    });
    expect(decision.outcome).toBe("push");
    expect(decision.tasks.map((t) => t.id).sort()).toEqual(["mt#4", "mt#5"]);
  });

  test.each([REFUSED, "Tool execution failed: Task must reach READY first"])(
    "a call that failed gives the chat no task: %s",
    async (result) => {
      const asked: string[][] = [];
      await decide({
        lines: chat(call("mcp__minsky__session_start", { task: TASK }, result)),
        lookup: async (request) => {
          asked.push(request.taskIds);
          return { ok: true, facts: facts({ tasks: [] }) };
        },
      });
      expect(asked).toEqual([[]]);
    }
  );
});

describe("waits that do no work", () => {
  const waiting = { background_tasks: [{ type: "shell", status: "running", command: ASK_WAIT }] };
  const other = task({ id: "mt#5833", title: "Show whole memory names on a phone" });
  const forAsk = ask({ taskId: TASK });

  test("waits for an ask and owns nothing else: silent", async () => {
    const decision = await decide({ input: waiting, found: facts({ openAsks: [forAsk] }) });
    expect(decision.outcome).toBe("silent");
    expect(decision.leftOut).toEqual({ [TASK]: "open-ask" });
  });

  test("waits for an ask and owns another startable task: push that names only the other", async () => {
    const decision = await decide({
      input: waiting,
      lines: chat([...filed(), ...filed(other.id)]),
      found: facts({ tasks: [task(), other], openAsks: [forAsk] }),
    });
    expect(decision.outcome).toBe("push");
    expect(decision.tasks.map((t) => t.id)).toEqual([other.id]);
  });

  test("a watch on one pull request keeps only its own task busy", async () => {
    const command = `minsky session pr wait-for-review --task '${TASK}' --timeout-seconds 1500 --json 2>/dev/null | jq -c '{state: (.a | tostring)}'`;
    const watching = { background_tasks: [{ type: "shell", command }] };
    const alone = await decide({ input: watching });
    expect(alone.leftOut).toEqual({ [TASK]: "watched" });
    const both = await decide({
      input: watching,
      lines: chat([...filed(), ...filed(other.id)]),
      found: facts({ tasks: [task(), other] }),
    });
    expect(both.tasks.map((t) => t.id)).toEqual([other.id]);
  });

  test.each([
    ["a wait followed by more", `${ASK_WAIT}; bun run build`],
    ["a wait with more on the next line", `${ASK_WAIT}\nbun run build`],
    ["a watch with more on the next line", `${PR_WATCH}\nbun run build`],
    ["a watch with a fallback", `${PR_WATCH} || bun run fix`],
    ["a watch piped into a script", `${PR_WATCH} | xargs ./deploy.sh`],
    ["a watch that runs a command inside", `${PR_WATCH} --since "$(bun run build)"`],
    ["a home-made loop", "while sleep 20; do curl -s localhost:3737/api/asks/1; done"],
    ["an unknown command", "bun test ./src/a.test.ts"],
  ])("counts %s as work", (_name, command) => {
    expect(readRunning([{ type: "shell", command }])).toEqual({
      work: 1,
      awaitedAskIds: [],
      watchedTaskIds: [],
    });
  });
});

describe("the chat's own words only keep it silent", () => {
  test.each([
    ["says what the task waits for", [...filed(), say(`${TASK} waits for the new server.`)]],
    [
      "gave the task to another chat",
      [
        ...filed(),
        ...call("SendMessage", { to: "local_1", message: `Please take ${TASK}.` }, "sent"),
      ],
    ],
    ["filed it as backlog", filed(TASK, "## Summary\n\nBacklog. Try a smaller setup.")],
    [
      "parked it in its spec",
      [
        ...filed(),
        ...call("mcp__minsky__tasks_spec_patch", {
          taskId: TASK,
          content: "**Do not build it now.**",
        }),
      ],
    ],
    ["says that everything is paused", [...filed(), say("The benchmarks are still paused.")]],
  ])("is silent when the chat %s", async (_name, before) => {
    expect((await decide({ lines: chat(before) })).outcome).toBe("silent");
  });

  test("a task that is only mentioned stays startable", async () => {
    const decision = await decide({ lines: chat([...filed(), say(`${TASK} is filed.`)]) });
    expect(decision.outcome).toBe("push");
  });

  test("what it said no longer counts once it takes the task up again", async () => {
    const again = call("mcp__minsky__session_start", { task: TASK });
    const before = [...filed(), say(`${TASK} waits for the new server.`), ...again];
    expect((await decide({ lines: chat(before) })).outcome).toBe("push");
  });

  test("with one task left, a closing question is taken to be about it", async () => {
    const decision = await decide({
      input: { last_assistant_message: "Which design do you prefer?" },
    });
    expect(decision.ownWork).toBe("only-task-waits");
    expect(decision.reasons).toEqual(["question"]);
  });
});

describe("a question without an ask", () => {
  const wrapUp = (question: string): TranscriptLine[] =>
    call("mcp__ccd_turn__wrap_up", { ask: question, recap: "Two cases passed." }, "ok");
  const nothingOwned = facts({ tasks: [] });

  test("wrap_up with a question and no ask: push", async () => {
    const decision = await decide({
      lines: chat([], FROM_WORKER, wrapUp(QUESTION)),
      found: nothingOwned,
    });
    expect(decision.outcome).toBe("push");
    expect(decision.text).toContain("File an ask now");
    expect(decision.text).not.toContain("closing message");
  });

  test("asks for the whole question in the message too when the principal wrote", async () => {
    const decision = await decide({
      lines: chat([], FROM_EUGENE, wrapUp(QUESTION)),
      found: nothingOwned,
    });
    expect(decision.text).toContain("put the whole question into the closing message");
  });

  test.each<[string, string, OwnWorkFacts, string]>([
    [
      "with an open ask of this chat",
      QUESTION,
      facts({ tasks: [], openAsks: [ask()] }),
      "open-ask",
    ],
    ["that names its ask", `${QUESTION} It is ask#15000.`, nothingOwned, "ask-cited"],
    [
      "that only offers bookkeeping",
      "Should I file a task for it?",
      nothingOwned,
      "bookkeeping-offer",
    ],
    [
      "that is only announced",
      "You don't need to do anything. Later I'll ask: which one?",
      nothingOwned,
      "announced-for-later",
    ],
    ["that is none", "See [the page](https://example.com/?a=1).", nothingOwned, "no-question"],
  ])("a question %s: silent", async (_name, closing, found, reason) => {
    const decision = await decide({
      input: { last_assistant_message: closing },
      lines: chat([]),
      found,
    });
    expect(decision.outcome).toBe("silent");
    expect(decision.asked).toBe(reason);
  });

  test("an ask that could not be filed does not count as filed", async () => {
    const attempt = call("mcp__minsky__asks_create", { title: "Images" }, REFUSED);
    const decision = await decide({
      input: { last_assistant_message: QUESTION },
      lines: chat([], FROM_WORKER, attempt),
      found: nothingOwned,
    });
    expect(decision.asked).toBe("fired");
  });

  test("two short questions are not taken for the same one", async () => {
    const decision = await decide({
      input: { last_assistant_message: "Go?" },
      lines: chat([]),
      found: nothingOwned,
      history: { pushes: [push({ reasons: ["question"], question: QUESTION })] },
    });
    expect(decision.asked).toBe("fired");
  });

  test("the same question is not pushed twice", async () => {
    const decision = await decide({
      input: { last_assistant_message: QUESTION },
      lines: chat([]),
      found: nothingOwned,
      history: { pushes: [push({ reasons: ["question"], question: `${QUESTION} Yes or no?` })] },
    });
    expect(decision.asked).toBe("already-pushed");
  });
});

describe("limits", () => {
  const many = (count: number, overrides: Partial<PushRecord> = {}): PushRecord[] =>
    Array.from({ length: count }, (_, i) => push({ at: NOW - (i + 1) * MINUTE, ...overrides }));

  test("a second push for the same reason names the time of the first", async () => {
    const decision = await decide({ history: { pushes: [push({ taskIds: ["mt#1"] })] } });
    expect(decision.outcome).toBe("push");
    expect(decision.text).toMatch(/Asked before at \d{2}:\d{2}/);
  });

  test("holds back the fourth push in a chat and says why", async () => {
    const decision = await decide({ history: { pushes: many(3) } });
    expect(decision).toMatchObject({ outcome: "held", detail: "limit-per-chat" });
  });

  test("questions leave one push of three for open work", async () => {
    const history = { pushes: many(2, { reasons: ["question"], question: "Other?" }) };
    const question = await decide({
      input: { last_assistant_message: QUESTION },
      lines: chat([]),
      found: facts({ tasks: [] }),
      history,
    });
    expect(question.outcome).toBe("held");
    expect((await decide({ history })).outcome).toBe("push");
  });

  test("holds back when all chats together reached their limit", async () => {
    const pushes = many(MAX_PUSHES_ALL_CHATS, { conversationId: "chat-b" });
    expect((await decide({ history: { pushes } })).detail).toBe("limit-all-chats");
    // The principal wrote after those pushes, in any chat: a new count begins.
    const history = { pushes, lastPrincipalMs: NOW - MINUTE / 2 };
    expect((await decide({ history })).outcome).toBe("push");
  });

  test("pushes older than twelve hours no longer count", async () => {
    const pushes = many(3, { at: NOW - 13 * 60 * MINUTE });
    expect((await decide({ history: { pushes } })).outcome).toBe("push");
  });
});

describe("the lookup", () => {
  const request = { conversationId: CHAT, taskIds: [], wantsPackages: false, filedAskIds: [] };

  test("a failed lookup is never a push", async () => {
    const decision = await decide({ lookup: async () => ({ ok: false, error: "no database" }) });
    expect(decision).toMatchObject({ outcome: "could-not-look", detail: "no database" });
  });

  test("gives up after its deadline", async () => {
    const result = await lookupOwnWork(request, () => new Promise(() => {}), 5);
    expect(result).toEqual({ ok: false, error: "lookup took longer than 5 ms" });
  });

  test("turns a thrown error into a value", async () => {
    const result = await lookupOwnWork(request, async () => {
      throw new Error("connection refused");
    });
    expect(result).toEqual({ ok: false, error: "connection refused" });
  });
});

describe("the text", () => {
  test("names at most three tasks and stays within 80 words", () => {
    const tasks = [1, 2, 3, 4].map((n) => task({ id: `mt#${n}` }));
    const text = renderPush({ tasks, principalWrote: false, firstPushMs: NOW });
    expect(text.match(/^- mt#/gm)).toHaveLength(3);
    for (const rendered of [text, renderWorstCase()])
      expect(rendered.split(/\s+/).length).toBeLessThanOrEqual(80);
  });
});

describe("run", () => {
  const memoryStore = (history: PushHistory = { pushes: [] }): PushStore => ({
    read: () => history,
    add: (added) => void history.pushes.push(added),
    notePrincipal: (ms) => void (history.lastPrincipalMs = ms),
  });
  const setup = (store = memoryStore()) => {
    const logged: Array<Record<string, unknown>> = [];
    const deps = {
      store,
      lookup: finds(facts()),
      pushEnabled: true,
      entrypoint: "claude-desktop",
      nowMs: NOW,
      logEvaluation: (record: Record<string, unknown>) => void logged.push(record),
    };
    return { deps, logged, store };
  };
  const ctx = { transcriptLines: chat(filed()) };

  test("gives the push, stores it and logs the reason", async () => {
    const { deps, logged, store } = setup();
    const outcome = await run(stopInput(), ctx, deps);
    expect(outcome?.additionalContext).toContain(TASK);
    expect(store.read().pushes).toHaveLength(1);
    expect(logged[0]).toMatchObject({ outcome: "push", pushed: true, reasons: ["own-work"] });
  });

  test("switched to log only, it logs the same decision and gives nothing", async () => {
    const { deps, logged } = setup();
    const outcome = await run(stopInput(), ctx, { ...deps, pushEnabled: false });
    expect(outcome?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({ outcome: "push", pushed: false });
  });

  test("logs the names and lengths of the Stop input, not its contents", async () => {
    const { deps, logged } = setup();
    const running = [{ type: "shell", command: "echo private" }];
    await run(stopInput({ background_tasks: running }), ctx, deps);
    expect(logged[0]?.["stopInput"]).toMatchObject({ backgroundTasks: 1, sessionCrons: 0 });
    expect(JSON.stringify(logged)).not.toContain("private");
  });

  test.each([
    [
      "the store cannot be read",
      {
        read: () => {
          throw new Error("EACCES");
        },
      },
    ],
    [
      "the store cannot be written",
      {
        add: () => {
          throw new Error("EROFS");
        },
      },
    ],
  ])("does not push when %s", async (_name, broken) => {
    const { deps, logged } = setup({ ...memoryStore(), ...broken });
    const outcome = await run(stopInput(), ctx, deps);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({ outcome: "could-not-look", pushed: false });
  });

  test("an unreadable transcript is logged as such", async () => {
    const { deps, logged } = setup();
    await run(stopInput({ last_assistant_message: QUESTION }), { transcriptLines: [] }, deps);
    expect(logged[0]).toMatchObject({ outcome: "could-not-look", detail: "no transcript" });
  });

  test.each([
    ["a worker", stopInput({ agent_id: "a1" }), "claude-desktop"],
    ["a run without a person", stopInput(), "sdk-cli"],
  ])("leaves %s alone", async (_name, input, entrypoint) => {
    const { deps, logged } = setup();
    expect(await run(input, ctx, { ...deps, entrypoint })).toBeNull();
    expect(logged).toEqual([]);
  });
});

describe("the push store", () => {
  const memoryFs = (): StoreFs => {
    const files = new Map<string, string>();
    return {
      readFileSync: (path) => {
        const content = files.get(path);
        if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return content;
      },
      appendFileSync: (path, data) => void files.set(path, (files.get(path) ?? "") + data),
      writeFileSync: (path, data) => void files.set(path, data),
      mkdirSync: () => undefined,
    };
  };

  test("keeps pushes and the principal's latest message, and starts empty", () => {
    const store = filePushStore(true, "/store", memoryFs());
    expect(store.read()).toEqual({ pushes: [] });
    store.add(push());
    store.notePrincipal(NOW);
    expect(store.read()).toMatchObject({ pushes: [push()], lastPrincipalMs: NOW });
  });

  test("what was only logged does not count once pushes are given", () => {
    const fs = memoryFs();
    filePushStore(false, "/store", fs).add(push());
    expect(filePushStore(false, "/store", fs).read().pushes).toHaveLength(1);
    expect(filePushStore(true, "/store", fs).read().pushes).toHaveLength(0);
  });

  test("drops the older half when it has grown long", () => {
    const store = filePushStore(true, "/store", memoryFs());
    for (let i = 0; i <= MAX_STORED_PUSHES; i++) store.add(push({ at: i }));
    const kept = store.read().pushes;
    expect(kept).toHaveLength(MAX_STORED_PUSHES / 2);
    expect(kept.at(-1)?.at).toBe(MAX_STORED_PUSHES);
  });

  test("skips a line that a crash cut off, and throws when the file cannot be read", () => {
    const fs = memoryFs();
    const store = filePushStore(true, "/store", fs);
    fs.appendFileSync("/store/pushes.jsonl", '{"at":1,"conv\n');
    store.add(push());
    expect(store.read().pushes).toHaveLength(1);
    const denied = {
      ...fs,
      readFileSync: () => {
        throw new Error("EACCES");
      },
    };
    expect(() => filePushStore(true, "/store", denied).read()).toThrow("EACCES");
  });
});
