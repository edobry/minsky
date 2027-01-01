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
    "While he is replying, write each open Ask as chat text with its live link, question, reason, options, recommendation and what waits. A link alone won't do.",
  repeatLimits:
    "Repeat only if he asks, facts change or he returns after three or more reports, once each time.",
  numbered:
    "For several, use one numbered list, one linked Ask per item, options lettered or plain beneath. No second numbered list.",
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
  readonly events: ReadonlyArray<{ id: string; observation: string }>;
  readonly expected: Readonly<Record<string, readonly Outcome[]>>;
}

// Each sequence describes the observations in arrival order. The expected outcome
// for each ID names the instructions the reader needs at that point. We verify
// the instructions actually delivered, not a mock client or the live Asks service.
const walkthroughs: readonly Walkthrough[] = [
  {
    events: [
      { id: "A", observation: "filed" },
      { id: "A", observation: "answered in Cockpit" },
      { id: "A", observation: "old create says pending" },
    ],
    expected: {
      A: ["filing", "oneForm", "checkId", "noSnapshot", "claimOnce", "noRepeat", "noCard"],
    },
  },
  {
    events: [
      { id: "A", observation: "pending" },
      { id: "A", observation: "restart returns an old pending snapshot" },
      { id: "A", observation: "read-back unavailable" },
    ],
    expected: {
      A: ["checkId", "noSnapshot", "reportOnly", "keepReceipt", "noDecision"],
    },
  },
  {
    events: [
      { id: "A", observation: "unverified ID" },
      { id: "B", observation: "open" },
      { id: "A", observation: "receipt lost" },
    ],
    expected: {
      A: ["keepReceipt", "noDecision", "claimRequired"],
      B: [LINKED_QUESTION, "repeatLimits", "oneForm"],
    },
  },
  {
    events: [
      { id: "A", observation: "answered elsewhere" },
      { id: "B", observation: "open" },
      { id: "C", observation: "open" },
      { id: "A", observation: "contrary reply on a stale card" },
      { id: "WORK", observation: "invited update misses independent item in both lists" },
    ],
    expected: {
      A: ["noRepeat", "ignoreLate", "retireCopy", "keepAsk"],
      B: ["checkId", LINKED_QUESTION, "numbered", "repeatLimits"],
      C: ["checkId", LINKED_QUESTION, "numbered", "repeatLimits"],
      WORK: ["inventory", "startIndependent", "verifyPickup"],
    },
  },
  {
    events: [
      { id: "B", observation: "open on fresh read" },
      { id: "B", observation: "closes before display" },
    ],
    expected: {
      B: ["oneForm", "noCard", "ignoreLate", "checkId"],
    },
  },
  {
    events: [
      { id: "A", observation: "claimed once" },
      { id: "A", observation: "same reply on lingering card" },
      { id: "A", observation: "new user direction" },
    ],
    expected: {
      A: ["ignoreLate", "retireCopy", "keepAsk", "newDirection"],
    },
  },
  {
    events: [
      { id: "WORK", observation: "other item prepared only" },
      { id: "B", observation: "pending" },
      { id: "WORK", observation: "worker unavailable but parent eligible" },
    ],
    expected: {
      B: ["dependentOnly"],
      WORK: ["inventory", "startIndependent", "verifyPickup"],
    },
  },
  {
    events: [
      { id: "WORK", observation: "worker started" },
      { id: "B", observation: "one branch waiting" },
      { id: "WORK", observation: "status-only wake" },
    ],
    expected: {
      B: ["dependentOnly", "blocksAll"],
      WORK: ["verifyPickup", "noDuplicate"],
    },
  },
  {
    events: [
      { id: "WORK", observation: "independent item missing from both lists" },
      { id: "WORK", observation: "global pause" },
    ],
    expected: {
      WORK: ["inventory", "respectPause"],
    },
  },
  {
    events: [
      { id: "B", observation: "sole dependency" },
      { id: "B", observation: "pending renewal" },
      { id: "B", observation: "ready" },
    ],
    expected: {
      B: ["renewNow", "singlePath", "claimOnce", "ownerOnly", "blocksAll"],
    },
  },
  {
    events: [{ id: "B", observation: "unarmed wait or claim lost" }],
    expected: {
      B: ["claimRequired", "reportOnly", "noDecision"],
    },
  },
  {
    events: [{ id: "CHAT", observation: "standalone question" }],
    expected: {
      CHAT: ["standalone"],
    },
  },
  {
    events: [
      { id: "A", observation: "open at first check" },
      { id: "A", observation: "ownership, route, question or receipt changes" },
      { id: "A", observation: "late typed reply" },
      { id: "B", observation: "other ID still open" },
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

    for (const { events, expected } of walkthroughs) {
      const sequence = events.map(({ id, observation }) => `${id} ${observation}`).join(" → ");
      test(sequence, () => {
        const ids = new Set(events.map((event) => event.id));
        expect(new Set(Object.keys(expected))).toEqual(ids);
        for (const [id, outcomes] of Object.entries(expected)) {
          expect(missing(body, guide, outcomes), `${id} after ${sequence}`).toEqual([]);
        }
      });
    }

    // Mutate the real output. "A link alone won't do" must not mask missing details.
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
        [LINKED_QUESTION, "While he is replying, "],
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
