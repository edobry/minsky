// Tests for the Stop check on an open ask without a running wait (mt#6323).
import { describe, expect, test } from "bun:test";
import { blockingWaitDigest } from "../../packages/domain/src/ask/blocking-wait";
import type { TranscriptLine } from "./transcript";
import {
  ACTED_ON_KINDS,
  decideUnwaitedAsks,
  fileHoldStore,
  GUARD_NAME,
  lookupUnwaitedAsks,
  MAX_HOLDS_PER_ASK,
  MAX_NAMED_ASKS,
  MAX_STORED_HOLDS,
  readHandedReceipts,
  renderWorstCase,
  run,
  toAskRow,
  waitedAskTargets,
  type AskRow,
  type HoldRecord,
  type HoldStore,
  type StoreFs,
  type UnwaitedAskLookup,
  type UnwaitedAskRequest,
  type UnwaitedAskStopInput,
} from "./turn-end-unwaited-ask-check";

const CHAT = "11111111-1111-4111-8111-111111111111";
const OTHER_CHAT = "22222222-2222-4222-8222-222222222222";
const NOW = Date.UTC(2026, 11, 24, 2, 57);
const MINUTE = 60_000;
const ASK_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const WAITER = "bbbbbbbb-0000-4000-8000-000000000001";
const SHORT_ID = "ask#90001";
const TITLE = "Remove the scratch folders";
const WAIT = `minsky tools asks wait-for-response ${ASK_ID} --waiter-id ${WAITER} --until-answered`;
const CREATE_TOOL = "mcp__minsky__asks_create";
const APPROVE = "authorization.approve";
const CANNOT_CLAIM = "cannot be claimed";

let useCount = 0;

/** A tool call and its result, as two transcript lines. */
function call(name: string, input: unknown, result: unknown): TranscriptLine[] {
  const id = `toolu_${++useCount}`;
  return [
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(result) }],
      },
    },
  ];
}

const filedWithReceipt = (askId = ASK_ID, waiterId = WAITER): TranscriptLine[] =>
  call(
    CREATE_TOOL,
    { kind: APPROVE, title: TITLE },
    {
      success: true,
      id: askId,
      waiterId,
      waitCommand: `minsky tools asks wait-for-response ${askId} --waiter-id ${waiterId} --until-answered`,
    }
  );

const ask = (over: Partial<AskRow> = {}): AskRow => ({
  id: ASK_ID,
  shortId: SHORT_ID,
  kind: APPROVE,
  title: TITLE,
  state: "suspended",
  routingTarget: "operator",
  filedByAgentId: `com.anthropic.claude-code:conv:${CHAT}`,
  createdAt: "2026-12-24T02:56:33.000Z",
  receiptUsable: true,
  ...over,
});

const found =
  (...asks: AskRow[]): UnwaitedAskLookup =>
  async () => ({ ok: true, asks });

const stopInput = (over: Partial<UnwaitedAskStopInput> = {}): UnwaitedAskStopInput =>
  ({
    session_id: CHAT,
    transcript_path: "/nonexistent/unwaited-ask.jsonl",
    cwd: "/nonexistent",
    hook_event_name: "Stop",
    background_tasks: [],
    ...over,
  }) as UnwaitedAskStopInput;

const running = (...commands: string[]): unknown[] =>
  commands.map((command, index) => ({ id: `bg-${index}`, command }));

const decide = (
  over: {
    input?: UnwaitedAskStopInput;
    lines?: TranscriptLine[];
    lookup?: UnwaitedAskLookup;
    holds?: HoldRecord[];
  } = {}
) =>
  decideUnwaitedAsks({
    input: over.input ?? stopInput(),
    lines: over.lines ?? filedWithReceipt(),
    lookup: over.lookup ?? found(ask()),
    holds: over.holds ?? [],
    nowMs: NOW,
  });

function memoryStore(initial: HoldRecord[] = []): HoldStore & { holds: HoldRecord[] } {
  const holds = [...initial];
  return { holds, read: () => [...holds], add: (hold) => void holds.push(hold) };
}

function runWith(
  over: {
    input?: UnwaitedAskStopInput;
    lines?: TranscriptLine[];
    lookup?: UnwaitedAskLookup;
    store?: HoldStore;
    holdEnabled?: boolean;
    entrypoint?: string;
  } = {}
) {
  const logged: Record<string, unknown>[] = [];
  const store = over.store ?? memoryStore();
  const outcome = run(
    over.input ?? stopInput(),
    { transcriptLines: over.lines ?? filedWithReceipt() },
    {
      lookup: over.lookup ?? found(ask()),
      store,
      holdEnabled: over.holdEnabled ?? true,
      entrypoint: over.entrypoint ?? "claude-desktop",
      nowMs: NOW,
      logEvaluation: (record) => void logged.push(record),
    }
  );
  return { outcome, logged, store };
}

describe("AT1: one open ask of its own", () => {
  test("no wait running: one hold that names the ask and the command", async () => {
    const decision = await decide();
    expect(decision.outcome).toBe("hold");
    expect(decision.asks.map((named) => named.id)).toEqual([ASK_ID]);
    expect(decision.text).toContain(`[${GUARD_NAME}]`);
    expect(decision.text).toContain(SHORT_ID);
    expect(decision.text).toContain(WAIT);
    expect(decision.text).toContain("run_in_background: true");
  });

  test("the wait is running: silent", async () => {
    const decision = await decide({ input: stopInput({ background_tasks: running(WAIT) }) });
    expect(decision).toMatchObject({ outcome: "silent", detail: "all-waited" });
  });

  test("a wait named by short id, by id prefix, or inside a loop counts as running", async () => {
    const forms = [
      `minsky tools asks wait-for-response '${SHORT_ID}' --waiter-id ${WAITER} --until-answered`,
      `minsky tools asks wait-for-response ${ASK_ID.slice(0, 8)} --timeout-seconds 1800`,
      `cd /repo && until minsky asks wait-for-response ${ASK_ID} --timeout-seconds 1800; do sleep 5; done`,
      // Options before the id: the id is found wherever it stands among the arguments.
      `minsky tools asks wait-for-response --waiter-id ${WAITER} ${ASK_ID} --until-answered`,
      `minsky tools asks wait-for-response --timeout-seconds 1800 "${SHORT_ID}"`,
    ];
    for (const command of forms) {
      const decision = await decide({ input: stopInput({ background_tasks: running(command) }) });
      expect(decision.outcome).toBe("silent");
    }
  });

  test("the receipt of one ask is not taken for the id of another", async () => {
    // A wait for another ask whose receipt happens to equal this ask's id.
    const other = "cccccccc-0000-4000-8000-000000000009";
    const command = `minsky tools asks wait-for-response --waiter-id ${ASK_ID} ${other} --until-answered`;
    const decision = await decide({ input: stopInput({ background_tasks: running(command) }) });
    expect(decision.outcome).toBe("hold");
  });

  test("an entry whose status is not running does not count as a wait", async () => {
    const entry = (status?: string) => [{ id: "bg-0", type: "shell", status, command: WAIT }];
    for (const status of ["completed", "failed", "killed"]) {
      const decision = await decide({ input: stopInput({ background_tasks: entry(status) }) });
      expect(decision.outcome).toBe("hold");
    }
    for (const status of ["running", undefined]) {
      const decision = await decide({ input: stopInput({ background_tasks: entry(status) }) });
      expect(decision.outcome).toBe("silent");
    }
  });

  test("a wait for another ask, or other work, does not count", async () => {
    const otherWait = WAIT.replace(ASK_ID, "cccccccc-0000-4000-8000-000000000009");
    const decision = await decide({
      input: stopInput({ background_tasks: running(otherWait, "bun test ./src") }),
    });
    expect(decision.outcome).toBe("hold");
  });

  test("the guard gives the text to the chat and logs the hold with the ask's id", async () => {
    const { outcome, logged, store } = runWith();
    const result = await outcome;
    expect(result?.additionalContext).toContain(WAIT);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ outcome: "hold", held: true, askIds: [SHORT_ID] });
    expect(result?.calibration).toMatchObject({ askUuids: [ASK_ID] });
    expect((store as ReturnType<typeof memoryStore>).holds).toEqual([
      { at: NOW, conversationId: CHAT, askIds: [ASK_ID] },
    ]);
  });

  test("the log holds ids only: no title and no receipt", async () => {
    const { outcome, logged } = runWith();
    await outcome;
    const line = JSON.stringify(logged[0]);
    expect(line).not.toContain(TITLE);
    expect(line).not.toContain(WAITER);
  });

  test("switched off it logs what it would hold and gives no text", async () => {
    const { outcome, logged, store } = runWith({ holdEnabled: false });
    const result = await outcome;
    expect(result?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({ outcome: "hold", held: false });
    expect((store as ReturnType<typeof memoryStore>).holds).toEqual([]);
  });
});

describe("AT2: the turn after a hold", () => {
  test("stop_hook_active: silent, and the lookup is not asked", async () => {
    let asked = 0;
    const lookup: UnwaitedAskLookup = async () => {
      asked += 1;
      return { ok: true, asks: [ask()] };
    };
    const decision = await decide({ input: stopInput({ stop_hook_active: true }), lookup });
    expect(decision).toMatchObject({ outcome: "silent", detail: "continued-turn" });
    expect(asked).toBe(0);
  });

  test("the guard returns nothing for it", async () => {
    const { outcome, logged } = runWith({ input: stopInput({ stop_hook_active: true }) });
    expect(await outcome).toBeNull();
    expect(logged[0]).toMatchObject({ outcome: "silent", held: false });
  });
});

describe("AT3: asks that are not this chat's to wait for", () => {
  const silentFor = async (row: AskRow): Promise<void> => {
    const decision = await decide({ lookup: found(row) });
    expect(decision).toMatchObject({ outcome: "silent", detail: "no-open-ask" });
  };

  test("an open ask filed by another chat: silent", async () => {
    await silentFor(ask({ filedByAgentId: `com.anthropic.claude-code:conv:${OTHER_CHAT}` }));
  });

  test("a coordination.notify ask: silent", async () => {
    await silentFor(ask({ kind: "coordination.notify" }));
  });

  test("an answered ask: silent", async () => {
    await silentFor(ask({ state: "responded" }));
    await silentFor(ask({ state: "closed" }));
  });

  test("an ask routed to something other than the operator: silent", async () => {
    await silentFor(ask({ routingTarget: "policy" }));
  });

  test("every kind the chat acts on is held, and quality.review is not", async () => {
    for (const kind of ACTED_ON_KINDS)
      expect((await decide({ lookup: found(ask({ kind })) })).outcome).toBe("hold");
    await silentFor(ask({ kind: "quality.review" }));
  });
});

describe("AT4: the lookup cannot look", () => {
  test("a failed lookup: no hold, and the log says it could not look", async () => {
    const lookup: UnwaitedAskLookup = async () => ({ ok: false, error: "no database connection" });
    const { outcome, logged } = runWith({ lookup });
    const result = await outcome;
    expect(result?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({
      outcome: "could-not-look",
      held: false,
      detail: "no database connection",
    });
    expect(result?.calibration).toMatchObject({ outcome: "could-not-look" });
  });

  test("a lookup that throws or runs past its deadline becomes a value", async () => {
    const request: UnwaitedAskRequest = { conversationId: CHAT, waiterIds: {} };
    const thrown = await lookupUnwaitedAsks(request, async () => {
      throw new Error("connection refused");
    });
    expect(thrown).toEqual({ ok: false, error: "connection refused" });
    const late = await lookupUnwaitedAsks(request, () => new Promise(() => {}), 5);
    expect(late).toEqual({ ok: false, error: "lookup took longer than 5 ms" });
  });

  test("a Stop input without the list of background commands: could not look", async () => {
    const decision = await decide({ input: stopInput({ background_tasks: undefined }) });
    expect(decision.outcome).toBe("could-not-look");
  });

  test("no transcript: could not look, and not a statement about the ask's receipt", async () => {
    const decision = await decide({ lines: [] });
    expect(decision).toMatchObject({ outcome: "could-not-look", detail: "no transcript" });
    expect(decision.withoutReceipt).toBeUndefined();
    const { outcome, logged, store } = runWith({ lines: [] });
    const result = await outcome;
    expect(result?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({ outcome: "could-not-look", held: false, withoutReceipt: [] });
    expect((store as ReturnType<typeof memoryStore>).holds).toEqual([]);
  });

  test("a failed query is logged by its cause, not by the query text", async () => {
    const request: UnwaitedAskRequest = { conversationId: CHAT, waiterIds: {} };
    const failed = await lookupUnwaitedAsks(request, async () => {
      throw new Error("Failed query: select id from asks where state = $1", {
        cause: new Error("connection terminated"),
      });
    });
    expect(failed).toEqual({ ok: false, error: "connection terminated" });
  });

  test("an unreadable hold store: could not look, never a hold", async () => {
    const store: HoldStore = {
      read: () => {
        throw new Error("EACCES");
      },
      add: () => undefined,
    };
    const { outcome, logged } = runWith({ store });
    expect((await outcome)?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({ outcome: "could-not-look", detail: "EACCES" });
  });
});

describe("several asks, and limits", () => {
  const nth = (index: number): string => `aaaaaaaa-0000-4000-8000-00000000010${index}`;
  const seven = Array.from({ length: 7 }, (_unused, index) =>
    ask({
      id: nth(index),
      shortId: `ask#9010${index}`,
      createdAt: `2026-12-2${6 - index}T00:00:00.000Z`,
    })
  );

  const sevenFiled = seven.flatMap((row) => filedWithReceipt(row.id));

  test("one message lists at most five, oldest first, and counts the rest", async () => {
    const decision = await decide({ lookup: found(...seven), lines: sevenFiled });
    expect(decision.asks).toHaveLength(MAX_NAMED_ASKS);
    expect(decision.asks.map((named) => named.shortId)).toEqual([
      "ask#90106",
      "ask#90105",
      "ask#90104",
      "ask#90103",
      "ask#90102",
    ]);
    expect(decision.more).toBe(2);
    expect(decision.text).toContain("…and 2 more");
  });

  test("a hold counts for every ask it covers, so seven asks give three holds and not six", async () => {
    const store = memoryStore();
    const stop = () => runWith({ lookup: found(...seven), lines: sevenFiled, store }).outcome;
    for (let n = 0; n < MAX_HOLDS_PER_ASK; n++)
      expect((await stop())?.additionalContext).toContain("…and 2 more");
    expect(store.holds).toHaveLength(MAX_HOLDS_PER_ASK);
    expect(store.holds[0]?.askIds).toHaveLength(seven.length);
    expect((await stop())?.calibration).toMatchObject({ outcome: "limit" });
  });

  test("only the asks without a wait are named", async () => {
    const decision = await decide({
      lookup: found(...seven.slice(0, 2)),
      lines: sevenFiled,
      input: stopInput({
        background_tasks: running(`minsky tools asks wait-for-response ${nth(0)} --until-answered`),
      }),
    });
    expect(decision.asks.map((named) => named.id)).toEqual([nth(1)]);
  });

  test("an ask held three times in this chat within the window is not held again", async () => {
    const earlier = (minutesAgo: number, conversationId = CHAT): HoldRecord => ({
      at: NOW - minutesAgo * MINUTE,
      conversationId,
      askIds: [ASK_ID],
    });
    const twice = [earlier(30), earlier(20)];
    expect((await decide({ holds: twice })).outcome).toBe("hold");
    const thrice = [...twice, earlier(10)];
    expect(thrice).toHaveLength(MAX_HOLDS_PER_ASK);
    expect(await decide({ holds: thrice })).toMatchObject({
      outcome: "limit",
      detail: "held-before",
    });
    // Another chat's holds and holds from before the window do not count.
    const elsewhere = [earlier(30, OTHER_CHAT), earlier(20, OTHER_CHAT), earlier(13 * 60)];
    expect((await decide({ holds: [...elsewhere, earlier(5)] })).outcome).toBe("hold");
  });

  test("a held-back stop is logged and gives no text", async () => {
    const holds = [1, 2, 3].map((n) => ({
      at: NOW - n * MINUTE,
      conversationId: CHAT,
      askIds: [ASK_ID],
    }));
    const { outcome, logged } = runWith({ store: memoryStore(holds) });
    expect((await outcome)?.additionalContext).toBeUndefined();
    expect(logged[0]).toMatchObject({ outcome: "limit", held: false });
  });

  test("workers and runs without a person are left out", async () => {
    const worker = runWith({ input: stopInput({ agent_id: "worker-1" } as never) });
    expect(await worker.outcome).toBeNull();
    expect(worker.logged).toEqual([]);
    const headless = runWith({ entrypoint: "sdk-cli" });
    expect(await headless.outcome).toBeNull();
  });
});

describe("the receipt", () => {
  test("the command is found in the chat's record, also when a later tool handed a new one", () => {
    const renewed = "bbbbbbbb-0000-4000-8000-000000000002";
    const lines = [
      ...filedWithReceipt(),
      ...call(
        "mcp__minsky__asks_edit",
        { id: ASK_ID },
        { success: true, waitCommand: WAIT.replace(WAITER, renewed) }
      ),
      ...call("Bash", { command: "echo" }, { stdout: WAIT }),
    ];
    expect(readHandedReceipts(filedWithReceipt())).toEqual({ [ASK_ID]: WAITER });
    expect(readHandedReceipts(lines)).toEqual({ [ASK_ID]: renewed });
  });

  test("the lookup is given the receipts and the conversation", async () => {
    let seen: UnwaitedAskRequest | undefined;
    await decide({
      lookup: async (request) => {
        seen = request;
        return { ok: true, asks: [] };
      },
    });
    expect(seen).toEqual({ conversationId: CHAT, waiterIds: { [ASK_ID]: WAITER } });
  });

  test("a tasks tool that quotes a wait command is not a source of receipts", () => {
    const quoted = WAIT.replace(WAITER, "bbbbbbbb-0000-4000-8000-000000000003");
    const lines = [
      ...filedWithReceipt(),
      ...call("mcp__minsky__tasks_spec_get", { taskId: "mt#90001" }, { content: quoted }),
      ...call("mcp__minsky__tasks_create", { title: "x" }, { spec: quoted }),
    ];
    expect(readHandedReceipts(lines)).toEqual({ [ASK_ID]: WAITER });
    // An asks tool of another server, and the dotted name, are sources.
    for (const tool of ["mcp__11111111-aaaa__asks_create", "asks.create", "asks_wait-for-response"])
      expect(readHandedReceipts(call(tool, {}, { waitCommand: WAIT }))).toEqual({
        [ASK_ID]: WAITER,
      });
  });

  // Updating test expectation: an ask without a usable receipt was logged as `no-receipt` and
  // not held. It is now held like any other, with a wait that cannot be claimed and a sentence
  // that says so, because the task's criteria ask for a hold in this case too.
  test("no usable receipt: held with a wait that cannot be claimed, and the text says so", async () => {
    const loop =
      `for n in $(seq 96); do minsky tools asks wait-for-response ${ASK_ID} ` +
      `--timeout-seconds 1800 | grep -Eq '"(resolved|terminal)": *true' && break; sleep 20; done`;
    // Stored receipt differs from the record's, then no receipt in the record at all.
    const cases = [
      { lines: filedWithReceipt(), row: ask({ receiptUsable: false }) },
      { lines: call("Read", { file_path: "/x" }, { ok: true }), row: ask() },
    ];
    for (const { lines, row } of cases) {
      const decision = await decide({ lines, lookup: found(row) });
      expect(decision).toMatchObject({
        outcome: "hold",
        detail: "open-ask-without-wait",
        asks: [{ id: ASK_ID, shortId: SHORT_ID, command: loop, claimable: false }],
        withoutReceipt: [SHORT_ID],
      });
      expect(decision.text).toContain(`${SHORT_ID} (no receipt): ${loop}`);
      expect(decision.text).toContain(CANNOT_CLAIM);
      // Updating test expectation: the sentence said "act on it only after the operator
      // confirms separately". It now says first that the chat does not act on this Ask.
      expect(decision.text).toContain(
        `Do not act on an Ask marked "no receipt": its loop only tells you when it is answered and ${CANNOT_CLAIM}. ` +
          "Then read the Ask by id for reporting only; act only after a successful claim or " +
          "separate explicit operator confirmation. With its receipt, use the claimable command instead."
      );
      expect(decision.text).toContain("Never file one again.");
      expect(decision.text).not.toContain("--waiter-id");
    }
    const { outcome, logged, store } = runWith({ lines: cases[1]?.lines });
    const result = await outcome;
    expect(result?.additionalContext).toContain(loop);
    expect(logged[0]).toMatchObject({ outcome: "hold", held: true, withoutReceipt: [SHORT_ID] });
    expect((store as ReturnType<typeof memoryStore>).holds).toHaveLength(1);
  });

  test("the command of such a hold, once running, counts as the wait", async () => {
    const lines = call("Read", { file_path: "/x" }, { ok: true });
    const held = await decide({ lines });
    const command = held.asks[0]?.command ?? "";
    const decision = await decide({
      lines,
      input: stopInput({ background_tasks: running(command) }),
    });
    expect(decision).toMatchObject({ outcome: "silent", detail: "all-waited" });
  });

  test("one ask with a receipt and one without: both are held, each with its own command", async () => {
    const second = ask({ id: "aaaaaaaa-0000-4000-8000-000000000002", shortId: "ask#90002" });
    const decision = await decide({ lookup: found(ask(), second) });
    expect(decision.outcome).toBe("hold");
    expect(decision.asks.map((named) => [named.id, named.claimable])).toEqual([
      [ASK_ID, true],
      [second.id, false],
    ]);
    expect(decision.withoutReceipt).toEqual(["ask#90002"]);
    expect(decision.text).toContain(`${SHORT_ID}: ${WAIT}`);
    expect(decision.text).toContain("ask#90002 (no receipt): for n in");
  });

  test("a hold of asks that all have a receipt does not speak of claiming", async () => {
    expect((await decide()).text).not.toContain(CANNOT_CLAIM);
  });

  describe("toAskRow", () => {
    const scope = {
      kind: APPROVE,
      title: TITLE,
      question: "May the scratch folders be removed?",
      parentTaskId: "mt#90001",
      parentSessionId: undefined,
      options: [{ value: "yes", label: "Yes", description: "Remove them" }],
      contextRefs: undefined,
    } as Parameters<typeof blockingWaitDigest>[1];
    const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: ASK_ID,
      short_id: SHORT_ID,
      kind: scope.kind,
      title: scope.title,
      question: scope.question,
      state: "suspended",
      routing_target: "operator",
      filed_by_agent_id: `com.anthropic.claude-code:conv:${CHAT}`,
      parent_task_id: "mt#90001",
      parent_session_id: null,
      options: scope.options,
      context_refs: null,
      receipt: blockingWaitDigest(WAITER, scope),
      created_at: new Date("2026-12-24T02:56:33.000Z"),
      ...over,
    });

    test("the receipt in the record matches the ask as stored: usable", () => {
      const mapped = toAskRow(row(), WAITER, blockingWaitDigest);
      expect(mapped).toMatchObject({
        id: ASK_ID,
        shortId: SHORT_ID,
        routingTarget: "operator",
        createdAt: "2026-12-24T02:56:33.000Z",
        receiptUsable: true,
      });
    });

    test("options that arrive as text give the same result", () => {
      const asText = row({ options: JSON.stringify(scope.options) });
      expect(toAskRow(asText, WAITER, blockingWaitDigest).receiptUsable).toBe(true);
    });

    test("edited wording, another receipt, a taken receipt or none in the record: not usable", () => {
      const not = (candidate: Record<string, unknown>, waiterId: string | undefined): void =>
        expect(toAskRow(candidate, waiterId, blockingWaitDigest).receiptUsable).toBe(false);
      not(row({ question: "May the scratch folders and the cache be removed?" }), WAITER);
      not(row(), "bbbbbbbb-0000-4000-8000-000000000002");
      not(row({ receipt: null }), WAITER);
      not(row(), undefined);
    });
  });
});

describe("what is running", () => {
  test("not a list: undefined", () => {
    expect(waitedAskTargets(undefined)).toBeUndefined();
    expect(waitedAskTargets("none")).toBeUndefined();
  });

  test("entries without a command are skipped", () => {
    expect(waitedAskTargets([null, {}, { command: 7 }, { command: WAIT }])).toEqual([ASK_ID]);
  });
});

describe("the text", () => {
  test("the longest text stays within the size declared in the registry", () => {
    const worst = renderWorstCase();
    expect(worst).toContain("…and 99 more");
    expect(worst).toContain("(no receipt)");
    expect(worst).toContain(CANNOT_CLAIM);
    expect(worst.length).toBeLessThanOrEqual(1_650);
  });
});

describe("the hold store", () => {
  function memoryFs(): StoreFs & { files: Map<string, string> } {
    const files = new Map<string, string>();
    return {
      files,
      readFileSync(path) {
        const content = files.get(path);
        if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return content;
      },
      appendFileSync: (path, data) => void files.set(path, (files.get(path) ?? "") + data),
      writeFileSync: (path, data) => void files.set(path, data),
      mkdirSync: () => undefined,
    };
  }
  const hold = (at: number): HoldRecord => ({ at, conversationId: CHAT, askIds: [ASK_ID] });

  test("nothing stored yet: empty; what is added is read back", () => {
    const store = fileHoldStore("/state/holds", memoryFs());
    expect(store.read()).toEqual([]);
    store.add(hold(1));
    store.add(hold(2));
    expect(store.read()).toEqual([hold(1), hold(2)]);
  });

  test("a cut-off line is skipped, an unreadable file throws", () => {
    const fs = memoryFs();
    const store = fileHoldStore("/state/holds", fs);
    store.add(hold(1));
    fs.appendFileSync("/state/holds/holds.jsonl", '{"at": 2, "conv');
    expect(store.read()).toEqual([hold(1)]);
    const broken = fileHoldStore("/state/holds", {
      ...fs,
      readFileSync: () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    });
    expect(() => broken.read()).toThrow("denied");
  });

  test("beyond the limit the older half is dropped", () => {
    const store = fileHoldStore("/state/holds", memoryFs());
    for (let at = 1; at <= MAX_STORED_HOLDS + 1; at++) store.add(hold(at));
    const kept = store.read();
    expect(kept).toHaveLength(MAX_STORED_HOLDS / 2);
    expect(kept.at(-1)).toEqual(hold(MAX_STORED_HOLDS + 1));
  });
});
