import { describe, expect, test } from "bun:test";
import { flat, isShortText, read, SHORT_TEXTS } from "./always-loaded-text";

const RULE_SOURCE = ".minsky/rules/work-completion.mdc";
const RULE_CURSOR = ".cursor/rules/work-completion.mdc";

// The old keyword patterns passed after deleting the recommendation and the link.
// Pin each actionable clause in its own section, allowing Markdown to rewrap it.
const common = {
  filing: "File each operator decision as a self-contained Ask",
  oneForm: "In Codex the filed Ask is the only form.",
  noCard:
    "Never add a native response card on pending returns, retries, status updates or renewals.",
  checkId: "Verify each exact ID and current state before presenting.",
  noSnapshot: "A pending snapshot proves neither need nor permission.",
  noRepeat: "Answered? Don't ask again.",
  claimOnce: "Finish any required original wait and claim once.",
  reportOnly: "Uncertain or unreadable? Report only.",
  keepReceipt: "Retain ID, receipt and limits.",
  noDecision: "Don't ask again, refile, drop it or act.",
  ignoreLate:
    "Stale cards and duplicate or contrary late replies cannot reopen it, authorize action or answer another Ask.",
  retireCopy: "Retire only the exact copy by a verified method, else mark it settled in chat.",
  keepAsk: "Never cancel the real Ask to hide it.",
  newDirection: "Honor new instructions separately.",
  standalone: "Standalone questions are unaffected.",
  plainLinkedQuestion:
    "If he's away, explain on return. On first mention or repeat (status requests too), give each open Ask in plain chat text with live link, question, reason, options, recommendation and what waits. No bare links.",
  repeatLimits:
    "Repeat only if he asks, facts change or he returns after three or more reports, once each time.",
  numbered:
    "For several, one numbered list, one linked Ask per item, plain or lettered options below. No second numbered list.",
  inventory:
    "Before blocking, recheck the whole request and earlier unfinished work, even items missing from both work lists.",
  dependentOnly: "Hold only dependent work.",
  startIndependent: "Start independent work here or via an authorized worker.",
  verifyPickup: "Verify pickup beyond preparation.",
  noDuplicate: "Never duplicate work or bypass pauses.",
};

const shortGuide = {
  ...common,
  blocksAll: "If his answer gates all remaining work or Claude will act",
  renewNow: "While `wait.status` is `pending`, renew immediately",
  singlePath: "Keep one resumption path.",
  ownerOnly: "Only the owner acts once on the claimed choice.",
  claimRequired:
    "Missing receipt, lost claim reply or unarmed wait? Stop. Read by ID only to report. Require a successful claim or his separate explicit confirmation.",
  identityChange: "Uncertain or unreadable? Report only.",
  respectPause: "Never duplicate work or bypass pauses.",
};
const fullGuide: typeof shortGuide = {
  ...common,
  blocksAll: "When the answer gates all remaining work, or a Claude chat will act on it",
  renewNow: "While `wait.status` is `pending`, immediately renew",
  singlePath: "one active receipt/owner and one resumption path.",
  ownerOnly: "Only the owner acts, once, on the claimed operator choice.",
  claimRequired:
    "On a missing receipt, lost claim reply or unarmed wait, stop. Reconcile by id for reporting only. Proceed only after a successful claim or separate explicit operator confirmation.",
  identityChange:
    "If the ID, owner, route, question or receipt changes, withhold both a new request for a decision and the gated action.",
  respectPause: "An explicit global pause forbids new starts.",
};

type Outcome = keyof typeof shortGuide;
const LINKED_QUESTION = "plainLinkedQuestion";

interface Walkthrough {
  readonly events: ReadonlyArray<`${string} ${string}`>;
  readonly expected: Readonly<Record<string, readonly Outcome[]>>;
}

// Static clause coverage for each situation. Order and ID behavior are checked separately below.
const coverageExamples: readonly Walkthrough[] = [
  {
    events: ["A filed", "A answered in Cockpit", "A old create says pending"],
    expected: {
      A: ["filing", "oneForm", "checkId", "noSnapshot", "claimOnce", "noRepeat", "noCard"],
    },
  },
  {
    events: ["A pending", "A restart returns an old pending snapshot", "A read-back unavailable"],
    expected: {
      A: ["checkId", "noSnapshot", "reportOnly", "keepReceipt", "noDecision"],
    },
  },
  {
    events: ["A unverified ID", "B open", "A receipt lost"],
    expected: {
      A: ["keepReceipt", "noDecision", "claimRequired"],
      B: [LINKED_QUESTION, "repeatLimits", "oneForm"],
    },
  },
  {
    events: [
      "A answered elsewhere",
      "B open",
      "C open",
      "A contrary reply on a stale card",
      "WORK invited update misses independent item in both lists",
    ],
    expected: {
      A: ["noRepeat", "ignoreLate", "retireCopy", "keepAsk"],
      B: ["checkId", LINKED_QUESTION, "numbered", "repeatLimits"],
      C: ["checkId", LINKED_QUESTION, "numbered", "repeatLimits"],
      WORK: ["inventory", "startIndependent", "verifyPickup"],
    },
  },
  {
    events: ["B open on fresh read", "B closes before display"],
    expected: {
      B: ["oneForm", "noCard", "ignoreLate", "checkId"],
    },
  },
  {
    events: ["A claimed once", "A same reply on lingering card", "A new user direction"],
    expected: {
      A: ["ignoreLate", "retireCopy", "keepAsk", "newDirection"],
    },
  },
  {
    events: [
      "WORK other item prepared only",
      "B pending",
      "WORK worker unavailable but parent eligible",
    ],
    expected: {
      B: ["dependentOnly"],
      WORK: ["inventory", "startIndependent", "verifyPickup"],
    },
  },
  {
    events: ["WORK worker started", "B one branch waiting", "WORK status-only wake"],
    expected: {
      B: ["dependentOnly", "blocksAll"],
      WORK: ["verifyPickup", "noDuplicate"],
    },
  },
  {
    events: ["WORK independent item missing from both lists", "WORK global pause"],
    expected: {
      WORK: ["inventory", "respectPause"],
    },
  },
  {
    events: ["B sole dependency", "B pending renewal", "B ready"],
    expected: {
      B: ["renewNow", "singlePath", "claimOnce", "ownerOnly", "blocksAll"],
    },
  },
  {
    events: ["B unarmed wait or claim lost"],
    expected: {
      B: ["claimRequired", "reportOnly", "noDecision"],
    },
  },
  {
    events: ["CHAT standalone question"],
    expected: {
      CHAT: ["standalone"],
    },
  },
  {
    events: [
      "A open at first check",
      "A ownership, route, question or receipt changes",
      "A late typed reply",
      "B other ID still open",
    ],
    expected: {
      A: ["checkId", "reportOnly", "keepReceipt", "identityChange", "noDecision"],
      B: ["checkId", LINKED_QUESTION, "oneForm"],
    },
  },
];

function section(text: string, short: boolean): string {
  const start = short ? "## 2. Writing to him" : "## Blocking operator Asks";
  const end = short ? "## 3. What you say is true" : "## External self-resolving waits";
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`Missing section ${start} or boundary ${end}`);
  return flat(text.slice(from, to));
}

function missing(text: string, guide: typeof shortGuide, outcomes: readonly Outcome[]): Outcome[] {
  return outcomes.filter((outcome) => !text.includes(guide[outcome]));
}

// These are offline decisions under the written protocol, not calls to Asks.
// The ledger is independent of delivery order. Pending and status events must
// consult it by ID. Only an instruction present in this artifact can justify a step.
type State = "open" | "answered" | "unreadable";
type Event = readonly [string, State | "pending" | "status" | "late reply" | "away"];
function walkthrough(body: string, guide: typeof shortGuide, events: readonly Event[]): string[] {
  const ledger = new Map<string, State>();
  const claimed = new Set<string>();
  const explained = new Set<string>();
  const steps: string[] = [];
  for (const [id, event] of events) {
    function requireClauses(...keys: Outcome[]) {
      const absent = missing(body, guide, keys);
      if (absent.length) throw new Error(`${id} at ${event} missing ${absent.join(", ")}`);
    }
    if (event === "open" || event === "answered" || event === "unreadable") {
      ledger.set(id, event);
      continue;
    }
    if (event === "late reply") {
      requireClauses("ignoreLate", "retireCopy", "keepAsk");
      steps.push(`${id} ignore`);
      continue;
    }
    requireClauses("oneForm", "checkId", "noCard");
    if (event === "pending") requireClauses("noSnapshot");
    const current = ledger.get(id);
    if (current === "answered") {
      requireClauses("noRepeat", "claimOnce", "ownerOnly");
      if (!claimed.has(id)) steps.push(`${id} claim once`);
      claimed.add(id);
    } else if (current !== "open") {
      requireClauses("reportOnly", "keepReceipt", "noDecision");
      steps.push(`${id} report only`);
    } else if (event === "away") {
      requireClauses("filing", LINKED_QUESTION);
      steps.push(`${id} defer explanation`);
    } else if (!explained.has(id) || event === "status") {
      requireClauses(LINKED_QUESTION, "repeatLimits");
      steps.push(`${id} full explanation`);
      explained.add(id);
    }
  }
  return steps;
}

test("the communication rule keeps the filed record and the return exception", () => {
  const rule = flat(read(".minsky/rules/communication-contract.mdc"));
  const rationale = flat(read("docs/rules-rationale/communication-contract.md"));
  expect(rule).toContain("The ask is the record of a question.");
  expect(rule).toContain("also write the whole question in the chat");
  expect(rule).toContain(
    "Repeat it only when they ask, its facts change, or they return after three or more reports, once each time."
  );
  expect(rationale).toContain(
    "While the principal is away, the ask alone is enough; the question is written out when they are back."
  );
});

const surfaces = [
  ...SHORT_TEXTS.map(([name, text]) => ({ name, text, short: true })),
  ...["AGENTS.md", "CLAUDE.md", RULE_SOURCE, RULE_CURSOR].map((name) => ({
    name,
    text: read(name),
    short: isShortText(name),
  })),
];

for (const { name, text, short } of surfaces) {
  describe(name, () => {
    const body = section(text, short);
    const guide = short ? shortGuide : fullGuide;

    if (short) {
      test("the timed progress line names both current work and its status", () => {
        const line = text.split("\n").find((row) => row.includes("15 tool calls"));
        expect(line).toContain("give one line on current work and its status");
        expect(line).toContain("every 10 min or 15 tool calls, whichever comes first.");
        expect(line).toContain("Report blockers and plan-changing findings at once.");
      });
    }

    test("delivers the full protocol, including recovery and the scope of a wait", () => {
      for (const clause of Object.values(guide)) expect(body).toContain(clause);
      expect(body).toContain("claim: true");
      expect(body).toContain("Four lines each outside the budget.");
      if (short) {
        expect(body).toContain("Antigravity");
        expect(body).toContain("After partial answers name the rest in one line.");
      } else {
        expect(body).toContain(
          "If one closes just after the status read, the explanation may be stale but gives no second way to answer."
        );
        expect(body).toContain("If a worker is unavailable, start what you can in the parent.");
        expect(body).toContain("Verify an active worker without another launch.");
      }
    });

    for (const { events, expected } of coverageExamples) {
      const sequence = events.join(" → ");
      test(`clause coverage for ${sequence}`, () => {
        const ids = new Set(events.map((event) => event.slice(0, event.indexOf(" "))));
        expect(new Set(Object.keys(expected))).toEqual(ids);
        for (const [id, outcomes] of Object.entries(expected)) {
          expect(missing(body, guide, outcomes), `${id} after ${sequence}`).toEqual([]);
        }
      });
    }

    test("on return explain only the decision still open, even before any reply", () => {
      const away: Event[] = [
        ["A", "open"],
        ["A", "away"],
      ];
      expect(walkthrough(body, guide, [...away, ["A", "status"]])).toEqual([
        "A defer explanation",
        "A full explanation",
      ]);
      expect(walkthrough(body, guide, [...away, ["A", "answered"], ["A", "status"]])).toEqual([
        "A defer explanation",
        "A claim once",
      ]);
    });

    test("an answer before the pending return suppresses the initial question", () => {
      const answer: Event = ["A", "answered"];
      const pending: Event = ["A", "pending"];
      const start: Event = ["A", "open"];
      expect(walkthrough(body, guide, [start, answer, pending, pending])).toEqual(["A claim once"]);
      expect(walkthrough(body, guide, [start, pending, answer, pending])).toEqual([
        "A full explanation",
        "A claim once",
      ]);
    });

    test("requested status without a reply explains only the open ID, even on repeat", () => {
      function report(open: string, unknown: string) {
        return walkthrough(body, guide, [
          ["A", "answered"],
          [open, "open"],
          [unknown, "unreadable"],
          [open, "pending"],
          ["A", "late reply"],
          [open, "pending"],
          ["A", "status"],
          ["B", "status"],
          ["C", "status"],
        ]);
      }
      expect(report("B", "C")).toEqual([
        "B full explanation",
        "A ignore",
        "A claim once",
        "B full explanation",
        "C report only",
      ]);
      expect(report("C", "B")).toEqual([
        "C full explanation",
        "A ignore",
        "A claim once",
        "B report only",
        "C full explanation",
      ]);
      // A request for status is not an answer. Restore the old condition as a negative control.
      const conditional = body.replace(
        "On first mention or repeat (status requests too), give",
        "While he is replying, give"
      );
      expect(() =>
        walkthrough(conditional, guide, [
          ["B", "open"],
          ["B", "status"],
        ])
      ).toThrow("B at status missing plainLinkedQuestion");
    });

    // A ban on bare links cannot replace the details of the question.
    test("detects lost safeguards and incomplete questions", () => {
      const omissions: ReadonlyArray<readonly [Outcome, string]> = [
        ["oneForm", "the only form"],
        ["noCard", "status updates"],
        ["retireCopy", "verified method"],
        ["inventory", "earlier unfinished work"],
        ["dependentOnly", "only dependent work"],
        ["reportOnly", "unreadable"],
        ["noDecision", "Don't ask again, refile"],
        ["repeatLimits", "he returns"],
        ["blocksAll", "all remaining work"],
        [LINKED_QUESTION, "explain on return"],
        [LINKED_QUESTION, "first mention or repeat"],
        [LINKED_QUESTION, "status requests too"],
        [LINKED_QUESTION, "plain chat text"],
        [LINKED_QUESTION, "live link"],
        [LINKED_QUESTION, "question,"],
        [LINKED_QUESTION, "reason,"],
        [LINKED_QUESTION, "options,"],
        [LINKED_QUESTION, "recommendation"],
        [LINKED_QUESTION, "what waits"],
        ["numbered", "one linked Ask per item"],
      ];
      for (const [outcome, phrase] of omissions) {
        const clause = guide[outcome];
        const altered = body.replace(clause, clause.replace(phrase, ""));
        expect(altered).not.toEqual(body);
        expect(missing(altered, guide, [outcome])).toEqual([outcome]);
      }
    });
  });
}
