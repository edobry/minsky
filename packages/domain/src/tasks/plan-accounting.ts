/**
 * The answer to a lost line: one entry per id, and what the server writes for it.
 *
 * `checkPlanEdit` (./plan-loss) names what an edit loses. This file reads the
 * caller's `accounting`, decides whether every finding has a valid entry, and
 * renders either the refusal or the lines for "Removed from the plan". Pure:
 * whether a task named in `moved:` is open is passed in, not looked up here.
 *
 * Shared by the edit commands and by the closing check, which asks the same
 * question about open boxes.
 */
import { type Criterion, type PlanBlock, type PlanCheck, normalizeLine } from "./plan-loss";

export type EntryVerb = "delivered" | "moved" | "dropped" | "kept" | "reworded";

export interface AccountingEntry {
  verb: EntryVerb;
  /** Where it was delivered, why it was dropped, the task it moved to, or the new line. */
  detail: string;
}

/** What the caller knows about the tasks named in `moved:` entries. */
export type TaskState = "open" | "finished" | "missing";

export type Accounting = Map<string, string>;

const TASK_ID = /^[a-z]{2,}#\d+$/i;

/**
 * The date written into an entry: the local date of the machine the server
 * runs on. Not the UTC date, which is already tomorrow on an evening west of
 * Greenwich.
 */
export function localDate(d: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
const VERBS: readonly EntryVerb[] = ["delivered", "moved", "dropped", "kept", "reworded"];

/**
 * Accepts the object form `{ "a1b2": "dropped: why" }` (MCP) and the list form
 * `["a1b2=dropped: why"]` (a repeated command-line flag). Anything else is
 * read as no accounting at all, so an old client keeps working.
 */
export function readAccounting(raw: unknown): Accounting {
  const entries: Accounting = new Map();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const cut = item.search(/[=:\s]/);
      if (cut > 0) entries.set(item.slice(0, cut).trim().toLowerCase(), item.slice(cut + 1).trim());
    }
  } else if (typeof raw === "string") {
    return readAccounting(raw.trim().startsWith("{") ? safeJson(raw) : [raw]);
  } else if (raw && typeof raw === "object") {
    for (const [id, value] of Object.entries(raw)) {
      if (typeof value === "string") entries.set(id.trim().toLowerCase(), value.trim());
    }
  }
  return entries;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // intentional-swallow: an unreadable accounting is no accounting; the refusal shows the form
    return undefined;
  }
}

export function parseEntry(text: string): AccountingEntry | null {
  const match = text.match(/^\s*([a-z]+)\s*(?::\s*([\s\S]*))?$/i);
  const verb = match?.[1]?.toLowerCase() as EntryVerb | undefined;
  if (!verb || !VERBS.includes(verb)) return null;
  // One line per entry: a reason with line breaks would be cut off when the
  // section is read back, and could start a heading or a box of its own.
  return { verb, detail: (match?.[2] ?? "").replace(/\s+/g, " ").trim() };
}

/** Task ids named by `moved:` entries, so the caller can look them up in one read. */
export function movedTargets(accounting: Accounting): string[] {
  const ids = new Set<string>();
  for (const text of accounting.values()) {
    const entry = parseEntry(text);
    if (entry?.verb === "moved" && TASK_ID.test(entry.detail)) ids.add(entry.detail);
  }
  return [...ids];
}

export type Settlement =
  | {
      ok: true;
      /** Lines to add under "Removed from the plan". */
      entries: string[];
      /** Lost lines the caller named as reworded; reported, not written. */
      reworded: Array<{ from: string; to: string }>;
    }
  | { ok: false; message: string };

interface Asked {
  id: string;
  /** The line as shown to the caller. */
  shown: string;
  criterion?: Criterion;
  block?: PlanBlock;
}

/**
 * Decide an edit that loses something. Every lost line and every block needs
 * one valid entry; otherwise the result is the refusal text, which lists each
 * line with its id and shows the parameter for the second try.
 */
export function settlePlanEdit(args: {
  taskId: string;
  check: PlanCheck;
  accounting: Accounting;
  /** The new text; a `reworded:` entry must quote a line of it. */
  after: string;
  /** Date written into the entries, as YYYY-MM-DD. */
  today: string;
  taskStates: ReadonlyMap<string, TaskState>;
}): Settlement {
  const { taskId, check, accounting, after, today, taskStates } = args;
  const asked: Asked[] = [
    ...check.lost.map((criterion) => ({ id: criterion.id, shown: criterion.text, criterion })),
    ...check.blocks.map((block) => ({ id: block.id, shown: block.line, block })),
  ];
  const entries: string[] = [];
  const reworded: Array<{ from: string; to: string }> = [];
  const problems = new Map<string, string>();
  const newText = normalizeLine(after);

  for (const item of asked) {
    const text = accounting.get(item.id);
    if (text === undefined) {
      problems.set(item.id, "no entry");
      continue;
    }
    const entry = parseEntry(text);
    if (!entry) {
      problems.set(item.id, `"${text}" starts with none of ${VERBS.join(", ")}`);
      continue;
    }
    const problem = entryProblem(entry, item, taskStates, newText, taskId);
    if (problem) {
      problems.set(item.id, problem);
      continue;
    }
    if (entry.verb === "reworded") reworded.push({ from: item.shown, to: entry.detail });
    else entries.push(renderEntry(entry, item, today));
  }

  if (problems.size === 0) return { ok: true, entries, reworded };
  return { ok: false, message: renderRefusal(taskId, asked, problems, check.offered ?? {}) };
}

function entryProblem(
  entry: AccountingEntry,
  item: Asked,
  taskStates: ReadonlyMap<string, TaskState>,
  newText: string,
  taskId: string
): string | null {
  switch (entry.verb) {
    case "kept":
      return item.block ? null : '"kept" is for a block; this line is gone from the text';
    case "reworded":
      if (item.block) return '"reworded" is for a line, not for a block';
      if (entry.detail === "") return "reworded: needs the new line";
      return newText.includes(normalizeLine(entry.detail))
        ? null
        : "the new text does not contain the line given after reworded:";
    case "moved": {
      if (!TASK_ID.test(entry.detail)) return "moved: needs one task id, for example moved: mt#123";
      if (entry.detail.toLowerCase() === taskId.trim().toLowerCase()) {
        return `${entry.detail} is the task being edited; a line cannot move to the task it is taken from`;
      }
      const state = taskStates.get(entry.detail) ?? "missing";
      if (state === "missing") return `${entry.detail} does not exist`;
      return state === "finished" ? `${entry.detail} is finished; name a task that is open` : null;
    }
    case "delivered":
      return entry.detail === "" ? "delivered: needs where" : null;
    case "dropped":
      return entry.detail === "" ? "dropped: needs why" : null;
  }
}

function renderEntry(entry: AccountingEntry, item: Asked, today: string): string {
  const what = item.block ? `the block "${item.shown}"` : `"${item.shown}"`;
  switch (entry.verb) {
    case "moved":
      return `- [${item.id}] moved to ${entry.detail}, ${today}: ${what}`;
    case "kept":
      return `- [${item.id}] kept, ${today}: ${what} leaves the older criteria in force`;
    default:
      return `- [${item.id}] ${entry.verb}, ${today}: ${what}. ${entry.detail}`;
  }
}

const SHOWN_LENGTH = 160;

function renderRefusal(
  taskId: string,
  asked: Asked[],
  problems: Map<string, string>,
  offered: Record<string, string>
): string {
  const shorten = (s: string) => (s.length > SHOWN_LENGTH ? `${s.slice(0, SHOWN_LENGTH)}…` : s);
  const lost = asked.filter((a) => a.criterion);
  const blocks = asked.filter((a) => a.block);
  const out: string[] = [`Not saved. Nothing in ${taskId} was changed.`];
  if (lost.length > 0) {
    out.push(
      `This edit loses ${lost.length} open ${lost.length === 1 ? "line" : "lines"} of the plan:`,
      ...lost.map((a) => `  ${a.id}  "${shorten(a.shown)}"`)
    );
  }
  if (blocks.length > 0) {
    out.push(
      "It adds a block that overrules the older criteria or parks the task:",
      ...blocks.map((a) => `  ${a.id}  ${shorten(a.shown)}`)
    );
  }
  const wrong = [...problems].filter(([, problem]) => problem !== "no entry");
  if (wrong.length > 0) {
    out.push("Entries that do not hold:", ...wrong.map(([id, problem]) => `  ${id}  ${problem}`));
  }
  const example = Object.fromEntries(
    asked.map((a) => {
      const note = offered[a.id]?.replace(/\s+/g, " ").trim();
      return [a.id, a.block ? "kept" : `dropped: ${note ?? "<why>"}`] as const;
    })
  );
  const hasOffer = asked.some((a) => offered[a.id] !== undefined);
  out.push(
    "Send the same call again with one entry per id:",
    `  accounting: ${JSON.stringify(example)}`,
    'An entry is "delivered: <where>", "moved: <open task id>", "dropped: <why>" or',
    '"reworded: <the new line>". For a block, "kept" says the older criteria stay in force.',
    ...(hasOffer
      ? [
          "Where the new text has a dated note beside a lost line, it is filled in above as the entry:",
          "send it as it is if the note is about that line, or correct it.",
        ]
      : []),
    "No entry is needed where a dated note in the line's place is about that line: it names",
    "its id, or shares two of its words."
  );
  return out.join("\n");
}
