import { describe, expect, test } from "bun:test";
import { rolloutIndex, rolloutReader } from "./boundaries";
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

describe("current supervisor waits", () => {
  const running = { receiver: "running" };
  const currentSleep = { turn: "open-turn", call: "sleep-call" };
  const asleep = { ...running, currentSleep };
  const review = "review";

  test("reviews only the independent action left uncovered during the same sleep", () => {
    const held = check({ ...asleep, eligibility: "waiting" });
    expect(held).toMatchObject([{ decision: QUIET, reason: "waiting", newBoundary: false }]);

    const step = "another-task";
    const independent = check({ ...asleep, step }, held);
    expect(independent).toMatchObject([
      { decision: review, reason: "verify uncovered work during sleep", newBoundary: false },
    ]);
    expect(independent[0]).not.toHaveProperty("currentSleep");
    const resumed = check({ ...running, step, progress: true }, independent);
    expect(resumed).toMatchObject([{ decision: QUIET, reason: "confirmed progress" }]);
  });

  test("an open turn alone proves neither sleep nor progress", () => {
    const open = check(running);
    expect(open).toMatchObject([{ decision: QUIET, reason: "turn open", progressed: false }]);
    expect(check({}, open)).toMatchObject([{ decision: CHECK, newBoundary: true }]);
  });

  test.each(["waiting", "stop", "exhausted"])("preserves the scoped reason %s", (eligibility) => {
    for (const observation of [running, asleep]) {
      expect(check({ ...observation, eligibility })).toMatchObject([
        { decision: QUIET, reason: eligibility },
      ]);
    }
  });

  test.each([
    { history: {}, contacts: [] },
    { history: absorbed, contacts: [WAKE] },
  ])("keeps a running terminal command quiet without sleep evidence %j", (sample) => {
    const open = check({ ...running, ...sample.history });
    expect(open).toMatchObject([
      {
        decision: QUIET,
        reason: "turn open",
        newBoundary: false,
        contacts: sample.contacts,
        followed: false,
        progressed: false,
      },
    ]);
  });

  test("keeps a running worker quiet without sleep evidence or another contact", () => {
    expect(check({ ...running, executor: "active", ...absorbed })).toMatchObject([
      {
        decision: QUIET,
        reason: "work active",
        newBoundary: false,
        contacts: [WAKE],
        followed: false,
      },
    ]);
  });

  test.each([{ eligibility: "unknown" }, { executor: "unknown" }])(
    "keeps verified pickup after a contact when the current scope is uncertain %j",
    (patch) => {
      const evidence = { ...asleep, ...absorbed, ...patch, progress: true };
      const verified = check(evidence);
      expect(verified).toMatchObject([
        { decision: QUIET, progressed: true, contradictory: false, contacts: [WAKE] },
      ]);

      const returned = check({ ...absorbed }, verified);
      expect(returned).toMatchObject([
        {
          decision: QUIET,
          progressed: true,
          contradictory: false,
          contacts: [WAKE],
          followed: false,
        },
      ]);
    }
  );

  test("an uncertain sleep preserves a receipt until pickup can be verified", () => {
    const pending = check({ ...asleep, ...absorbed, eligibility: "unknown" });
    expect(pending).toMatchObject([
      { decision: UNCERTAIN, contradictory: false, contacts: [WAKE], progressed: false },
    ]);
    expect(check({ ...absorbed, progress: true }, pending)).toMatchObject([
      { decision: QUIET, progressed: true, contacts: [WAKE], followed: false },
    ]);
  });

  test("keeps a voluntary sleep with an active executor quiet", () => {
    expect(check({ ...asleep, executor: "active" })).toMatchObject([
      { decision: QUIET, reason: "work active" },
    ]);
  });

  test.each([
    { patch: { eligibility: "waiting", executor: "unknown" }, reason: "waiting" },
    { patch: { eligibility: "unknown", executor: "active" }, reason: "work active" },
  ])(
    "a sleep keeps a hold or an active executor quiet when other scope is uncertain %j",
    (sample) => {
      const quiet = { decision: QUIET, reason: sample.reason, newBoundary: false };
      expect(check({ ...running, ...sample.patch })).toMatchObject([quiet]);
      expect(check({ ...asleep, ...sample.patch })).toMatchObject([quiet]);
    }
  );

  test.each([
    { receiver: "idle" },
    { fresh: false },
    { holder: OTHER },
    { step: undefined },
    { executor: "unknown" },
    { eligibility: "unknown" },
    { currentSleep: { ...currentSleep, call: "" } },
    { currentSleep: { ...currentSleep, turn: TURN } },
    { currentSleep: { ...currentSleep, turn: WAKE }, automations: [STATUS] },
  ])("rejects an unverified sleep or scope %j", (patch) => {
    expect(check({ ...asleep, ...patch })).toMatchObject([
      { decision: UNCERTAIN, newBoundary: false, progressed: false },
    ]);
  });

  test("a prior completed turn cannot become the current sleep on a newer boundary", () => {
    const observed = check({ ...running, ordinary: currentSleep.turn });
    const contradicted = check(asleep, observed);
    expect(contradicted).toMatchObject([
      { decision: UNCERTAIN, newBoundary: false, ordinary: currentSleep.turn },
    ]);
  });

  test("verified pickup stays quiet while a later wait is outstanding", () => {
    expect(check({ ...asleep, progress: true })).toMatchObject([
      { decision: QUIET, reason: "confirmed progress", progressed: true },
    ]);
  });

  test("a sleep never spends or renews a contact allowance", () => {
    const waiting = check({ ...asleep, ...absorbed });
    expect(waiting).toMatchObject([
      { decision: review, followed: false, contacts: [WAKE], progressed: false },
    ]);
    const away = check({ ...asleep, step: "other-step" }, waiting);
    const back = check({ ...asleep, automations: [STATUS] }, away);
    expect(back).toMatchObject([{ contacts: [WAKE], decision: review, followed: false }]);
    const completed = check(absorbed, back);
    expect(completed).toMatchObject([{ decision: "follow-up", followed: true }]);
    expect(check(absorbed, completed)).toMatchObject([{ decision: review, followed: true }]);
  });

  test("a rejected sleep carrying a receipt keeps that history unresolved", () => {
    const rejected = check({ ...asleep, ...absorbed, fresh: false });
    expect(rejected).toMatchObject([{ contradictory: true, decision: UNCERTAIN }]);
    expect(check({}, rejected)).toMatchObject([{ contradictory: true, decision: UNCERTAIN }]);
  });
});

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

  test("finds a pending contact after an unnamed exhausted boundary", () => {
    const start = check({ contacts: [WAKE] });
    const progressed = check({ step: OTHER, progress: true }, start);
    const boundary = { ordinary: OTHER, step: undefined, eligibility: "exhausted" };
    const idle = check(boundary, progressed);
    expect(idle[0]?.decision).toBe(QUIET);
    const back = check({ ordinary: OTHER }, idle);
    expect(back).toMatchObject([{ decision: "review", contacts: [WAKE], pending: [] }]);
    expect(check({ ordinary: OTHER }, back)[0]?.decision).toBe("review");
  });

  test("never assigns unnamed legacy receipts to a new step", () => {
    const [sent] = check({ contacts: [WAKE] });
    expect(check(absorbed, [{ ...sent, step: undefined }])[0]?.decision).toBe(UNCERTAIN);
  });

  test.each([
    { step: undefined },
    { step: undefined, progress: true },
    { receiver: "unknown" },
    { fresh: false },
    { automations: [{ id: TURN, effect: "status" }] },
  ])("keeps an unassignable receipt unresolved across JSON replay %j", async (patch) => {
    const observation = { ...current, ...patch, contacts: [WAKE] };
    const previous = checkContinuity(register, { observations: [observation] });
    expect(previous[0]?.decision).toBe(UNCERTAIN);
    const input = JSON.stringify({ observations: [current], previous });
    const replay = await runContinuity(JSON.stringify(register), input);
    expect(replay).toMatchObject([{ decision: UNCERTAIN, contradictory: true }]);
  });

  test("isolates a rejected receipt from the prior holder", () => {
    const rejected = check({ holder: OTHER, contacts: [WAKE] });
    expect(check({}, rejected)[0]?.decision).toBe(CHECK);
  });

  test.each([{ progress: true }, { automations: [{ id: OTHER, effect: "progress" }] }])(
    "does not resolve a named contact with unidentified progress %j",
    (patch) => {
      const sent = check({ contacts: [WAKE] });
      const unidentified = check({ step: undefined, ...patch }, sent);
      const elsewhere = check({ step: OTHER }, unidentified);
      expect(check({}, elsewhere)).toMatchObject([{ decision: "review", contacts: [WAKE] }]);
      expect(unidentified).toMatchObject([{ decision: UNCERTAIN, progressed: false }]);
    }
  );

  test("retains an unanswered contact across progress on a different step", async () => {
    const sent = check({ contacts: [WAKE] });
    const elsewhere = check({ step: OTHER, progress: true }, sent);
    const input = JSON.stringify({ observations: [current], previous: elsewhere });
    const back = await runContinuity(JSON.stringify(register), input);
    expect(back).toMatchObject([{ decision: "review", contacts: [WAKE] }]);
    expect(check({ contacts: [OTHER] }, elsewhere)[0]?.decision).toBe(UNCERTAIN);
  });

  test("retains separate follow-up and failure histories when switching twice", () => {
    const first = check(absorbed);
    const second = check({ step: OTHER, contacts: [TURN] }, first);
    expect(second[0]?.decision).toBe(INVESTIGATE);
    const back = check(absorbed, second);
    expect(back[0]?.decision).toBe("review");
    expect(check({ step: OTHER }, back)[0]?.decision).toBe(INVESTIGATE);
  });

  test("retires a resolved contact without clearing a sibling or crossing tenures", () => {
    const first = check(absorbed);
    const second = check({ step: OTHER, contacts: [TURN] }, first);
    const resolved = check({ progress: true }, second);
    const sibling = check({ step: OTHER }, resolved);
    expect(sibling[0]?.decision).toBe(INVESTIGATE);
    expect(check({ ordinary: OTHER }, sibling)[0]?.decision).toBe(CHECK);
    const since = "2030-02-01T00:00:00.000Z";
    expect(
      checkContinuity(
        { [AREA]: { ...owner, since } },
        {
          observations: [{ ...current, since }],
          previous: second,
        }
      )[0]?.decision
    ).toBe(CHECK);
  });

  test("ambiguous history remains uncertain across replays", () => {
    const follow = check(absorbed);
    const ambiguous = check(absorbed, [...check(), ...follow]);
    expect(ambiguous[0]?.decision).toBe(UNCERTAIN);
    expect(check(absorbed, ambiguous)[0]?.decision).toBe(UNCERTAIN);
    expect(() => check(absorbed, [{ area: AREA }])).toThrow(INVALID_SNAPSHOT);
  });

  test("rejects duplicate outstanding steps and accepts a legacy result", () => {
    const [row] = check({ step: OTHER }, check(absorbed));
    if (!row) throw new Error("Expected the current owner");
    const { pending, ...legacy } = row;
    expect(pending).toHaveLength(1);
    expect(check({}, [{ ...row, pending: [...pending, ...pending] }])[0]?.decision).toBe(UNCERTAIN);
    expect(check({}, [{ ...row, step: current.step }])[0]?.decision).toBe(UNCERTAIN);
    expect(check({ step: OTHER }, [legacy])[0]?.decision).toBe(CHECK);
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

describe("progress relative to a contact", () => {
  const work = { id: "work", effect: "progress" };
  const laterContact = { ...absorbed, automations: [work, STATUS] };
  const otherStep = { step: OTHER };
  const unresolved = { step: current.step, contacts: [WAKE], followed: true, failed: false };
  const followUp = "follow-up";
  const review = "review";

  // Earlier readers marked any automation progress as resolving every contact.
  const legacy = [
    {
      area: AREA,
      holder: HOLDER,
      app: APP,
      since: SINCE,
      ordinary: TURN,
      step: current.step,
      contacts: [WAKE],
      followed: false,
      failed: false,
      progressed: true,
    },
  ];

  test("reassesses a legacy resolution against the order of the current evidence", () => {
    const replay = check(laterContact, legacy);
    const away = check(otherStep, replay);

    expect(replay).toMatchObject([{ decision: followUp, progressed: false }]);
    expect(away[0]?.pending).toEqual([unresolved]);
  });

  test("switching steps immediately after upgrade preserves the unresolved contact", () => {
    const away = check(otherStep, legacy);

    expect(away[0]?.pending).toEqual([{ ...unresolved, followed: false }]);
    expect(check(laterContact, away)[0]?.decision).toBe(followUp);
  });

  test("a rejected observation cannot upgrade a legacy resolution", () => {
    const stale = check({ fresh: false }, legacy);

    expect(stale[0]?.decision).toBe(UNCERTAIN);
    expect(check(laterContact, stale)[0]?.decision).toBe(followUp);
  });

  test("fresh evidence can resolve a legacy contact and survive a replay", () => {
    const resolved = check({ ...absorbed, progress: true }, legacy);

    expect(check(laterContact, resolved)).toMatchObject([{ decision: QUIET, progressed: true }]);
  });

  // mt#6603: work before a status-only wake used to erase its receipt on the next step.
  test("retains a later status contact and consumes its follow-up only once", () => {
    const prior = check({ automations: [work] });
    const sent = check(laterContact, prior);
    const away = check(otherStep, sent);
    const back = check({ automations: laterContact.automations }, away);

    expect(sent).toMatchObject([{ decision: followUp, progressed: false }]);
    expect(away[0]?.pending).toEqual([unresolved]);
    expect(back).toMatchObject([{ decision: review, ...unresolved, progressed: false }]);
  });

  test.each([
    { automations: [STATUS, work] },
    { automations: [{ ...work, id: WAKE }] },
    { ...laterContact, progress: true },
  ])("retires the contact with verified work on or after it %j", (patch) => {
    const resolved = check({ ...absorbed, ...patch });
    const replay = check({ contacts: [WAKE] }, resolved);
    const away = check(otherStep, replay);

    expect(resolved).toMatchObject([{ decision: QUIET, progressed: true }]);
    expect(replay).toMatchObject([{ decision: QUIET, progressed: true }]);
    expect(away[0]?.pending).toEqual([]);
    expect(check({}, away)).toMatchObject([{ decision: CHECK, contacts: [] }]);
  });

  test("keeps a contact outside the observed turns for review", () => {
    const sent = check({ contacts: [WAKE] });
    const ambiguous = check({ automations: [work] }, sent);
    const away = check(otherStep, ambiguous);

    expect(ambiguous).toMatchObject([{ decision: review, progressed: false }]);
    expect(check({}, away)).toMatchObject([{ decision: review, contacts: [WAKE] }]);
  });

  test.each([{ receiver: "running" }, { executor: "active" }])(
    "stays quiet while busy but rechecks the later receipt when idle %j",
    (busy) => {
      const active = check({ ...laterContact, ...busy });

      expect(active).toMatchObject([{ decision: QUIET, progressed: false, followed: false }]);
      expect(check(laterContact, active)[0]?.decision).toBe(followUp);
    }
  );

  test("does not carry a resolution forward when a second contact is appended", () => {
    const prior = check({ contacts: [work.id], automations: [work] });
    const contacts = [work.id, WAKE];
    const again = check({ ...laterContact, contacts }, prior);
    const away = check(otherStep, again);

    expect(again).toMatchObject([{ decision: INVESTIGATE, failed: true, progressed: false }]);
    expect(check({}, away)).toMatchObject([{ decision: INVESTIGATE, contacts, failed: true }]);
  });

  test("keeps the resolution of an exact receipt replay across an ordinary reply", () => {
    const resolved = check({ ...absorbed, progress: true });
    const replay = check({ ordinary: OTHER, contacts: [WAKE] }, resolved);

    expect(replay).toMatchObject([{ decision: QUIET, progressed: true, contacts: [WAKE] }]);
    expect(check({ ordinary: OTHER }, resolved)[0]?.decision).toBe(CHECK);
  });

  test("keeps multiple receipts when one cannot be placed before the work", () => {
    const contacts = [OTHER, WAKE];
    const unknown = check({ contacts, automations: [STATUS, work] });
    const away = check(otherStep, unknown);

    expect(unknown).toMatchObject([{ decision: INVESTIGATE, progressed: false }]);
    expect(check({}, away)).toMatchObject([{ decision: INVESTIGATE, failed: true, contacts }]);
  });

  test.each([
    { contacts: [work.id, WAKE] },
    { contacts: [WAKE, TURN] },
    { contacts: [WAKE, OTHER, TURN] },
    { contacts: [WAKE, TURN], progress: true },
  ])("rejects conflicting order among known contact turns %j", (patch) => {
    const conflict = check({ ...patch, automations: [STATUS, work] });

    expect(conflict).toMatchObject([
      { decision: UNCERTAIN, contradictory: true, progressed: false, contacts: patch.contacts },
    ]);
    expect(check(otherStep, conflict)[0]?.decision).toBe(UNCERTAIN);
  });

  test("checks restored failed receipts before accepting reordered work", async () => {
    const contacts = [work.id, WAKE];
    const failed = check({ ...laterContact, contacts });
    const away = check(otherStep, failed);
    const input = { observations: [{ ...current, automations: [STATUS, work] }], previous: away };

    const back = await runContinuity(JSON.stringify(register), JSON.stringify(input));

    expect(failed[0]?.decision).toBe(INVESTIGATE);
    expect(back).toMatchObject([
      { decision: UNCERTAIN, contradictory: true, failed: true, progressed: false, contacts },
    ]);
    expect(check({}, back)[0]?.decision).toBe(UNCERTAIN);
  });

  test("does not reuse a prior resolution when the known contact order conflicts", () => {
    const contacts = [work.id, WAKE];
    const resolved = check({ ...laterContact, contacts, progress: true });
    const replay = check({ automations: [STATUS, work] }, resolved);

    expect(resolved[0]?.progressed).toBe(true);
    expect(replay).toMatchObject([{ decision: UNCERTAIN, progressed: false, contacts }]);
  });

  test("allows repeated sends on a single turn in chronological order", () => {
    const contacts = [TURN, WAKE, WAKE];
    const failed = check({ contacts, automations: [STATUS] });
    const resolved = check({ automations: [STATUS, work] }, failed);

    expect(failed).toMatchObject([{ decision: INVESTIGATE, contacts }]);
    expect(resolved).toMatchObject([{ decision: QUIET, progressed: true, contacts }]);
  });

  test("accepts later work for contacts on the ordinary turn and a status wake", () => {
    const sent = check({ contacts: [TURN, WAKE], automations: [STATUS] });
    const resolved = check({ automations: [STATUS, work] }, sent);

    expect(sent[0]?.decision).toBe(INVESTIGATE);
    expect(resolved).toMatchObject([{ decision: QUIET, progressed: true }]);
    expect(check(otherStep, resolved)[0]?.pending).toEqual([]);
  });

  test("keeps outstanding contact history scoped to its holder", () => {
    const previous = check(otherStep, check(laterContact));
    const next = checkContinuity(
      { [AREA]: { ...owner, holder: OTHER } },
      { observations: [{ ...current, holder: OTHER }], previous }
    );

    expect(previous[0]?.pending).toEqual([unresolved]);
    expect(next).toMatchObject([{ decision: CHECK, pending: [], contacts: [] }]);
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

// Synthetic metadata only. Evidence arrives newest first, while rollouts are chronological.
const DESIGN = "00000000-1111-4222-8333-000000000001";
const RULES = "00000000-1111-4222-8333-000000000002";
const FIRST = "00000000-1111-4222-8333-000000000003";
const SECOND = "00000000-1111-4222-8333-000000000004";
const THIRD = "00000000-1111-4222-8333-000000000005";
const MESSAGE = "app_tool_send_message";
const SCHEDULE = "automation_heartbeat_scheduled";
const PRIVATE = "private-marker";
const META = { type: "session_meta", payload: { id: DESIGN } };
const RUN = {
  type: "response_item",
  payload: { type: "function_call_output", name: "automation_run" },
};
const queued = {
  type: "response_item",
  payload: {
    type: "message",
    role: "user",
    internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
  },
};
const event = (type: string, turn_id: string, turn_trigger?: string) => ({
  type: "event_msg",
  payload: { type, turn_id, turn_attribution: { turn_trigger } },
});
const start = (turn: string, trigger = MESSAGE) => event("task_started", turn, trigger);
const end = (turn: string) => event("task_complete", turn);
const records = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row));
const history = [start(FIRST), end(FIRST), start(SECOND, SCHEDULE), RUN, queued, end(SECOND)];
const design = { area: "design", holder: DESIGN };
const unverified = { ...design, uncertain: "unverified turn source" };
const entry = { holder: DESIGN, completed: [SECOND, FIRST] };
const active = { ...owner, holder: DESIGN };
const owners = { design: active };

function boundaries(rows: unknown[], threads: unknown[] = [entry], suffix = "") {
  return runContinuity(JSON.stringify(owners), JSON.stringify({ threads }), () => [
    ...records(META, ...rows),
    ...(suffix ? [suffix] : []),
  ]);
}

describe("native goal continuation", () => {
  const goal = "goal";
  const goalKind = "goal.internal_context";
  const setup = { type: "response_item", payload: { type: "message", role: "developer" } };
  const objective = {
    type: "response_item",
    payload: { type: "function_call_output", namespace: "agent", name: "goal_objective" },
  };
  const context = {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      internal_chat_message_metadata_passthrough: { content_item_kinds: [goalKind] },
    },
  };
  const goalStart = [start(SECOND, goal), setup, objective, context];
  const initialGoal = [start(FIRST, goal), objective, context, end(FIRST)];
  const binding = (turn_id: string) => ({ type: "turn_context", payload: { turn_id } });
  const resumed = [start(SECOND, goal), binding(SECOND), context];

  test("recognizes a consecutive goal that does not repeat the objective", async () => {
    const prior = [{ holder: DESIGN, completed: [FIRST] }];
    const rows = [...initialGoal, ...resumed];
    expect(await boundaries(rows, prior)).toEqual([
      { ...design, ordinary: FIRST, automations: [] },
    ]);
    expect(await boundaries([...rows, end(SECOND)])).toEqual([
      { ...design, ordinary: SECOND, automations: [] },
    ]);
  });

  test("requires an immediately preceding verified goal for a context-only start", async () => {
    for (const earlier of [
      [start(FIRST), end(FIRST)],
      [start(FIRST, goal), context, end(FIRST)],
      [start(FIRST, goal), objective, context, RUN, end(FIRST)],
      [start(FIRST, SCHEDULE), RUN, end(FIRST)],
      [...initialGoal, start(THIRD, goal), event("turn_aborted", THIRD)],
      [...initialGoal, queued],
    ]) {
      expect(await boundaries([...earlier, ...resumed, end(SECOND)])).toEqual([unverified]);
    }
  });

  test("requires a bound first response and excludes later contradictory goal evidence", async () => {
    for (const items of [
      [context],
      [context, binding(SECOND)],
      [binding(SECOND), queued, context],
      [binding(SECOND), setup, context],
      [binding(SECOND), context, objective],
      [binding(SECOND), context, context],
      [binding(SECOND), context, RUN],
    ]) {
      const rows = [...initialGoal, start(SECOND, goal), ...items, end(SECOND)];
      expect(await boundaries(rows)).toEqual([unverified]);
    }
    const wrong = [...initialGoal, start(SECOND, goal), binding(FIRST), context, end(SECOND)];
    expect(await boundaries(wrong)).toEqual([
      { ...design, uncertain: "inconsistent turn metadata" },
    ]);
  });

  test("rejects repeated, unbound or late bindings on a context-only goal", async () => {
    const unbound = { type: "turn_context", payload: {} };
    const bound = binding(SECOND);
    for (const items of [
      [bound, bound, context],
      [unbound, bound, context],
      [bound, unbound, context],
      [bound, context, unbound],
      [bound, context, bound],
    ]) {
      const rows = [...initialGoal, start(SECOND, goal), ...items, end(SECOND)];
      expect(await boundaries(rows)).toEqual([unverified]);
    }
  });

  const compacted = {
    type: "compacted",
    payload: { window_id: "next", window_number: 2, replacement_history: [] },
  };
  const world = { type: "world_state", payload: { full: true, state: {} } };

  test("a complete compaction refresh preserves an already bound goal", async () => {
    const refresh = [compacted, world, binding(SECOND)];
    const rows = [...initialGoal, ...resumed, ...refresh, ...refresh, end(SECOND)];
    expect(await boundaries(rows)).toEqual([{ ...design, ordinary: SECOND, automations: [] }]);
  });

  test("a partial or broken compaction cannot explain another binding", async () => {
    const bound = binding(SECOND);
    for (const items of [
      [world, bound],
      [compacted, bound],
      [compacted, world, setup, bound],
      [compacted, world, bound, bound],
      [compacted, world, { type: "turn_context", payload: {} }],
      [{ ...compacted, payload: {} }, world, bound],
      [compacted, { ...world, payload: {} }, bound],
    ]) {
      expect(await boundaries([...initialGoal, ...resumed, ...items, end(SECOND)])).toEqual([
        unverified,
      ]);
    }
  });

  const malformed = {
    ...context,
    payload: { ...context.payload, internal_chat_message_metadata_passthrough: [] },
  };

  test.each([goal, "queue"])("malformed %s metadata affects only its own turn", async (trigger) => {
    const rows = [start(FIRST), end(FIRST), start(SECOND, trigger), malformed];
    expect(await boundaries(rows, [{ holder: DESIGN, completed: [FIRST] }])).toEqual([
      { ...design, ordinary: FIRST, automations: [] },
    ]);
    expect(await boundaries([...rows, end(SECOND)])).toEqual([unverified]);
  });

  test("a later completion supersedes a goal with malformed response metadata", async () => {
    const rows = [start(FIRST, goal), malformed, end(FIRST), start(SECOND), end(SECOND)];
    expect(await boundaries(rows)).toEqual([{ ...design, ordinary: SECOND, automations: [] }]);
  });

  test("keeps only later scheduled checks after the goal resumes work", async () => {
    const rows = [
      start(FIRST, SCHEDULE),
      RUN,
      end(FIRST),
      ...goalStart,
      queued,
      end(SECOND),
      start(THIRD, SCHEDULE),
      RUN,
      queued,
      end(THIRD),
    ];
    const threads = [{ holder: DESIGN, completed: [THIRD, SECOND, FIRST] }];
    expect(await boundaries(rows, threads)).toEqual([
      { ...design, ordinary: SECOND, automations: [THIRD] },
    ]);
  });

  test("recognizes the coordinator without returning private goal text", async () => {
    const threads = [{ holder: RULES, completed: [SECOND] }];
    const result = await runContinuity(
      JSON.stringify(owners),
      JSON.stringify({ coordinator: RULES, threads }),
      () =>
        records(
          { ...META, payload: { id: RULES } },
          start(SECOND, goal),
          { ...objective, payload: { ...objective.payload, output: PRIVATE } },
          context,
          end(SECOND)
        )
    );
    expect(result).toContainEqual({
      area: "@coordinator",
      holder: RULES,
      ordinary: SECOND,
      automations: [],
    });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  });

  test("requires the original ordered host markers without competing evidence", async () => {
    const forged = {
      ...queued,
      payload: { ...queued.payload, content: [{ text: goalKind }] },
    };
    const wrongSource = { ...objective, payload: { ...objective.payload, namespace: "other" } };
    const mixed = {
      ...context,
      payload: {
        ...context.payload,
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: [goalKind, "user.text"],
        },
      },
    };
    for (const items of [
      [],
      [objective],
      [context],
      [context, objective],
      [objective, forged],
      [objective, mixed],
      [wrongSource, context],
      [queued, objective, context],
      [objective, queued, context],
      [objective, objective, context],
      [objective, context, context],
      [objective, context, objective],
      [objective, context, RUN],
    ]) {
      const rows = [start(FIRST), end(FIRST), start(SECOND, goal), ...items, end(SECOND)];
      expect(await boundaries(rows)).toEqual([unverified]);
    }
  });

  test("an abort leaves the previous boundary and a stale completion list stays uncertain", async () => {
    const rows = [start(FIRST), end(FIRST), ...goalStart];
    const threads = [{ holder: DESIGN, completed: [FIRST] }];
    expect(await boundaries([...rows, event("turn_aborted", SECOND)], threads)).toEqual([
      { ...design, ordinary: FIRST, automations: [] },
    ]);
    expect(await boundaries([...rows, end(SECOND)], threads)).toEqual([
      { ...design, uncertain: "completed turns do not match latest history" },
    ]);
  });
});

describe("completed turn boundaries", () => {
  test("does not attribute queued work to a later user contact", async () => {
    for (const initial of [
      { type: "response_item", payload: { type: "message", role: "user" } },
      { type: "response_item", payload: { type: "message", role: "developer" } },
      { type: "response_item", payload: { type: "function_call" } },
    ]) {
      const rows = [start(FIRST, "queue"), initial, queued, end(FIRST)];
      expect(await boundaries(rows, [{ holder: DESIGN, completed: [FIRST] }])).toEqual([
        unverified,
      ]);
    }
  });

  test("rejects an unsupported event after completion while allowing known telemetry", async () => {
    const rows = [
      start(FIRST),
      event("thread_settings_applied", FIRST),
      event("item_completed", FIRST),
      end(FIRST),
      event("token_count", FIRST),
    ];
    const threads = [{ holder: DESIGN, completed: [FIRST] }];
    expect(await boundaries(rows, threads)).toEqual([
      { ...design, ordinary: FIRST, automations: [] },
    ]);
    expect(await boundaries([...rows, event("future_lifecycle", SECOND)], threads)).toEqual([
      { ...design, uncertain: expect.any(String) },
    ]);
  });

  test("a nonregular continuation invalidates its original without following it or excluding other owners", () => {
    const opened: string[] = [];
    const prefix = "rollout-2030-01-01T00-00-00-";
    const file = (name: string, regular = true) => ({
      name: `${prefix + name}.jsonl`,
      isFile: () => regular,
      isDirectory: () => false,
    });
    const reader = rolloutReader("/fake", {
      isDirectory: () => true,
      entries: () => [file(DESIGN), file(`${DESIGN}_${FIRST}`, false), file(RULES)],
      read: (path: string) => {
        opened.push(path);
        return records(META);
      },
    });
    expect(() => reader(DESIGN)).toThrow("missing, unreadable or malformed rollout");
    expect([...reader(RULES)]).toEqual(records(META));
    expect(opened).toEqual([`/fake/sessions/${prefix}${RULES}.jsonl`]);
  });

  test("rejects resumed or ambiguous rollouts even if the original is absent", () => {
    const prefix = `rollout-2030-01-01T00-00-00-${DESIGN}`;
    const original = `${prefix}.jsonl`;
    const continuation = `${prefix}_${RULES}.jsonl`;
    expect(rolloutIndex([original]).get(DESIGN)).toBe(original);
    for (const files of [[continuation], [original, continuation], [original, original]]) {
      expect(rolloutIndex(files).get(DESIGN)).toBeNull();
    }
  });

  test("keeps coordinator uncertainty visible on invalid input without reading any rollouts", async () => {
    const result = await runContinuity(
      JSON.stringify(owners),
      JSON.stringify({ coordinator: RULES, threads: PRIVATE }),
      () => {
        throw new Error(PRIVATE);
      }
    );
    expect(result).toEqual([
      { ...design, uncertain: "invalid request" },
      { area: "@coordinator", holder: RULES, uncertain: "invalid request" },
    ]);
  });

  test("retains message starts after compaction and counts scheduled checks with contacts chronologically", async () => {
    const rows = [
      start(FIRST),
      { type: "turn_context", payload: { turn_id: FIRST } },
      { type: "inter_agent_communication_metadata", payload: {} },
      { type: "world_state", payload: {} },
      { type: "token_usage_record", payload: {} },
      { type: "compacted", payload: {} },
      end(FIRST),
      ...history.slice(2),
      start(THIRD, SCHEDULE),
      RUN,
      end(THIRD),
    ];
    const result = await boundaries(rows, [{ holder: DESIGN, completed: [THIRD, SECOND, FIRST] }]);
    expect(result).toEqual([{ ...design, ordinary: FIRST, automations: [SECOND, THIRD] }]);
  });

  test("ignores one open turn and aborted work after the latest ordinary turn", async () => {
    const rows = [
      ...history,
      start(THIRD, "queue"),
      queued,
      end(THIRD),
      start(RULES),
      event("turn_aborted", RULES),
      start(DESIGN),
    ];
    expect(await boundaries(rows, [{ holder: DESIGN, completed: [THIRD] }])).toEqual([
      { ...design, ordinary: THIRD, automations: [] },
    ]);
  });

  test("reads only active Codex owners and explicit coordinator", async () => {
    const read: string[] = [];
    const result = await runContinuity(
      JSON.stringify({ ...owners, other: { ...owner, app: "claude" } }),
      JSON.stringify({
        coordinator: RULES,
        threads: [entry, { holder: RULES, completed: [THIRD] }],
      }),
      (id: string) => {
        read.push(id);
        return id === DESIGN
          ? records(META, ...history)
          : records({ ...META, payload: { id } }, start(THIRD), end(THIRD));
      }
    );
    expect(read).toEqual([DESIGN, RULES]);
    expect(result).toEqual([
      { ...design, ordinary: FIRST, automations: [SECOND] },
      expect.objectContaining({ area: "other", uncertain: expect.any(String) }),
      { area: "@coordinator", holder: RULES, ordinary: THIRD, automations: [] },
    ]);
  });

  test("rejects stale, reordered, duplicate, mismatched or partial observations", async () => {
    for (const completed of [
      [FIRST],
      [FIRST, SECOND],
      [SECOND, SECOND],
      [THIRD, FIRST],
      [SECOND],
      [],
    ]) {
      expect(await boundaries(history, [{ holder: DESIGN, completed }])).toEqual([
        { ...design, uncertain: expect.any(String) },
      ]);
    }
    expect(await boundaries(history, [entry, entry])).toEqual([
      { ...design, uncertain: expect.any(String) },
    ]);
  });

  test("rejects uncorroborated, conflicting, malformed and unsupported evidence without emitting private data", async () => {
    for (const rows of [
      [start(FIRST, "queue"), end(FIRST)],
      [start(FIRST, "unsupported"), end(FIRST)],
      [start(FIRST, SCHEDULE), end(FIRST)],
      [start(FIRST), RUN, end(FIRST)],
      [start(FIRST), { type: "turn_context", payload: { turn_id: SECOND } }, end(FIRST)],
      [start(FIRST), end(SECOND)],
      [start(FIRST), end(FIRST), end(FIRST)],
      [start(FIRST), end(FIRST), { ...META, payload: { id: RULES } }],
      [end(FIRST)],
      [start(FIRST), end(FIRST), { type: PRIVATE }],
    ]) {
      expect(await boundaries(rows, [{ holder: DESIGN, completed: [FIRST] }])).toEqual([
        { ...design, uncertain: expect.any(String) },
      ]);
    }
    const result = await boundaries(history, [entry], PRIVATE);
    expect(result).toEqual([{ ...design, uncertain: expect.any(String) }]);
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  });
});
