/**
 * Does a changed task text lose part of its plan?
 *
 * Compares the old and the new text of a task and names what the new one no
 * longer carries: an open criterion without a successor, and a new block that
 * says it overrules the older criteria or parks the task. Pure: no model call,
 * no database read, no clock. The caller decides what a finding means (the
 * edit commands refuse the write, see `spec-write-gate.ts`).
 *
 * What counts as a criterion: every checkbox line, and every top-level list
 * item under a "Success Criteria" or "Acceptance Tests" heading. It is open
 * unless its box is ticked.
 *
 * What counts as a successor of a lost line:
 * - a criterion in the new text that shares about half of its words (a
 *   rewording: it passes and is reported), or
 * - a note that says what happened. A note covers ONE line: the only
 *   criterion lost in that changed stretch. Where several are lost there, only
 *   a note that quotes a line covers it. A plain sentence is a
 *   note when it has a word such as "moved" or "dropped"; a list item, which
 *   may be a new criterion, only when it also names a date, a task or a pull
 *   request. Every line excused this way is reported (`excused`).
 *
 * An id counts as settled only when its entry is already in the OLD text. A
 * line written into the new text under "Removed from the plan" is not an
 * entry: entries come from the caller's accounting and are written by the gate.
 *
 * Known gaps, by design: a criterion gutted by a rewording that keeps half of
 * its words; an overruling sentence in plain prose; a box moved into another
 * section together with its checkbox.
 */
import { createHash } from "crypto";

export interface Criterion {
  /** Four hex characters made from the normalized text. Stable across calls. */
  id: string;
  text: string;
  norm: string;
  open: boolean;
  boxed: boolean;
  where: "criteria" | "tests" | "box";
  /** Index of its first line in the text. */
  line: number;
}

export interface PlanBlock {
  id: string;
  /** The heading or bold lead line, as written. */
  line: string;
  kind: "overrules" | "parks";
  /** Open criteria still in the new text when the block was added. */
  openCriteria: number;
}

export interface PlanCheck {
  /** Open criteria of the old text with no successor in the new one. */
  lost: Criterion[];
  /** New blocks that overrule the criteria or park the task. */
  blocks: PlanBlock[];
  /** Criteria that came back in other words. Reported, never asked about. */
  reworded: Array<{ from: string; to: string }>;
  /** Lost criteria that a note in the new text stands for. Reported, never asked about. */
  excused: Array<{ line: string; note: string }>;
}

export const REMOVED_SECTION_TITLE = "Removed from the plan";

/** Share of words a new line needs in common with an old one to be its rewording. */
const REWORDING_SHARE = 0.45;
/** Above this many line pairs the line comparison falls back to one block. */
const MAX_LINE_PAIRS = 4_000_000;

const HEADING = /^(#{1,6})\s+(.*)$/;
const CRITERIA_HEADING = /^(?:[\w.]+\s+){0,2}(?:success|acceptance) criteria\b/i;
const TESTS_HEADING = /^(?:[\w.]+\s+){0,2}acceptance tests?\b/i;
const REMOVED_HEADING = /removed from the plan/i;
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;
const FENCE = /^\s*```/;
const BOLD_LEAD = /^\*\*[^*]+\*\*/;
const ENTRY_ID = /\[([0-9a-f]{4})\]/;

const PLAN_PART =
  "(?:criteria|criterion|checkbox(?:es)?|acceptance tests?|scope|plan|requirements?)";
const OVERRULES = [
  new RegExp(
    `\\b(?:replac(?:es?|ing)|supersed(?:es?|ing)|overrid(?:es?|ing)|overrul(?:es?|ing)|narrows?)\\b[^.\\n]{0,60}\\b${PLAN_PART}`,
    "i"
  ),
  /\b(?:replac(?:es?|ing)|supersed(?:es?|ing)|overrid(?:es?|ing))\b[^.\n]{0,60}\bwhere (?:they|it) (?:differs?|conflicts?)\b/i,
  /\btakes? precedence\b|\b(?:this|the new) (?:section|block|amendment|plan) wins\b|\bwins over\b/i,
  new RegExp(
    `\\b(?:older|earlier|previous|original|above)\\s+(?:success )?${PLAN_PART}\\b[^.\\n]{0,40}\\b(?:no longer|obsolete|historical|superseded|void|do(?:es)? not apply)\\b`,
    "i"
  ),
];
const PARKS = [/\bparked\b/i, /\bdo not build (?:it|this)\b/i, /\bshelved\b/i];
const NOT_PARKED = /\bno longer (?:parked|on hold)\b|\bun-?parked\b/i;

/** A plain sentence with one of these words says what became of a criterion. */
const SAYS_WHAT_HAPPENED =
  /\b(?:moved|changed|amended|dropped|delivered|narrowed|corrected|superseded|replaced|rescoped|split|merged into|covered by|owned by|done by|shipped|adjusted)\b/i;
/** A list item is a note only when it names a task the line moved to, */
const MOVED_TO_TASK = /\bmoved\b[^\n]{0,120}\b[a-z]{2,}#\d+/i;
/** or says what happened together with a date, a task or a pull request. */
const DATED_NOTE =
  /\b(?:moved|changed|amended|dropped|narrowed|corrected|adjusted|rescoped|made precise)\b[^\n]{0,80}(?:\b20\d\d-\d\d-\d\d\b|\bPR #\d+|\b[a-z]{2,}#\d+)/i;

export function normalizeLine(text: string): string {
  return text
    .toLowerCase()
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The short id of a line: the same text gives the same id in every call. */
export function lineId(text: string): string {
  return createHash("sha1").update(normalizeLine(text)).digest("hex").slice(0, 4);
}

function words(text: string): Set<string> {
  return new Set(
    normalizeLine(text)
      .replace(/[^a-z0-9#]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 2)
  );
}

/** Shared words over the smaller set, damped when the lengths differ a lot. */
function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const small = Math.min(a.size, b.size);
  const large = Math.max(a.size, b.size);
  return (shared / small) * Math.sqrt(small / large);
}

export interface ParsedPlan {
  lines: string[];
  criteria: Criterion[];
  /** Ids that already have an entry under "Removed from the plan". */
  accountedIds: Set<string>;
  /** The entry lines of that section, as written. */
  removedEntries: string[];
}

type SectionKind = "criteria" | "tests" | "removed" | "other";
interface OpenItem {
  text: string;
  open: boolean;
  boxed: boolean;
  where: Criterion["where"];
  indent: number;
  line: number;
}

export function parsePlan(spec: string): ParsedPlan {
  const lines = spec.split("\n");
  const criteria: Criterion[] = [];
  const accountedIds = new Set<string>();
  const removedEntries: string[] = [];
  let kind: SectionKind = "other";
  let kindLevel = 7;
  let inFence = false;
  let item: OpenItem | null = null;

  const close = () => {
    if (!item) return;
    const norm = normalizeLine(item.text);
    if (norm.length > 0) {
      criteria.push({
        id: lineId(item.text),
        text: item.text.trim(),
        norm,
        open: item.open,
        boxed: item.boxed,
        where: item.where,
        line: item.line,
      });
    }
    item = null;
  };

  lines.forEach((line, index) => {
    if (FENCE.test(line)) {
      inFence = !inFence;
      close();
      return;
    }
    if (inFence) return;

    const heading = line.match(HEADING);
    if (heading) {
      close();
      const level = (heading[1] ?? "").length;
      const title = heading[2] ?? "";
      if (REMOVED_HEADING.test(title)) [kind, kindLevel] = ["removed", level];
      else if (CRITERIA_HEADING.test(title)) [kind, kindLevel] = ["criteria", level];
      else if (TESTS_HEADING.test(title)) [kind, kindLevel] = ["tests", level];
      else if (level <= kindLevel) [kind, kindLevel] = ["other", 7];
      return;
    }

    if (kind === "removed") {
      const id = line.match(ENTRY_ID)?.[1];
      if (id) {
        accountedIds.add(id);
        removedEntries.push(line.trimEnd());
      }
      return;
    }

    const listItem = line.match(LIST_ITEM);
    if (listItem) {
      const indent = (listItem[1] ?? "").length;
      const box = listItem[2];
      const text = listItem[3] ?? "";
      if (item && indent > item.indent) {
        item.text += ` ${text}`; // a nested item belongs to its parent
        return;
      }
      close();
      const boxed = box !== undefined;
      const open = !boxed || box === " ";
      if (kind === "criteria" || kind === "tests") {
        item = { text, open, boxed, where: kind, indent, line: index };
      } else if (boxed) {
        item = { text, open, boxed, where: "box", indent, line: index };
      }
      return;
    }

    if (item && line.trim() !== "" && /^\s+/.test(line)) {
      item.text += ` ${line.trim()}`;
      return;
    }
    close();
  });
  close();

  return { lines, criteria, accountedIds, removedEntries };
}

interface Hunk {
  /** Removed lines of the old text, as [from, to). */
  removed: [number, number];
  added: string[];
}

/** Changed stretches between two texts, by longest common subsequence of lines. */
function changedStretches(before: string[], after: string[]): Hunk[] {
  const b = before.map((l) => l.trim());
  const a = after.map((l) => l.trim());
  let head = 0;
  while (head < b.length && head < a.length && b[head] === a[head]) head++;
  let tail = 0;
  while (
    tail < b.length - head &&
    tail < a.length - head &&
    b[b.length - 1 - tail] === a[a.length - 1 - tail]
  ) {
    tail++;
  }
  const n = b.length - head - tail;
  const m = a.length - head - tail;
  if (n === 0 && m === 0) return [];
  if (n * m > MAX_LINE_PAIRS) {
    return [{ removed: [head, b.length - tail], added: after.slice(head, a.length - tail) }];
  }

  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  const at = (i: number, j: number): number => lcs[i]?.[j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i];
    if (!row) continue;
    for (let j = m - 1; j >= 0; j--) {
      row[j] =
        b[head + i] === a[head + j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }

  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && b[head + i] === a[head + j]) {
      // A shared blank line does not end a stretch; any other shared line does.
      if (b[head + i] !== "" && current) {
        hunks.push(current);
        current = null;
      }
      i++;
      j++;
    } else if (j < m && (i === n || at(i, j + 1) >= at(i + 1, j))) {
      current ??= { removed: [head + i, head + i], added: [] };
      current.added.push(after[head + j] ?? "");
      j++;
    } else {
      current ??= { removed: [head + i, head + i], added: [] };
      if (current.removed[0] === current.removed[1]) current.removed[0] = head + i;
      current.removed[1] = head + i + 1;
      i++;
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

function findBlocks(before: ParsedPlan, after: ParsedPlan): PlanBlock[] {
  const openCriteria = after.criteria.filter((c) => c.open).length;
  if (openCriteria === 0) return [];
  const known = new Set(before.lines.map((l) => l.trim()));
  const blocks: PlanBlock[] = [];
  let inFence = false;
  for (const raw of after.lines) {
    if (FENCE.test(raw)) {
      inFence = !inFence;
      continue;
    }
    const line = raw.trim();
    if (inFence || line === "" || known.has(line)) continue;
    const isHeading = HEADING.test(line);
    const probe = isHeading ? line : line.match(BOLD_LEAD)?.[0];
    if (!probe) continue;
    let kind: PlanBlock["kind"] | null = null;
    if (OVERRULES.some((r) => r.test(probe))) kind = "overrules";
    else if (isHeading && PARKS.some((r) => r.test(probe)) && !NOT_PARKED.test(probe))
      kind = "parks";
    if (!kind) continue;
    const id = lineId(line);
    if (before.accountedIds.has(id) || blocks.some((x) => x.id === id)) continue;
    blocks.push({ id, line, kind, openCriteria });
  }
  return blocks;
}

/** Compare the old and the new text of a task. See the file header for the rule. */
export function checkPlanEdit(before: string, after: string): PlanCheck {
  const old = parsePlan(before);
  const next = parsePlan(after);
  const kept = new Set(next.criteria.map((c) => c.norm));
  const known = new Set(old.criteria.map((c) => c.norm));
  const fresh = next.criteria
    .filter((c) => !known.has(c.norm))
    .map((c) => ({ criterion: c, words: words(c.text) }));
  const taken = new Set<Criterion>();

  const gone = old.criteria.filter(
    (c) => c.open && !kept.has(c.norm) && !old.accountedIds.has(c.id)
  );
  const hunks = gone.length > 0 ? changedStretches(old.lines, next.lines) : [];
  const lost: Criterion[] = [];
  const reworded: PlanCheck["reworded"] = [];
  const excused: PlanCheck["excused"] = [];
  const unmatched: Criterion[] = [];

  for (const criterion of gone) {
    const own = words(criterion.text);
    let best: Criterion | null = null;
    let bestScore = 0;
    for (const candidate of fresh) {
      if (taken.has(candidate.criterion)) continue;
      const score = candidate.criterion.norm.includes(criterion.norm)
        ? 1
        : similarity(own, candidate.words);
      if (score > bestScore) [best, bestScore] = [candidate.criterion, score];
    }
    if (best && bestScore >= REWORDING_SHARE) {
      taken.add(best);
      reworded.push({ from: criterion.text, to: best.text });
      continue;
    }

    unmatched.push(criterion);
  }

  for (const criterion of unmatched) {
    const hunk = hunks.find((h) => criterion.line >= h.removed[0] && criterion.line < h.removed[1]);
    const note = hunk ? noteFor(criterion, hunk, unmatched) : undefined;
    if (note) excused.push({ line: criterion.text, note });
    else lost.push(criterion);
  }

  return { lost, blocks: findBlocks(old, next), reworded, excused };
}

function isNote(line: string): boolean {
  if (MOVED_TO_TASK.test(line) || DATED_NOTE.test(line)) return true;
  // A list item may be a new criterion; an ordinary word in it proves nothing.
  return !LIST_ITEM.test(line) && SAYS_WHAT_HAPPENED.test(line);
}

/** The note in a changed stretch that stands for this criterion, if there is one. */
function noteFor(criterion: Criterion, hunk: Hunk, unmatched: Criterion[]): string | undefined {
  const added = hunk.added.map((l) => l.trim()).filter((l) => l !== "");
  const notes = added.filter(isNote);
  // A note that quotes the line stands for it, however many lines it quotes.
  const naming = notes.find((l) => normalizeLine(l).includes(criterion.norm));
  if (naming) return naming;
  // Otherwise one note stands for one line, so only where one line was lost.
  const lostHere = unmatched.filter((c) => c.line >= hunk.removed[0] && c.line < hunk.removed[1]);
  if (lostHere.length !== 1) return undefined;
  // A note with a date, a task or a pull request may stand among other new
  // lines (a wrapped sentence, the criterion that replaces the old one). A
  // bare word such as "dropped" counts only when nothing else was put there.
  const dated = added.find((l) => MOVED_TO_TASK.test(l) || DATED_NOTE.test(l));
  return dated ?? (added.length === 1 ? notes[0] : undefined);
}

/** Boxes that are neither ticked nor accounted for under "Removed from the plan". */
export function openBoxes(spec: string): Criterion[] {
  const plan = parsePlan(spec);
  return plan.criteria.filter((c) => c.boxed && c.open && !plan.accountedIds.has(c.id));
}

/**
 * The "Removed from the plan" section only grows: entries of the old text that
 * the new text leaves out are put back, and `entries` are added.
 */
export function withRemovedEntries(before: string, after: string, entries: string[] = []): string {
  const next = parsePlan(after);
  const present = new Set(next.removedEntries.map((l) => l.trim()));
  const missing = [...parsePlan(before).removedEntries, ...entries].filter((l) => {
    const line = l.trim();
    if (present.has(line)) return false;
    present.add(line);
    return true;
  });
  if (missing.length === 0) return after;

  const lines = [...next.lines];
  const headingAt = lines.findIndex((l) => {
    const h = l.match(HEADING);
    return h !== null && REMOVED_HEADING.test(h[2] ?? "");
  });
  if (headingAt < 0) {
    const body = after.replace(/\s+$/, "");
    return `${body}\n\n## ${REMOVED_SECTION_TITLE}\n\n${missing.join("\n")}\n`;
  }
  const level = (lines[headingAt]?.match(HEADING)?.[1] ?? "##").length;
  let end = headingAt + 1;
  while (end < lines.length) {
    const h = lines[end]?.match(HEADING);
    if (h && (h[1] ?? "").length <= level) break;
    end++;
  }
  let insertAt = end;
  while (insertAt > headingAt + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt--;
  const lead = insertAt === headingAt + 1 ? [""] : [];
  const trail = insertAt < lines.length ? [] : [""];
  lines.splice(insertAt, 0, ...lead, ...missing, ...trail);
  return lines.join("\n");
}
