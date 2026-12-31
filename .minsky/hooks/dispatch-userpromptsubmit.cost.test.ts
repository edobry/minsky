// Prompt cost is a read boundary. Count what is read rather than asserting a wall-clock threshold.
import { describe, expect, test } from "bun:test";
import {
  FIRE_LOG_BLOCK_BYTES,
  readFireLogEntries,
  scanDecisionsBackward,
  type DecisionScan,
  type FireLogSource,
} from "./fire-log";
import { computeGuardHealthSummary, type GuardHealthEvent } from "./guard-health";
import { buildCriticalWarning, promptWarning } from "./guard-health-escalation-detector";
import {
  CLEAN_RUNS_FILE,
  ESCALATION_NOTIFY_COOLDOWN_MS,
  escalationSignature,
  everRanClean,
  isEscalationCoolingDown,
  shouldNotifyEscalation,
  type EscalationNotifyFsDeps,
} from "./guard-health-escalation-notify-store";

const HOUR = 60 * 60 * 1000;
const start = Date.parse("2026-12-30T12:00:00Z");
const guardName = "example";
const event = "PreToolUse";
const STORE_DIR = "/mock/notify";
const at = (offsetMs: number) => new Date(start + offsetMs).toISOString();

function decision(offsetMs: number, name = guardName, fields: object = {}): string {
  return JSON.stringify({
    timestamp: at(offsetMs),
    guardName: name,
    event,
    decision: "allow",
    guardOutcome: "decided",
    durationMs: 1,
    ...fields,
  });
}

function failures(lastOffsetMs: number, name = guardName, count = 3): GuardHealthEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    guardName: name,
    timestamp: at(lastOffsetMs - (count - 1 - i) * 1_000),
    event,
    kind: "error",
    message: "failure",
  }));
}

/** An in-memory log that counts the bytes taken from it. */
function memoryLog(text: string, id = 1) {
  const bytes = Buffer.from(text);
  const taken = { bytes: 0 };
  const source: FireLogSource = {
    id,
    size: bytes.length,
    read(from, length) {
      taken.bytes += length;
      return bytes.subarray(from, from + length);
    },
  };
  const scan: DecisionScan = (names, enough) => scanDecisionsBackward(source, names, enough);
  return { source, scan, taken, size: bytes.length };
}

function memoryStore() {
  const files = new Map<string, string>();
  const fs: EscalationNotifyFsDeps = {
    existsSync: (path) => files.has(path),
    mkdirSync: () => undefined,
    readFileSync: (path) => files.get(path) ?? "",
    writeFileSync: (path, data) => void files.set(path, data),
  };
  return { files, fs };
}

interface Prompt {
  /** Offset of this prompt from `start`. */
  offsetMs: number;
  failures: GuardHealthEvent[];
  log: string[];
  /** The chat it is sent in. */
  chat?: string;
  /** Another number is another file under the same name. */
  logId?: number;
}

/**
 * Send the same prompts through the reader under test and through the plain rule
 * it has to agree with: every clean decision, then the summary, then the cooldown.
 */
function replay(prompts: Prompt[]) {
  const actualStore = memoryStore();
  const plainStore = memoryStore();
  return prompts.map((prompt) => {
    const now = new Date(start + prompt.offsetMs);
    const text = `${prompt.log.join("\n")}\n`;
    const log = memoryLog(text, prompt.logId);
    const sessionId = prompt.chat ?? "chat";
    const options = (fs: EscalationNotifyFsDeps) => ({ fs, dir: STORE_DIR, now: () => now });

    const note = promptWarning(
      {
        failures: () => prompt.failures,
        decisions: log.scan,
        ranClean: (names) => everRanClean(names, log.source, options(actualStore.fs)),
        coolingDown: (s) => isEscalationCoolingDown(sessionId, s, options(actualStore.fs)),
        notify: (s) => shouldNotifyEscalation(sessionId, s, options(actualStore.fs)),
      },
      now
    );

    const clean = readFireLogEntries({
      logPath: "/mock/fire-log.jsonl",
      fs: {
        existsSync: () => true,
        mkdirSync: () => undefined,
        appendFileSync: () => undefined,
        readFileSync: () => text,
      },
    }).filter((entry) => entry.guardOutcome === "decided");
    const summary = computeGuardHealthSummary(prompt.failures, now, clean);
    const full = buildCriticalWarning(summary);
    const plain =
      full &&
      shouldNotifyEscalation(sessionId, escalationSignature(summary), options(plainStore.fs))
        ? full
        : null;

    expect(note).toBe(plain);
    const remembered = `${STORE_DIR}/${CLEAN_RUNS_FILE}`;
    expect([...actualStore.files].filter(([path]) => path !== remembered)).toEqual([
      ...plainStore.files,
    ]);
    return { note, read: log.taken.bytes, size: log.size };
  });
}

/** Rows of another guard, one a minute, so that age and distance grow together. */
const history = (fromMs: number, toMs: number, bytesPerRow = 2_000): string[] => {
  const rows: string[] = [];
  for (let t = fromMs; t < toMs; t += 60_000) {
    rows.push(decision(t, "busy", { toolName: "x".repeat(bytesPerRow) }));
  }
  return rows;
};
const old = history(-20 * 24 * HOUR, 0);

describe("the prompt's health check agrees with the full history and reads little of it", () => {
  test("no possible warning reads nothing", () => {
    for (const events of [[], failures(-1_000, guardName, 2), failures(-25 * HOUR)]) {
      const [only] = replay([{ offsetMs: 0, failures: events, log: old }]);
      expect(only).toMatchObject({ note: null, read: 0 });
    }
  });

  test("an unrecovered guard inside the cooldown reads nothing", () => {
    const events = failures(-1_000);
    const [shown, repeated, later] = replay([
      { offsetMs: 0, failures: events, log: old },
      { offsetMs: 60_000, failures: events, log: old },
      { offsetMs: ESCALATION_NOTIFY_COOLDOWN_MS - 1, failures: events, log: old },
    ]);
    expect(shown?.note).toContain(guardName);
    expect(shown?.read).toBe(FIRE_LOG_BLOCK_BYTES);
    expect(repeated).toMatchObject({ note: null, read: 0 });
    expect(later).toMatchObject({ note: null, read: 0 });
  });

  test("the note returns when the cooldown has just expired", () => {
    const events = failures(-1_000);
    const [, expired] = replay([
      { offsetMs: 0, failures: events, log: old },
      { offsetMs: ESCALATION_NOTIFY_COOLDOWN_MS, failures: events, log: old },
    ]);
    expect(expired?.note).toContain(guardName);
  });

  test("a new failure or a second guard breaks the cooldown", () => {
    const events = failures(-1_000);
    const [, again, second] = replay([
      { offsetMs: 0, failures: events, log: old },
      { offsetMs: 60_000, failures: [...events, ...failures(30_000, guardName, 1)], log: old },
      {
        offsetMs: 120_000,
        failures: [...events, ...failures(30_000, guardName, 1), ...failures(90_000, "other")],
        log: old,
      },
    ]);
    expect(again?.note).toContain("4 consecutive");
    expect(second?.note).toContain("other");
  });

  test("one of two guards recovering inside the cooldown changes the note", () => {
    const events = [...failures(-2_000), ...failures(-1_000, "other")];
    const [both, one, none] = replay([
      { offsetMs: 0, failures: events, log: old },
      { offsetMs: 60_000, failures: events, log: [...old, decision(30_000)] },
      {
        offsetMs: 120_000,
        failures: events,
        log: [...old, decision(30_000), decision(90_000, "other")],
      },
    ]);
    expect(both?.note).toContain("other");
    expect(one?.note).toContain("other");
    expect(one?.note).not.toContain(guardName);
    expect(none?.note).toBeNull();
  });

  test("a recovery inside the cooldown and a new streak after it", () => {
    const events = failures(-1_000);
    const log = [...old, decision(30_000)];
    const [, recovered, broken] = replay([
      { offsetMs: 0, failures: events, log: old },
      { offsetMs: 60_000, failures: events, log },
      { offsetMs: 120_000, failures: [...events, ...failures(90_000)], log },
    ]);
    expect(recovered?.note).toBeNull();
    expect(broken?.note).toContain(guardName);
  });

  test("a recovery is found however rarely the guard runs, and reading stops there", () => {
    const events = failures(-10 * HOUR);
    const log = [...history(-20 * 24 * HOUR, -9 * HOUR), decision(-9 * HOUR)].concat(
      history(-9 * HOUR + 1, 0)
    );
    const [only] = replay([{ offsetMs: 0, failures: events, log }]);
    expect(only?.note).toBeNull();
    expect(only?.read).toBeLessThan((only?.size ?? 0) / 10);
  });

  test("without a recovery reading stops at the last failure", () => {
    const [only] = replay([{ offsetMs: 0, failures: failures(-30 * 60_000), log: old }]);
    expect(only?.note).toContain("CRITICAL");
    expect(only?.read).toBe(FIRE_LOG_BLOCK_BYTES);
  });

  test("a quiet streak still tells a broken guard from a dormant one", () => {
    const events = failures(-2 * HOUR);
    const longAgo = [decision(-20 * 24 * HOUR - 1), ...old];
    const [broken] = replay([{ offsetMs: 0, failures: events, log: longAgo }]);
    expect(broken?.note).toContain("still broken");
    const [dormant, repeated] = replay([
      { offsetMs: 0, failures: events, log: old },
      { offsetMs: 60_000, failures: events, log: old },
    ]);
    expect(dormant?.note).toContain("no clean-run evidence");
    expect(repeated).toMatchObject({ note: null, read: 0 });
  });

  test("the search for any clean run is remembered across chats, with the place it reached", () => {
    const events = failures(-2 * HOUR);
    const prompt = { failures: events, log: old };
    const [first, second, grown, replaced] = replay([
      { ...prompt, offsetMs: 0, chat: "a" },
      { ...prompt, offsetMs: 60_000, chat: "b" },
      { ...prompt, offsetMs: 120_000, chat: "c", log: [...old, decision(-3 * HOUR)] },
      { ...prompt, offsetMs: 180_000, chat: "d", logId: 2 },
    ]);
    const decide = 2 * FIRE_LOG_BLOCK_BYTES;
    expect(first?.read).toBeGreaterThan(first?.size ?? 0);
    expect(second?.note).toContain("no clean-run evidence");
    expect(second?.read).toBeLessThanOrEqual(decide + FIRE_LOG_BLOCK_BYTES);
    expect(grown?.note).toContain("still broken");
    expect(grown?.read).toBeLessThanOrEqual(decide + 2 * FIRE_LOG_BLOCK_BYTES);
    expect(replaced?.read).toBeGreaterThan(replaced?.size ?? 0);
  });

  test("a clean run once found is not searched for again", () => {
    const events = failures(-2 * HOUR);
    const log = [decision(-20 * 24 * HOUR - 1), ...old];
    const [first, second] = replay([
      { offsetMs: 0, failures: events, log, chat: "a" },
      { offsetMs: 60_000, failures: events, log, chat: "b" },
    ]);
    expect(second?.note).toContain("still broken");
    expect(second?.read).toBeLessThan((first?.read ?? 0) / 10);
  });

  test("only a valid clean decision after the last failure is a recovery", () => {
    const rejected = [
      decision(0, guardName, { guardOutcome: "crashed" }),
      decision(0, guardName, { guardOutcome: "deadline-skipped" }),
      decision(0, guardName, { guardOutcome: undefined }),
      decision(0, guardName, { decision: "invalid" }),
      decision(0, guardName, { durationMs: undefined }),
      decision(0, guardName, { timestamp: "bad" }),
      decision(0, "other", { toolName: guardName }),
      decision(-1_000),
      decision(0).slice(0, -1),
    ];
    for (const row of rejected) {
      const [only] = replay([{ offsetMs: 1_000, failures: failures(-1_000), log: [...old, row] }]);
      expect(only?.note).toContain(guardName);
    }
    const accepted = decision(0, guardName, { decision: "deny" });
    expect(
      replay([{ offsetMs: 1_000, failures: failures(-1_000), log: [...old, accepted] }])[0]?.note
    ).toBeNull();
  });
});

describe("reading the decision log from its end", () => {
  const all = () => false;
  const found = (text: string, names: string[]) => [...memoryLog(text).scan(names, all).keys()];

  test("rows across block boundaries, longer than a block and without a last line break", () => {
    const wide = decision(0, "café");
    // Put the boundary between the two bytes of é, counted from the end of the file.
    const tail = Buffer.byteLength(wide.slice(wide.indexOf("é"))) - 1;
    const filler = " ".repeat(FIRE_LOG_BLOCK_BYTES - tail - 1);
    expect(found(`${wide}\n${filler}`, ["café"])).toEqual(["café"]);

    const long = decision(0, "long", { toolName: "x".repeat(3 * FIRE_LOG_BLOCK_BYTES) });
    const text = [decision(0, "first"), long, decision(0, "last")].join("\n");
    expect(found(text, ["first", "long", "last"]).sort()).toEqual(["first", "last", "long"]);

    // The end of a malformed long row looks like a valid one. It is not a row.
    const garbage = "x".repeat(2 * FIRE_LOG_BLOCK_BYTES) + decision(0, "hidden");
    expect(found([decision(0, "first"), garbage].join("\n"), ["first", "hidden"])).toEqual([
      "first",
    ]);
    expect(found("", ["first"])).toEqual([]);
  });

  test("the latest time wins when rows are out of order", () => {
    const text = [decision(5), decision(9), decision(7)].join("\n");
    expect(memoryLog(text).scan([guardName], all).get(guardName)).toBe(start + 9);
  });
});
