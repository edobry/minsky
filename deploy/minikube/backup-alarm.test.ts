import { describe, expect, test } from "bun:test";
import {
  backupAlarmJob,
  deliver,
  FRESH,
  note,
  trouble,
  type AlarmState,
  type Message,
} from "./backup-alarm";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 22, 19, 0, 0);
const at = (minute: number) => START + minute * MINUTE;
const ok = (nowMs: number) => trouble({ at: nowMs - 10_000, warnings: [] }, nowMs);
const STOPPED = "The backup is stopped.";
const stopped = (nowMs: number) => trouble({ at: nowMs - 10_000, warnings: [STOPPED] }, nowMs);

/** One look a minute, each with what `kind` says is wrong. */
function looks(state: AlarmState, from: number, count: number, kind = stopped): AlarmState {
  for (let minute = from; minute < from + count; minute++)
    state = note(state, kind(at(minute)), at(minute));
  return state;
}

/** A backup that has been fine before. */
const WORKED: AlarmState = { ...FRESH, worked: true };
const NOT_WORKING = "Minsky: the database backup is not working";

const titles = (state: AlarmState) => state.outbox.map((message) => message.title);

describe("what counts as trouble", () => {
  test("a fresh status without warnings is none", () => {
    expect(ok(START)).toBeNull();
  });

  test("the backup's own warnings are passed on in its words", () => {
    expect(stopped(START)).toBe(STOPPED);
  });

  test("the backup's UTC times are told in the Mac's time", () => {
    const warnings = ["Not in the backup: written after 2026-12-22 20:19:40 UTC."];
    const text = trouble({ at: START, warnings }, START);
    // Also where the Mac's time is UTC: the form of the time changes, to one with its zone.
    expect(text).toMatch(/written after Dec 2[23]/);
    expect(text).not.toContain("2026-12-22 20:19:40");
  });

  test("a status that is no longer written is trouble, although it says OK", () => {
    expect(trouble({ at: START, warnings: [] }, START + 2 * MINUTE)).toBeNull();
    expect(trouble({ at: START, warnings: [] }, START + 2 * MINUTE + 1)).toContain(
      "written nothing since"
    );
  });

  test("a missing or damaged status file is trouble", () => {
    for (const status of [undefined, null, 7, {}, { at: "now", warnings: [] }, { at: START }])
      expect(trouble(status, START)).toContain("cannot be read");
  });

  test("a very long reason is cut", () => {
    const warnings = [`The last restore test failed: ${"x".repeat(5000)}`];
    expect(trouble({ at: START, warnings }, START)?.length).toBeLessThanOrEqual(600);
  });
});

describe("when a message is due", () => {
  test("a short problem raises nothing", () => {
    const state = looks(looks(WORKED, 0, 4), 4, 30, ok);
    expect(state.outbox).toEqual([]);
  });

  test("a lasting problem raises one message, however long it lasts", () => {
    expect(titles(looks(WORKED, 0, 4))).toEqual([]);
    expect(titles(looks(WORKED, 0, 5))).toEqual([NOT_WORKING]);
    const later = looks(WORKED, 0, 500);
    expect(later.outbox).toHaveLength(1);
    expect(later.outbox[0]?.message).toContain(STOPPED);
  });

  test("recovery raises one more, after it has held", () => {
    const broken = looks(WORKED, 0, 10);
    expect(looks(broken, 10, 4, ok).outbox).toHaveLength(1);
    expect(titles(looks(broken, 10, 60, ok))).toEqual([
      NOT_WORKING,
      "Minsky: the database backup works again",
    ]);
  });

  test("a backup that flaps while it is broken stays one episode", () => {
    let state = looks(WORKED, 0, 10);
    for (let minute = 10; minute < 100; minute += 5)
      state = looks(looks(state, minute, 4, ok), minute + 4, 1);
    expect(state.outbox).toHaveLength(1);
  });

  test("a problem that is there most of the time is reported", () => {
    let state = WORKED;
    for (let minute = 0; minute < 20; minute += 5)
      state = looks(looks(state, minute, 4), minute + 4, 1, ok);
    expect(state.outbox).toHaveLength(1);
  });

  test("sleep does not add up to an alarm", () => {
    // Every wake finds a status from before the sleep.
    let state = WORKED;
    for (let night = 0; night < 40; night++)
      state = note(state, "The backup check has written nothing.", at(night * 20));
    expect(state.outbox).toEqual([]);
  });

  test("a problem that goes on after a sleep is reported", () => {
    expect(looks(looks(WORKED, 0, 3), 600, 5).outbox).toHaveLength(1);
  });

  test("a backup that was never fine yet gets half an hour for its first full backup", () => {
    expect(looks(FRESH, 0, 29).outbox).toEqual([]);
    expect(looks(FRESH, 0, 30).outbox).toHaveLength(1);
  });

  test("the empty first statuses of a new backup do not end that half hour", () => {
    // The backup warns only after four looks of its own, so its first statuses say nothing.
    const state = looks(looks(FRESH, 0, 3, ok), 3, 29);
    expect(state.outbox).toEqual([]);
    expect(looks(state, 32, 1).outbox).toHaveLength(1);
  });

  test("what is dropped for room is a whole episode, also behind a waiting recovery", () => {
    // The first alarm left, then the phone could not be reached.
    let state: AlarmState = { ...looks(WORKED, 0, 10), outbox: [] };
    state = looks(state, 10, 10, ok);
    const [recovery] = state.outbox;
    for (let episode = 1; episode < 3; episode++)
      state = looks(looks(state, episode * 20, 10), episode * 20 + 10, 10, ok);
    // Its own recovery still goes first. The episode after it is the one that went.
    expect(state.outbox[0]).toEqual(recovery as Message);
    expect(titles(state).map((title) => title === NOT_WORKING)).toEqual([false, true, false]);
  });

  test("at most two episodes wait for the phone", () => {
    let state = WORKED;
    for (let episode = 0; episode < 5; episode++)
      state = looks(looks(state, episode * 20, 10), episode * 20 + 10, 10, ok);
    expect(titles(state)).toHaveLength(4);
    expect(titles(state)[0]).toContain("not working");
  });
});

describe("delivery", () => {
  const phone = (answers: boolean[]) => {
    const got: Message[] = [];
    const send = async (message: Message) => {
      const delivered = answers.shift() ?? true;
      if (delivered) got.push(message);
      return delivered;
    };
    return { got, send };
  };
  const keep = async () => true;

  test("a delivered message is not sent again", async () => {
    const { got, send } = phone([]);
    let state = await deliver(looks(WORKED, 0, 5), at(5), send, keep);
    state = await deliver(state, at(6), send, keep);
    expect(got).toHaveLength(1);
    expect(state.outbox).toEqual([]);
  });

  test("a message that did not arrive waits and is tried again, less and less often", async () => {
    const { got, send } = phone(Array(8).fill(false));
    let state = looks(WORKED, 0, 5);
    const tried: number[] = [];
    for (let minute = 5; minute < 90; minute++) {
      const before = state.tries;
      state = await deliver(state, at(minute), send, keep);
      if (state.tries !== before) tried.push(minute);
    }
    expect(tried.slice(0, 8)).toEqual([5, 6, 8, 12, 20, 30, 40, 50]);
    expect(got).toHaveLength(1);
  });

  test("an alarm that could not leave is still sent, followed by the recovery", async () => {
    const { got, send } = phone([false]);
    let state = await deliver(looks(WORKED, 0, 5), at(5), send, keep);
    state = looks(state, 6, 10, ok);
    state = await deliver(state, at(16), send, keep);
    await deliver(state, at(17), send, keep);
    expect(got.map((message) => message.title)).toEqual([
      NOT_WORKING,
      "Minsky: the database backup works again",
    ]);
  });

  test("nothing is sent when the attempt cannot be written down", async () => {
    const { got, send } = phone([]);
    await deliver(looks(WORKED, 0, 5), at(5), send, async () => false);
    expect(got).toEqual([]);
  });
});

describe("the Mac job", () => {
  const job = (profile: string) => backupAlarmJob({ home: "/private/cluster", profile });

  test("looks every minute, with absolute paths only", () => {
    const { everySeconds, program } = job("local-minsky");
    expect(everySeconds).toBe(60);
    expect(program.filter((part) => part.startsWith("/"))).toHaveLength(3);
    expect(program.slice(-2)).toEqual(["look", "/private/cluster"]);
  });

  test("a rehearsal never reaches the phone", () => {
    expect(job("minsky-rehearsal").program.slice(-2)).toEqual([
      "--stand-in",
      "/private/cluster/logs/phone-stand-in.jsonl",
    ]);
  });
});
