import { describe, expect, test } from "bun:test";
import { expectedOn, flat, isShortText, read, SHORT_TEXTS } from "./always-loaded-text";

const RULE_SOURCE = ".minsky/rules/work-completion.mdc";
const RULE_CURSOR = ".cursor/rules/work-completion.mdc";
const CODEX_SHORT_SURFACE = "the short text for codex";
const COMMITTED_GUIDES = ["AGENTS.md", "CLAUDE.md"] as const;

interface SemanticRequirement {
  readonly id: string;
  readonly description: string;
  readonly pattern: RegExp;
}

function extractSection(text: string, startMarker: string, endMarker: string): string {
  const start = text.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start + startMarker.length);
  expect(end).toBeGreaterThan(start);
  return flat(text.slice(start, end));
}

function sectionFor(surface: string, content: string): string {
  if (isShortText(surface) || surface.startsWith("the short text for ")) {
    return extractSection(content, "## 2. Writing to him", "## 3. What you say is true");
  }
  return extractSection(content, "## Blocking operator Asks", "## External self-resolving waits");
}

// Each requirement checks semantic guidance delivered in the real rule or assembled guide
// (wording coverage only, not application runtime behavior).
const SHARED_REQUIREMENTS: readonly SemanticRequirement[] = [
  {
    id: "one-control-codex",
    description:
      "forbids a separate native question card / second interactive control for a filed Ask in Codex (including on pending return, retry, status update, or renewal)",
    pattern:
      /codex[\s\S]{0,220}?(?:no|never|not)[\s\S]{0,120}?(?:second|separate|extra)[\s\S]{0,60}?(?:native|interactive)[\s\S]{0,60}?(?:card|control|form|question)/i,
  },
  {
    id: "pending-retry-status-renewal",
    description:
      "applies the one-control rule across pending returns, retries, status updates, and renewals",
    pattern:
      /(?:pending[\s\S]{0,80}?(?:retry|status|renewal)|(?:pending|retry|status|renewal)[\s\S]{0,80}?(?:native|interactive|second|separate))/i,
  },
  {
    id: "reconcile-by-id-before-presenting",
    description:
      "requires reconciling each Ask by exact ID and current state before presenting, never treating a pending snapshot as authority or current need",
    pattern:
      /reconcil[\w]*[\s\S]{0,120}?(?:exact\s+id|by\s+id)[\s\S]{0,160}?(?:(?:never|not)[\s\S]{0,60}?pending\s+snapshot[\s\S]{0,80}?(?:authority|current\s+need)|pending\s+snapshot[\s\S]{0,60}?(?:never|not)[\s\S]{0,80}?(?:authority|current\s+need))/i,
  },
  {
    id: "settled-no-reprompt",
    description:
      "if already settled/answered, continues the original wait/claim and does not prompt again",
    pattern:
      /(?:already\s+(?:answered|settled)|if\s+settled)[\s\S]{0,140}?(?:original\s+wait|claim)[\s\S]{0,120}?(?:not\s+(?:prompt|ask|request)|stop\s+prompting|no\s+re-?prompt)/i,
  },
  {
    id: "uncertain-vs-pending",
    description:
      "keeps pending and uncertain separate: uncertain status / unavailable read-back / lost receipt permits neither dropping, duplicating, nor executing",
    pattern:
      /(?:uncertain|read-?back\s+unavailable)[\s\S]{0,180}?(?:neither|not)[\s\S]{0,120}?(?:drop|duplicat|execut|act)/i,
  },
  {
    id: "full-chat-explanation-and-link",
    description:
      "preserves full plain-text explanation and exact link for each open Ask; a link alone is insufficient",
    pattern: /(?:link\s+alone|name\s+or\s+link)[\s\S]{0,60}?(?:not\s+enough|insufficient)/i,
  },
  {
    id: "late-stale-contrary-no-restart",
    description:
      "forbids a stale, lingering, duplicate, or contrary late reply from restarting a settled decision, authorizing another action, or settling another open Ask",
    pattern:
      /(?:stale|lingering|duplicate|contrary)[\s\S]{0,120}?(?:card|reply|choice)[\s\S]{0,120}?(?:cannot|never|not)[\s\S]{0,120}?(?:restart|reopen|authoriz|act|settle)/i,
  },
  {
    id: "retire-copy-never-cancel-real-ask",
    description:
      "retires an exact old card only via a verified supported action, otherwise marks it settled in chat, and never cancels the real Ask to hide a copy",
    pattern:
      /retire[\s\S]{0,140}?(?:verified|supported)[\s\S]{0,140}?(?:mark[\s\S]{0,40}?settled|settled\s+in\s+chat)[\s\S]{0,140}?never\s+cancel\s+the\s+real\s+ask/i,
  },
  {
    id: "distinct-new-instruction-and-standalone",
    description:
      "keeps a genuinely new user instruction distinct from a stale reply and keeps standalone/unfiled questions separate",
    pattern:
      /(?:new\s+(?:user\s+)?instruction|fresh\s+instruction)[\s\S]{0,140}?(?:standalone|unfiled)/i,
  },
  {
    id: "recheck-whole-request-before-blocking",
    description:
      "before deciding an Ask blocks all work, rechecks the whole original request and earlier unfinished work independently of both work lists",
    pattern:
      /(?:whole|original)\s+request[\s\S]{0,120}?(?:earlier\s+unfinished|unfinished\s+(?:work|actions))[\s\S]{0,140}?(?:both\s+lists|lists\s+missed|independently)/i,
  },
  {
    id: "ask-holds-only-dependent-work",
    description:
      "an Ask holds only dependent work; starts and verifies eligible independent work (parent or authorized worker, packet alone proves no pickup, no duplicate worker, respects pauses)",
    pattern:
      /(?:holds\s+only|gates\s+only)[\s\S]{0,160}?(?:independent\s+work)[\s\S]{0,160}?(?:verif[\w]*\s+pickup|pickup)[\s\S]{0,160}?(?:packet\s+alone|global\s+pause|explicit\s+pause|pause)/i,
  },
  {
    id: "immediate-renewal-one-owner-one-resumption",
    description:
      "preserves immediate renewal, one active receipt/owner, and one resumption path when the Ask gates work",
    pattern:
      /(?:immediate[\w]*\s+renew|renew\s+immediately)[\s\S]{0,200}?(?:one\s+(?:resumption|return)\s+path|single\s+resumption)/i,
  },
];

// Additional detail checked on the canonical long rule (and any surface configured to long text).
const LONG_ONLY_REQUIREMENTS: readonly SemanticRequirement[] = [
  {
    id: "close-after-read-no-extra-control",
    description:
      "notes that if an Ask closes right after a valid status read, plain chat text may be stale but provides no second control to answer",
    pattern:
      /close[\w]*[\s\S]{0,80}?(?:after\s+(?:a\s+)?(?:valid\s+)?(?:status\s+)?read)[\s\S]{0,140}?(?:no\s+(?:second|additional|extra)\s+(?:control|way\s+to\s+answer))/i,
  },
  {
    id: "parent-fallback-and-active-worker",
    description:
      "explicitly covers parent fallback when worker access is missing and verifying an active worker without relaunching",
    pattern:
      /(?:worker\s+(?:is\s+)?active|active\s+worker)[\s\S]{0,140}?(?:parent|without\s+(?:another|duplicate)\s+launch)/i,
  },
];

function checkRequirements(
  surface: string,
  content: string,
  requirements: readonly SemanticRequirement[]
): string[] {
  const section = sectionFor(surface, content);
  return requirements.filter((req) => !req.pattern.test(section)).map((req) => req.id);
}

describe("Ask response surface and pre-wait independent-work guidance (mt#6915)", () => {
  const longSet = [...SHARED_REQUIREMENTS, ...LONG_ONLY_REQUIREMENTS];
  const shortSet = [...SHARED_REQUIREMENTS];

  for (const [name, text] of SHORT_TEXTS) {
    test(`${name} delivers all Ask response-surface and pre-wait requirements`, () => {
      expect(checkRequirements(name, text, shortSet)).toEqual([]);
    });
  }

  for (const surface of COMMITTED_GUIDES) {
    test(`${surface} delivers the configured guidance for its selected mode`, () => {
      const expected = isShortText(surface) ? shortSet : longSet;
      expect(checkRequirements(surface, read(surface), expected)).toEqual([]);
    });
  }

  for (const surface of [RULE_SOURCE, RULE_CURSOR] as const) {
    test(`${surface} delivers the full Blocking operator Asks guidance`, () => {
      expect(checkRequirements(surface, read(surface), longSet)).toEqual([]);
    });
  }

  // Offline combined acceptance scenario from mt#6915:
  // In an invited status update, A settled in another client, B and C remain open, a stale
  // copy of A receives the opposite answer, and an independent action is missing from both
  // work lists. Verify every real surface supplies the full rule coverage for each branch.
  test("combined invited-status-update scenario is covered on both short assemblies and canonical rule", () => {
    const scenarioSurfaces: Array<[string, string, readonly SemanticRequirement[]]> = [
      ...SHORT_TEXTS.map(([name, text]): [string, string, readonly SemanticRequirement[]] => [
        name,
        text,
        shortSet,
      ]),
      [RULE_SOURCE, read(RULE_SOURCE), longSet],
      [RULE_CURSOR, read(RULE_CURSOR), longSet],
      ...COMMITTED_GUIDES.map((surface): [string, string, readonly SemanticRequirement[]] => [
        surface,
        read(surface),
        expectedOn(
          surface,
          longSet.map((r) => r.id),
          shortSet.map((r) => r.id)
        ).map((id) => longSet.find((r) => r.id === id) as SemanticRequirement),
      ]),
    ];

    for (const [surface, content, reqs] of scenarioSurfaces) {
      expect({ surface, missing: checkRequirements(surface, content, reqs) }).toEqual({
        surface,
        missing: [],
      });
    }
  });

  test("negative controls: omitting key clauses flags the matching requirement IDs", () => {
    const codexShort = SHORT_TEXTS.find(([name]) => name.includes("codex"))?.[1] ?? "";
    expect(codexShort).toContain("Antigravity");

    const withoutOneControl = codexShort.replace(
      /In Codex, never open a separate native card\/interactive control for a filed Ask \(pending\/retry\/status\/renewal\)\./,
      ""
    );
    expect(checkRequirements(CODEX_SHORT_SURFACE, withoutOneControl, shortSet)).toContain(
      "one-control-codex"
    );

    const withoutRetire = codexShort.replace(
      /retire an exact copy only via a verified supported action, else mark settled in chat; never cancel the real Ask to hide a copy\./,
      ""
    );
    expect(checkRequirements(CODEX_SHORT_SURFACE, withoutRetire, shortSet)).toContain(
      "retire-copy-never-cancel-real-ask"
    );

    const withoutPreWait = codexShort.replace(
      /Before deciding an Ask blocks all work, recheck the whole original request and earlier unfinished work independently of both lists; an Ask holds only dependent work — start\/verify eligible independent work \(parent\/authorized worker; packet alone proves no pickup; verify active workers, no duplicate launch; respect pauses\)\./,
      ""
    );
    const missingPreWait = checkRequirements(CODEX_SHORT_SURFACE, withoutPreWait, shortSet);
    expect(missingPreWait).toContain("recheck-whole-request-before-blocking");
    expect(missingPreWait).toContain("ask-holds-only-dependent-work");
  });
});
