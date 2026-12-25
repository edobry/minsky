import { describe, expect, test } from "bun:test";
import { checkContinuity, runContinuity } from "./continuity";

const INVALID_SNAPSHOT = "Invalid snapshot";

const AREA = "sample";
const APP = "codex";
const HOLDER = "first";
const SINCE = "2030-01-01T00:00:00.000Z";
const OTHER = "second";
const TURN = "ordinary-1";
const WAKE = "wake-1";
const STATUS = { id: WAKE, effect: "status" };
const UNCERTAIN = "uncertain";
const QUIET = "quiet";
const CHECK = "check-in";
const INVESTIGATE = "investigate";
const owner = { holder: HOLDER, app: APP, since: SINCE, phase: "active", log: [] };
const register = { [AREA]: owner };
const current = {
  area: AREA,
  holder: HOLDER,
  app: APP,
  since: SINCE,
  receiver: "idle",
  ordinary: TURN,
  automations: [],
  eligibility: "eligible",
  step: "task-1",
  executor: "none",
  contacts: [],
  progress: false,
  fresh: true,
};
const absorbed = { contacts: [WAKE], automations: [STATUS] };

function check(changes = {}, previous: unknown[] = []) {
  return checkContinuity(register, { observations: [{ ...current, ...changes }], previous });
}

describe("idle work", () => {
  test("finds a new idle boundary without a subsequent call", () => {
    const first = check();
    expect(first).toMatchObject([{ decision: CHECK, ordinary: TURN, newBoundary: true }]);
    expect(check({ automations: [STATUS] }, first)).toMatchObject([
      { ordinary: TURN, decision: CHECK, newBoundary: false },
    ]);
    expect(check({ ordinary: OTHER }, first)).toMatchObject([{ newBoundary: true }]);
  });

  test("flags the first verified idle read after a running turn", () => {
    const running = check({ receiver: "running" });
    expect(check({}, running)[0]?.newBoundary).toBe(true);
  });

  test("requires a concrete independent step and known executor state", () => {
    expect(check({ eligibility: "unknown" })[0]?.decision).toBe("review");
    expect(check({ executor: "unknown" })[0]?.decision).toBe(UNCERTAIN);
    expect(check({ step: undefined })[0]?.decision).toBe(UNCERTAIN);
    // A wait elsewhere does not change eligibility for the selected step.
    expect(check({ step: "independent" })[0]?.decision).toBe(CHECK);
  });

  test.each([
    { receiver: "running" },
    { executor: "active" },
    { eligibility: "stop" },
    { eligibility: "exhausted" },
    { eligibility: "waiting" },
    { progress: true },
    { automations: [{ id: WAKE, effect: "progress" }] },
  ])("stays quiet for %j", (patch) => {
    expect(check({ ...absorbed, ...patch })[0]?.decision).toBe(QUIET);
  });

  test("allows one follow-up only for a confirmed completed status wake", () => {
    const sent = check({ contacts: [WAKE] });
    expect(sent[0]?.decision).toBe("review");
    const follow = check(absorbed, sent);
    expect(follow[0]?.decision).toBe("follow-up");
    const replay = check(absorbed, follow);
    expect(replay[0]?.decision).toBe("review");
    expect(check(absorbed, replay)[0]?.decision).toBe("review");
    expect(check({ ...absorbed, contacts: [WAKE, WAKE] }, follow)[0]?.decision).toBe(INVESTIGATE);
  });

  test.each([
    { receiver: "unknown", executor: "active" },
    { automations: [{ id: WAKE, effect: "unknown" }], progress: true },
  ])("rejects unverified turns before updating prior evidence for %j", (patch) => {
    const prior = check(absorbed);
    const invalid = check({ ...patch, ordinary: OTHER, step: "different" }, prior);
    expect(invalid).toMatchObject([
      { decision: UNCERTAIN, progressed: false, ordinary: TURN, followed: true },
    ]);
    expect(check(absorbed, invalid)[0]?.decision).toBe("review");
  });

  test("resets step evidence even when the ordinary boundary stays the same", () => {
    const next = { step: "independent" };
    const follow = check(absorbed);
    const failed = check({ ...absorbed, contacts: [WAKE, WAKE] }, follow);
    expect(check(next, failed)).toMatchObject([
      { decision: CHECK, contacts: [], followed: false, failed: false },
    ]);
    const newContact = { ...next, contacts: [OTHER], automations: [{ ...STATUS, id: OTHER }] };
    expect(check(newContact, failed)[0]?.decision).toBe("follow-up");
    expect(check(next, check({ progress: true }, follow))[0]?.decision).toBe(CHECK);
  });

  test("a temporarily missing step preserves the previous contact", () => {
    const missing = check({ step: undefined }, check(absorbed));
    expect(missing[0]?.decision).toBe(UNCERTAIN);
    expect(check(absorbed, missing)[0]?.decision).toBe("review");
  });

  test("ambiguous history remains uncertain across replays", () => {
    const follow = check(absorbed);
    const ambiguous = check(absorbed, [...check(), ...follow]);
    expect(ambiguous[0]?.decision).toBe(UNCERTAIN);
    expect(check(absorbed, ambiguous)[0]?.decision).toBe(UNCERTAIN);
    expect(() => check(absorbed, [{ area: AREA }])).toThrow(INVALID_SNAPSHOT);
  });

  test("an ordinary reply without progress cannot restart contact attempts", () => {
    const reply = check({ contacts: [TURN] });
    expect(reply[0]?.decision).toBe(INVESTIGATE);
    expect(check({ ordinary: OTHER }, reply)[0]?.decision).toBe(INVESTIGATE);
    const done = check({ progress: true }, reply);
    expect(done[0]?.decision).toBe(QUIET);
    expect(check({ ordinary: OTHER }, done)[0]?.decision).toBe(CHECK);
  });
});

describe("ownership and freshness", () => {
  test.each([
    { fresh: false },
    { receiver: "unknown" },
    { ordinary: undefined },
    { holder: OTHER },
    { holder: ` ${HOLDER}` },
    { app: "claude" },
    { since: "old" },
    { automations: [STATUS, STATUS] },
    { automations: [{ id: TURN, effect: "status" }] },
    { automations: [{ id: WAKE, effect: "unknown" }] },
  ])("never recommends contact for %j", (patch) => {
    expect(check(patch)[0]?.decision).toBe(UNCERTAIN);
  });

  test("emits a result for each area, including missing or ambiguous observations", () => {
    const rows = checkContinuity(
      {
        ...register,
        missing: { ...owner, holder: OTHER },
        unsupported: { ...owner, app: "claude" },
      },
      { observations: [current, current] }
    );
    expect(rows.map((row) => row.decision)).toEqual([UNCERTAIN, UNCERTAIN, UNCERTAIN]);
  });

  test("ignores contacts from the prior holder and checks an explicit coordinator", () => {
    const rows = checkContinuity(
      { [AREA]: { ...owner, holder: OTHER } },
      {
        coordinator: HOLDER,
        observations: [
          { ...current, holder: OTHER },
          { ...current, area: "@coordinator", since: undefined },
        ],
        previous: check(absorbed),
      }
    );
    expect(rows.map((row) => row.decision)).toEqual([CHECK, CHECK]);
  });

  test("validates the register and rejects malformed input without quoting it", async () => {
    const input = JSON.stringify({ observations: [current] });
    expect(await runContinuity(JSON.stringify(register), input)).toEqual(check());
    await expect(runContinuity("{}", input)).rejects.toThrow("Invalid ownership register");
    await expect(runContinuity(JSON.stringify(register), "private")).rejects.toThrow(
      INVALID_SNAPSHOT
    );
    await expect(runContinuity(JSON.stringify(register), "{}")).rejects.toThrow(INVALID_SNAPSHOT);
  });
});
