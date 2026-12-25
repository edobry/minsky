/**
 * A commit that raises an existing time limit must say why (mt#5969).
 *
 * On 2026-12-21 a step that takes 1.5 s was measured at 38 s. Its limit went from 15 to 60 s, the
 * cause was closed as unknown, and it slowed down every commit for 16 more hours (mt#5946). A
 * raised limit makes a slowdown invisible, so the message has to name the cause or the task that
 * looks for it. This runs at `commit-msg`, where the decision is made and can still be explained.
 */

export const RAISED_LIMIT_GUARD_NAME = "raised-limit-check";

/** Zero context, because only lines that changed are compared. `-M` with `MR` keeps renamed files visible. */
export const RAISED_LIMIT_DIFF_COMMAND =
  "git diff --cached -U0 -M --no-color --no-ext-diff --diff-filter=MR --src-prefix=a/ --dst-prefix=b/";

export interface RaisedLimit {
  path: string;
  name: string;
  from: number;
  to: number;
}

const CODE_FILE = /\.(?:ts|tsx|js|mjs|cjs|sh|py|rs|ya?ml|json|toml)$/;
const HASH_COMMENT_FILE = /\.(?:py|sh|ya?ml|toml)$/;
/** Tests choose limits for their own runs, and the copies follow their source. */
const IGNORED_FILE =
  /\.(?:test|spec)\.[jt]sx?$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$|(?:^|\/)(?:tests|test-utils|__tests__|generated)\/|^\.(?:claude|codex|cursor)\//;
const SLASH_COMMENT = /^\s*(?:\/\/|\/?\*)/;
const HASH_COMMENT = /^\s*#/;

const NAME = "[\\w$-]*(?:time[_-]?out|deadline|time[_-]?limit)[\\w$-]*";
const VALUE = "[\\w$]+(?:\\.\\d+)?(?:\\s*\\*\\s*[\\w$]+(?:\\.\\d+)?)*";
/** `name = 5`, `name: 5`, `name: number = 5`, `name ?? 5`, `--name=5`, `--name 5` and `name(5)`. */
const ASSIGNMENT = new RegExp(
  `--(${NAME})\\s+(${VALUE})|(${NAME})["']?\\s*(?::\\s*number\\s*=|\\?\\?|[:=(])\\s*(${VALUE})`,
  "gi"
);

interface Limit {
  name: string;
  value: string;
  site: string;
}

const GENERIC_LIMIT_NAME = /^(?:time[_-]?out|deadline|time[_-]?limit|timeout[_-]?minutes)$/i;

function stripTrailingComment(line: string, path: string): string {
  const withoutSlash = line.replace(/\s*\/\/.*$/, "");
  return HASH_COMMENT_FILE.test(path) ? withoutSlash.replace(/\s+#.*$/, "") : withoutSlash;
}

function limitsIn(line: string, path: string): Limit[] {
  if (SLASH_COMMENT.test(line)) return [];
  if (HASH_COMMENT_FILE.test(path) && HASH_COMMENT.test(line)) return [];
  const cleanLine = stripTrailingComment(line, path);
  const spans = [...cleanLine.matchAll(ASSIGNMENT)].map((match) => {
    const [full = "", flagName = "", flagValue = "", name = "", value = ""] = match;
    const rawValue = flagValue || value;
    const matchIndex = match.index ?? 0;
    const valueOffset = full.lastIndexOf(rawValue);
    const valueStart = matchIndex + (valueOffset >= 0 ? valueOffset : 0);
    return {
      name: (flagName || name).replace(/^-+/, ""),
      value: rawValue,
      valueStart,
      valueEnd: valueStart + rawValue.length,
    };
  });

  // Mask every recognized limit value on the line (distinguishing the current match with `<THIS>`
  // and siblings with `<VAL>`) so raising two limits on one line still matches both sites.
  return spans.map((span, idx) => {
    let masked = "";
    let cursor = 0;
    for (let i = 0; i < spans.length; i++) {
      const other = spans[i];
      if (!other) continue;
      masked += cleanLine.slice(cursor, other.valueStart);
      masked += i === idx ? "<THIS>" : "<VAL>";
      cursor = other.valueEnd;
    }
    masked += cleanLine.slice(cursor);
    return {
      name: span.name,
      value: span.value,
      site: masked.trim().replace(/\s+/g, " "),
    };
  });
}

/** The number a value stands for. Null when it is a name that `constants` does not know. */
function resolve(value: string, constants: ReadonlyMap<string, string>): number | null {
  let product = 1;
  for (const factor of value.split("*").map((part) => part.trim())) {
    const text = constants.get(factor) ?? factor;
    if (text !== factor && text.includes("*")) {
      const inner = resolve(text, new Map());
      if (inner === null) return null;
      product *= inner;
    } else if (/^\d[\d_]*(?:\.\d[\d_]*)?$/.test(text)) {
      product *= Number(text.replaceAll("_", ""));
    } else {
      return null;
    }
  }
  return product;
}

interface Hunk {
  removed: Limit[];
  added: Limit[];
}

/** The changed limits of a unified diff, by file and hunk. */
function changedLimits(diff: string): Map<string, Hunk[]> {
  const files = new Map<string, Hunk[]>();
  let currentPath = "";
  let hunks: Hunk[] | null = null;
  let hunk: Hunk | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentPath = "";
      hunks = null;
      hunk = null;
    } else if (!hunk && line.startsWith("+++ ")) {
      const path = line.slice(4).trim().replace(/^b\//, "");
      if (CODE_FILE.test(path) && !IGNORED_FILE.test(path)) {
        currentPath = path;
        hunks = [];
        files.set(path, hunks);
      }
    } else if (line.startsWith("@@ ")) {
      hunk = { removed: [], added: [] };
      hunks?.push(hunk);
    } else if (hunk && line.startsWith("-")) {
      hunk.removed.push(...limitsIn(line.slice(1), currentPath));
    } else if (hunk && line.startsWith("+")) {
      hunk.added.push(...limitsIn(line.slice(1), currentPath));
    }
  }
  return files;
}

/**
 * Cancel values present on both sides (multiset difference) and compare equal-count resolved
 * leftovers. Used within an already-matched site (or a specific, non-generic limit name) so
 * distinct callsites cannot cancel each other's changes or pair an unrelated deletion with an
 * addition.
 */
function findRaisedInGroup(
  oldLimits: readonly Limit[],
  addedLimits: readonly Limit[],
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>
): Array<{ from: number; to: number }> {
  const keyOf = (limit: Limit, constants: ReadonlyMap<string, string>): string => {
    const resolved = resolve(limit.value, constants);
    return resolved !== null ? `n:${resolved}` : `r:${limit.value}`;
  };

  const addedCounts = new Map<string, number>();
  for (const limit of addedLimits) {
    const key = keyOf(limit, after);
    addedCounts.set(key, (addedCounts.get(key) ?? 0) + 1);
  }

  const leftoverOld: Array<number | null> = [];
  for (const limit of oldLimits) {
    const key = keyOf(limit, before);
    const remaining = addedCounts.get(key) ?? 0;
    if (remaining > 0) {
      addedCounts.set(key, remaining - 1);
    } else {
      leftoverOld.push(resolve(limit.value, before));
    }
  }

  const leftoverAdded: Array<number | null> = [];
  for (const [key, count] of addedCounts) {
    const parsed = key.startsWith("n:") ? Number(key.slice(2)) : null;
    for (let i = 0; i < count; i++) leftoverAdded.push(parsed);
  }

  if (leftoverOld.length === 0 || leftoverOld.length !== leftoverAdded.length) return [];
  if (leftoverOld.some((v) => v === null) || leftoverAdded.some((v) => v === null)) return [];

  const sortedOld = (leftoverOld as number[]).sort((a, b) => a - b);
  const sortedAdded = (leftoverAdded as number[]).sort((a, b) => a - b);
  const raised: Array<{ from: number; to: number }> = [];
  for (let i = 0; i < sortedOld.length; i++) {
    const from = sortedOld[i];
    const to = sortedAdded[i];
    if (from !== undefined && to !== undefined && to > from) raised.push({ from, to });
  }
  return raised;
}

/** Limits that existed before the change and are higher after it. */
export function findRaisedLimits(diff: string): RaisedLimit[] {
  const raised: RaisedLimit[] = [];
  for (const [path, hunks] of changedLimits(diff)) {
    const constants = (side: "removed" | "added") =>
      new Map(hunks.flatMap((hunk) => hunk[side]).map(({ name, value }) => [name, value]));
    const before = constants("removed");
    const after = constants("added");
    for (const { removed, added } of hunks) {
      for (const name of new Set(removed.map((limit) => limit.name))) {
        const old = removed.filter((limit) => limit.name === name);
        const next = added.filter((limit) => limit.name === name);
        const oldBySite = new Map<string, Limit[]>();
        const nextBySite = new Map<string, Limit[]>();
        for (const limit of old) {
          const list = oldBySite.get(limit.site) ?? [];
          list.push(limit);
          oldBySite.set(limit.site, list);
        }
        for (const limit of next) {
          const list = nextBySite.get(limit.site) ?? [];
          list.push(limit);
          nextBySite.set(limit.site, list);
        }

        const unmatchedOld: Limit[] = [];
        const unmatchedNext: Limit[] = [];
        for (const [site, siteOld] of oldBySite) {
          const siteNext = nextBySite.get(site);
          if (siteNext) {
            for (const { from, to } of findRaisedInGroup(siteOld, siteNext, before, after)) {
              raised.push({ path, name, from, to });
            }
          } else {
            unmatchedOld.push(...siteOld);
          }
        }
        for (const [site, siteNext] of nextBySite) {
          if (!oldBySite.has(site)) unmatchedNext.push(...siteNext);
        }

        // Only pair site-mismatched leftovers for specific named limits (e.g. `LINT_TIMEOUT_MS`
        // gaining `export` or a type annotation). Generic names like `timeout` at different sites
        // may be an unrelated deletion and addition, so they are not paired across sites.
        if (unmatchedOld.length > 0 && unmatchedNext.length > 0 && !GENERIC_LIMIT_NAME.test(name)) {
          for (const { from, to } of findRaisedInGroup(
            unmatchedOld,
            unmatchedNext,
            before,
            after
          )) {
            raised.push({ path, name, from, to });
          }
        }
      }
    }
  }
  return raised;
}

const REASON_LINE = /^Limit raised:[ \t]*(.*)$/im;
/** Disallowed excuses that name no real cause; require a follow-up task unless a concrete cause follows `because`/`since`. */
const NON_CAUSE_EXCUSE =
  /\b(?:busy|slow\w*|sluggish\w*|laggy|lagging|crawling|bogged\s+down|unresponsive|load(?:ed)?|overload\w*|contention|congest(?:ed|ion)|saturat(?:ed|ion)|flak\w+|unknown|unclear|unconfirmed|unexplained|schedul(?:ing|er)\s+(?:jitter|delay|variance|noise|overhead|slowness))\b/i;
/** Symptom and limit-change restatements that do not explain why the work needs longer. */
const SYMPTOM_OR_RESTATEMENT =
  /\b(?:tim(?:e[ds]?|ing)\s+out|took\s+(?:too\s+)?long(?:er)?|tak(?:e[sn]?|ing)\s+(?:too\s+)?long(?:er)?|(?:needs?|more|out\s+of)\s+time|not\s+enough|too\s+(?:short|low|tight)|(?:exceed(?:ed|s|ing)?|hit(?:ting|s)?|blew|overran)\s+(?:the\s+|its\s+|old\s+)?(?:budget|limit|timeout|deadline)|(?:fail(?:ed|s|ing)?|unable|didn['’]t|did\s+not|could(?:n['’]t|\s+not)?|can(?:not|['’]t)?|to|could|can)\s+(?:to\s+)?(?:finish|complete)|(?:rais|increas|bump|extend|adjust|chang)(?:ed|ing|e|s)?\s+(?:the\s+|this\s+|its\s+)?(?:time\s+)?(?:limit|timeout|deadline|budget))\b/i;
const TASK_ID = /\bmt#\d+/gi;
const CAUSE_FOLLOWS = /\b(?:because|since)\b/i;
const CLAUSE_SPLIT = /(?:[;,.]|\s+[-—–]\s+|\b(?:so|therefore|thus|because|since)\b)/i;
const STOP_WORDS = new Set([
  "a",
  "always",
  "an",
  "are",
  "be",
  "extremely",
  "for",
  "frequently",
  "in",
  "is",
  "it",
  "just",
  "merely",
  "min",
  "minutes",
  "ms",
  "occasionally",
  "of",
  "often",
  "only",
  "particularly",
  "per",
  "pretty",
  "quite",
  "really",
  "s",
  "sec",
  "seconds",
  "see",
  "simply",
  "sometimes",
  "still",
  "that",
  "the",
  "this",
  "to",
  "too",
  "unusually",
  "usually",
  "very",
  "was",
  "we",
  "were",
]);

const SCHEDULING_MENTION = /\bschedul\w+\b/i;
const SCHEDULING_LABEL_WORDS = new Set([
  "background",
  "cpu",
  "host",
  "machine",
  "macos",
  "os",
  "scheduled",
  "scheduler",
  "scheduling",
  "system",
]);

function isConcreteClause(clause: string, ownTaskIds: ReadonlySet<string>): boolean {
  const trimmed = clause.trim();
  if (!trimmed || NON_CAUSE_EXCUSE.test(trimmed) || SYMPTOM_OR_RESTATEMENT.test(trimmed)) {
    return false;
  }
  const withoutOwnTasks = trimmed.replace(TASK_ID, (id) => (ownTaskIds.has(id) ? "" : id));
  const words = (withoutOwnTasks.toLowerCase().match(/\b[a-z]{2,}\b/g) ?? []).filter(
    (word) => !STOP_WORDS.has(word)
  );
  if (SCHEDULING_MENTION.test(trimmed)) {
    const mechanismWords = words.filter((word) => !SCHEDULING_LABEL_WORDS.has(word));
    return mechanismWords.length >= 2;
  }
  return words.length >= 2;
}

function hasConcreteCauseClause(reason: string, ownTaskIds: ReadonlySet<string>): boolean {
  // Any busy/slow/unknown excuse rejects the whole reason unless an explicit `because`/`since`
  // introduces a concrete non-excuse, non-symptom cause after it.
  if (NON_CAUSE_EXCUSE.test(reason)) {
    const becauseMatch = CAUSE_FOLLOWS.exec(reason);
    if (!becauseMatch) return false;
    const afterBecause = reason.slice(becauseMatch.index + becauseMatch[0].length).trim();
    if (!afterBecause || NON_CAUSE_EXCUSE.test(afterBecause)) return false;
    return afterBecause.split(CLAUSE_SPLIT).some((clause) => isConcreteClause(clause, ownTaskIds));
  }
  return reason.split(CLAUSE_SPLIT).some((clause) => isConcreteClause(clause, ownTaskIds));
}

function explains(message: string): boolean {
  const reason = message.match(REASON_LINE)?.[1]?.trim() ?? "";
  if (reason === "") return false;
  const own = new Set(message.split("\n", 1)[0]?.match(TASK_ID) ?? []);
  const followUps = (reason.match(TASK_ID) ?? []).filter((id) => !own.has(id));
  return followUps.length > 0 || hasConcreteCauseClause(reason, own);
}

/** The raised limits that the commit message does not explain. */
export function evaluateRaisedLimits(message: string, diff: string): RaisedLimit[] {
  const raised = findRaisedLimits(diff);
  return raised.length === 0 || explains(message) ? [] : raised;
}

export function formatRaisedLimits(raised: readonly RaisedLimit[]): string {
  const list = raised.map(({ path, name, from, to }) => `     - ${path}: ${name} ${from} -> ${to}`);
  return (
    `This commit raises a time limit without saying why the work needs longer:\n${list.join("\n")}\n` +
    `   A raised limit hides a slowdown. Add one line to the message:\n` +
    `     Limit raised: <the cause, or the task that looks for it (mt#...)>\n` +
    `   "The machine is busy" is no cause. First run the same command in a normal shell.\n` +
    `   Override: MINSKY_HOOK_OVERRIDE=${RAISED_LIMIT_GUARD_NAME}`
  );
}
