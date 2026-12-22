/**
 * Check judged requests against the records they name.
 *
 * An agent splits each message into requests and gives each one a state. This
 * is the part that does not take its word for it: every message must be
 * accounted for, every named record must exist, and the record must be able to
 * carry the state. What it cannot see is whether a task really covers what he
 * asked for. A second reader checks that.
 */
import { z } from "zod";

import { OPEN_ASK_STATES } from "../ask/state-machine";
import { TASK_STATUS } from "../tasks/taskConstants";
import type { AuditChat, AuditMessage } from "./messages";

const REQUEST_STATES = ["merged", "answered", "dropped", "open", "gap"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

const filled = z.string().trim().min(1);

const noRequestSchema = z.strictObject({
  /** Why the message asks for nothing. */
  none: filled,
});

const requestSchema = z.strictObject({
  /** What he asked for, in one line. */
  request: filled,
  state: z.enum(REQUEST_STATES),
  /** The task, PR or ask that carries it. */
  record: filled.optional(),
  /** Who does an open request: a chat, or a work package (`mt#N`). */
  owner: filled.optional(),
  /** His own words, and the message id or `ask#N` they stand in. */
  words: z.strictObject({ in: filled, quote: filled }).optional(),
  /** For a gap: what was looked for and not found. */
  why: z.string().optional(),
});

const requestsSchema = z.strictObject({ requests: z.array(requestSchema).min(1) });

type JudgedRequest = z.infer<typeof requestSchema>;

/** What Minsky or GitHub says about a record a request names. */
export interface RecordFact {
  kind: string;
  outcome: "found" | "absent" | "unavailable" | "unparseable";
  status?: string;
  title?: string;
  /** For an ask: his answer, as text. Unset when somebody else, or nobody, answered it. */
  hisAnswer?: string;
}
type Facts = ReadonlyMap<string, RecordFact>;

export interface AuditRow {
  /** Unset when an answer names a message that is not in the set. */
  message?: AuditMessage;
  request?: string;
  why: string;
}

export interface OpenRow {
  message: AuditMessage;
  request: string;
  record: string;
  owner: string;
}

export interface AuditReport {
  chats: ReadonlyArray<Pick<AuditChat, "id" | "title">>;
  messages: number;
  /** Messages judged to hold no request. */
  none: number;
  /** Requests whose state holds, by state. */
  counts: Record<RequestState, number>;
  open: OpenRow[];
  /** Requests nobody owns. */
  gaps: AuditRow[];
  /** Messages nobody judged, and requests whose record does not carry the state. */
  refused: AuditRow[];
  /** Requests whose record could not be looked up. */
  unchecked: AuditRow[];
  /** True only when there is no gap, nothing refused and nothing left unchecked. */
  finished: boolean;
}

/** Why a request cannot keep its state, or null when it can. */
type Objection = { list: "refused" | "unchecked"; why: string } | null;

const refuse = (why: string): Objection => ({ list: "refused", why });
const notLookedUp = (ref: string): Objection => ({
  list: "unchecked",
  why: `${ref} could not be looked up`,
});

const isRef = (name: string): boolean => /^[a-z]+#\d+$/i.test(name);
const plain = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Undefined when this kind of record cannot show that something is finished. */
function isFinished({ kind, status }: RecordFact): boolean | undefined {
  if (kind === "changeset") return status === "merged";
  if (kind === "task") return status === TASK_STATUS.DONE;
  return undefined;
}

/** Undefined when this kind of record cannot hold open work. */
function isOpen({ kind, status }: RecordFact): boolean | undefined {
  if (kind === "task") return status !== TASK_STATUS.DONE && status !== TASK_STATUS.CLOSED;
  // An answered ask no longer waits for him: his answer needs a record of its own.
  if (kind === "ask") return status !== "responded" && OPEN_ASK_STATES.some((s) => s === status);
  return undefined;
}

function checkRecord(
  ref: string | undefined,
  facts: Facts,
  needs: string,
  holds: (fact: RecordFact) => boolean | undefined
): Objection {
  if (!ref) return refuse(needs);
  const fact = facts.get(ref);
  if (!fact || fact.outcome === "unavailable") return notLookedUp(ref);
  if (fact.outcome === "absent") return refuse(`${ref} does not exist`);
  if (fact.outcome === "unparseable") return refuse(`"${ref}" is not a task, PR or ask`);
  const verdict = holds(fact);
  if (verdict) return null;
  return refuse(verdict === undefined ? needs : `${needs}, and ${ref} is ${fact.status}`);
}

function checkOwner(
  owner: string | undefined,
  facts: Facts,
  chats: AuditReport["chats"]
): Objection {
  if (!owner) return refuse('"open" needs an owner: the chat or work package that will do it');
  const closing = chats.some(({ id, title }) =>
    [id, title].some((name) => name && plain(name) === plain(owner))
  );
  if (closing) return refuse(`"${owner}" is being closed, so it cannot own open work`);
  return isRef(owner) ? checkRecord(owner, facts, "an owner must be open", isOpen) : null;
}

function checkWords(
  { state, words }: JudgedRequest,
  asked: AuditMessage,
  his: ReadonlyMap<string, AuditMessage>,
  facts: Facts
): Objection {
  if (!words) {
    return refuse(`"${state}" needs his words, from a later message of his or an ask he answered`);
  }
  const message = his.get(words.in);
  const fact = facts.get(words.in);
  if (!message && !isRef(words.in)) return refuse(`no message of his has the id ${words.in}`);
  if (!message && (!fact || fact.outcome === "unavailable")) return notLookedUp(words.in);
  if (message && message.at <= asked.at) {
    return refuse(`message ${words.in} is not later than the request`);
  }
  const text = message?.text ?? fact?.hisAnswer;
  if (!text) return refuse(`${words.in} has no answer from him`);
  if (plain(text).includes(plain(words.quote))) return null;
  return refuse(`he did not write "${words.quote}" in ${words.in}`);
}

/** A question to him that a chat ended on. Its last character says so. */
const endsOnQuestion = (message: AuditMessage): boolean =>
  message.from === "chat" && message.text.trimEnd().endsWith("?");

const entriesOf = (answers: unknown): Array<[string, unknown]> =>
  answers !== null && typeof answers === "object" ? Object.entries(answers) : [];

/** Every task, PR and ask the answers rely on, so that they can be looked up in one go. */
export function namedRecords(answers: unknown): string[] {
  const refs = new Set<string>();
  for (const [, judgement] of entriesOf(answers)) {
    for (const { record, owner, words } of requestsSchema.safeParse(judgement).data?.requests ??
      []) {
      if (record) refs.add(record);
      if (owner && isRef(owner)) refs.add(owner);
      if (words && isRef(words.in)) refs.add(words.in);
    }
  }
  return [...refs];
}

export function checkRequests(input: {
  messages: readonly AuditMessage[];
  /** The chats that are being closed. None of them can own what is left. */
  chats: AuditReport["chats"];
  /** What the judging agent wrote: one entry per message id. */
  answers: unknown;
  facts: Facts;
}): AuditReport {
  const { messages, chats, facts } = input;
  const judgements = new Map(entriesOf(input.answers));
  const his = new Map(messages.filter((m) => m.from === "him").map((m) => [m.id, m]));
  const known = new Set(messages.map((m) => m.id));
  const report: AuditReport = {
    chats,
    messages: messages.length,
    none: 0,
    counts: { merged: 0, answered: 0, dropped: 0, open: 0, gap: 0 },
    open: [],
    gaps: [],
    refused: [...judgements.keys()]
      .filter((id) => !known.has(id))
      .map((id) => ({ why: `no message has the id ${id}` })),
    unchecked: [],
    finished: false,
  };

  const objectTo = (judged: JudgedRequest, message: AuditMessage): Objection => {
    const { state, record, owner } = judged;
    if (state === "merged") {
      return checkRecord(
        record,
        facts,
        '"merged" needs a merged PR or a finished task',
        isFinished
      );
    }
    if (state === "open") {
      const objection = checkRecord(record, facts, '"open" needs an open task or ask', isOpen);
      return objection ?? checkOwner(owner, facts, chats);
    }
    return checkWords(judged, message, his, facts);
  };

  for (const message of messages) {
    const judgement = judgements.get(message.id);
    if (judgement === undefined) {
      report.refused.push({ message, why: "not judged yet" });
      continue;
    }
    if (noRequestSchema.safeParse(judgement).success) {
      if (endsOnQuestion(message)) {
        report.refused.push({
          message,
          why: "the chat ended on a question to him: it asks him something",
        });
      } else {
        report.none += 1;
      }
      continue;
    }
    const { data, error } = requestsSchema.safeParse(judgement);
    if (!data) {
      const issue = error?.issues[0];
      report.refused.push({ message, why: `${issue?.path.join(".")}: ${issue?.message}` });
      continue;
    }
    for (const judged of data.requests) {
      const { request, state, record = "", owner = "", why } = judged;
      if (state === "gap") {
        report.counts.gap += 1;
        report.gaps.push({ message, request, why: why || "no record" });
        continue;
      }
      const objection = objectTo(judged, message);
      if (objection) {
        report[objection.list].push({ message, request, why: objection.why });
        continue;
      }
      report.counts[state] += 1;
      if (state === "open") report.open.push({ message, request, record, owner });
    }
  }

  report.finished = [report.gaps, report.refused, report.unchecked].every((rows) => !rows.length);
  return report;
}

/** The report as text: the counts always, then every row that keeps it from being finished. */
export function renderReport(report: AuditReport): string {
  const { counts, chats, gaps, refused, unchecked, open } = report;
  const titles = new Map(chats.map(({ id, title }) => [id, title || id]));
  const row = ({ message, request, why }: AuditRow): string => {
    const where = message
      ? `[${message.id}, ${message.at.slice(0, 16).replace("T", " ")}Z, ${titles.get(message.chat) ?? message.chat}] `
      : "";
    return `- ${where}${request ? `${request}: ` : ""}${why}`;
  };
  const section = (title: string, rows: string[]): string[] =>
    rows.length > 0 ? ["", `${title} (${rows.length})`, ...rows] : [];

  const total = counts.merged + counts.answered + counts.dropped + counts.open + counts.gap;
  return [
    `${chats.length} chats, ${report.messages} messages, ${report.none} of them without a request.`,
    `${total} requests: ${counts.merged} merged, ${counts.answered} answered, ${counts.dropped} dropped by him, ${counts.open} open, ${counts.gap} gaps.`,
    report.finished
      ? "Finished: every request has an outcome, or a record and an owner."
      : `NOT finished: ${gaps.length} gaps, ${refused.length} refused, ${unchecked.length} not looked up.`,
    ...section("Gaps, owned by nobody", gaps.map(row)),
    ...section("Refused", refused.map(row)),
    ...section("Could not be looked up, so run the check again", unchecked.map(row)),
    ...section(
      "Open, with record and owner",
      open.map((r) => `- ${r.record}, ${r.owner}: ${r.request}`)
    ),
  ].join("\n");
}
