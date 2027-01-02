/**
 * Check judged requests against the records they name.
 *
 * An agent splits each message into requests and gives each one a state. This
 * is the part that does not take its word for it: every message must be
 * accounted for, every named record must exist, and the record must be able to
 * carry the state. A direction (a goal, a strategy, a principle, an approved
 * proposal) is settled by none of the states: it needs a record that holds his
 * own words, and it has to be in the successor's brief.
 *
 * What it cannot see is whether a message states a direction, whether a task
 * really covers what he asked for, and whether the named owner was told. The
 * first is the judging agent's call, and he is shown the list at the end. A
 * second reader checks the other two.
 */
import { z } from "zod";

import { holdsWords } from "./direction-record";
import { endsOnQuestion, type AuditChat, type AuditMessage } from "./messages";
import {
  checkRecord,
  checkWords,
  filled,
  isFinished,
  isOpen,
  isRef,
  plain,
  refuse,
  wordsSchema,
  type Facts,
  type Objection,
} from "./records";
import { checkStanding, standingSchema, type JudgedStanding, type StandingState } from "./standing";

export type { RecordFact } from "./records";

const REQUEST_STATES = ["merged", "answered", "dropped", "open", "unconfirmed", "gap"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

const noRequestSchema = z.strictObject({
  /** Why the message asks for nothing. */
  none: filled,
});

const requestSchema = z.strictObject({
  /** `question`: he wants to be told something. `request`: he wants something done. */
  kind: z.enum(["question", "request"]),
  /** What he asked for, in one line. */
  request: filled,
  state: z.enum(REQUEST_STATES),
  /** The task, PR, ask or memory that carries it. */
  record: filled.optional(),
  /** Who does an open request: a chat, or a work package (`mt#N`). */
  owner: filled.optional(),
  /** His own words, and the message id or `ask#N` they stand in. */
  words: wordsSchema.optional(),
  /** For a gap: what was looked for and not found. For an unconfirmed one: when it was done. */
  why: z.string().optional(),
});
const requestsSchema = z.strictObject({
  requests: z.array(z.discriminatedUnion("kind", [requestSchema, standingSchema])).min(1),
});

type JudgedRequest = z.infer<typeof requestSchema>;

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

export interface DirectionRow {
  message: AuditMessage;
  /** What he wants, in the judging agent's line. */
  request: string;
  quote: string;
  proposal?: string;
  record?: string;
  state: StandingState;
}

export interface AuditReport {
  chats: ReadonlyArray<Pick<AuditChat, "id" | "title">>;
  /** Messages he typed. */
  his: number;
  /** Inputs still to judge whose author cannot be established. */
  unverified: number;
  /** Messages to him that he has not answered. */
  unanswered: number;
  /** Messages judged to hold no request. */
  none: number;
  /** Requests whose state holds, by state. */
  counts: Record<RequestState, number>;
  open: OpenRow[];
  /** Requests nobody owns. */
  gaps: AuditRow[];
  /** Requests done or answered in a chat he has not written in since. Silence is not a yes. */
  unconfirmed: AuditRow[];
  /** Every direction found, for showing him. Neither an answer nor a merge settles one. */
  directions: DirectionRow[];
  /** Directions that stand in no record in his words. */
  unrecorded: AuditRow[];
  /** Messages nobody judged, and requests whose record does not carry the state. */
  refused: AuditRow[];
  /** Requests whose record could not be looked up. */
  unchecked: AuditRow[];
  /** True only when none of the five lists of rows above holds one. */
  finished: boolean;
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

const entriesOf = (answers: unknown): Array<[string, unknown]> =>
  answers !== null && typeof answers === "object" ? Object.entries(answers) : [];

const judgedIn = (answers: unknown) =>
  entriesOf(answers).flatMap(
    ([, judgement]) => requestsSchema.safeParse(judgement).data?.requests ?? []
  );

/** Every task, PR, ask and memory the answers rely on, so that they can be looked up in one go. */
export function namedRecords(answers: unknown): string[] {
  const refs = new Set<string>();
  for (const judged of judgedIn(answers)) {
    if (judged.record) refs.add(judged.record);
    const words = judged.kind === "standing" ? judged.ended : judged.words;
    if (words && isRef(words.in)) refs.add(words.in);
    if (judged.kind !== "standing" && judged.owner && isRef(judged.owner)) refs.add(judged.owner);
  }
  return [...refs];
}

/** The records named for a direction. Their text has to be read, not only their status. */
export function directionRecords(answers: unknown): string[] {
  const records = judgedIn(answers).flatMap((judged) =>
    judged.kind === "standing" && judged.record ? [judged.record] : []
  );
  return [...new Set(records)];
}

const NO_BRIEF =
  "these chats hold directions, and no successor's brief was named: name it, or say that no chat follows";

export function checkRequests(input: {
  messages: readonly AuditMessage[];
  /** The chats that are being closed. None of them can own what is left. */
  chats: AuditReport["chats"];
  /** What the judging agent wrote: one entry per message id. */
  answers: unknown;
  facts: Facts;
  /**
   * The text of what the next chat is given to start from. Every direction has
   * to stand there in his words. Null when no chat follows; leaving it out is
   * refused once a direction is found.
   */
  briefs?: readonly string[] | null;
  /** Refusals found before the judging: chats that were not read back to the first. */
  chain?: readonly AuditRow[];
}): AuditReport {
  const { messages, chats, facts, briefs } = input;
  const judgements = new Map(entriesOf(input.answers));
  const his = new Map(messages.filter((m) => m.from === "him").map((m) => [m.id, m]));
  const known = new Set(messages.map((m) => m.id));
  const report: AuditReport = {
    chats,
    his: his.size,
    unverified: messages.filter((m) => m.from === "unverified").length,
    unanswered: messages.filter((m) => m.from === "chat").length,
    none: 0,
    counts: { merged: 0, answered: 0, dropped: 0, open: 0, unconfirmed: 0, gap: 0 },
    open: [],
    gaps: [],
    unconfirmed: [],
    directions: [],
    unrecorded: [],
    refused: [
      ...(input.chain ?? []),
      ...[...judgements.keys()]
        .filter((id) => !known.has(id))
        .map((id) => ({ why: `no message has the id ${id}` })),
    ],
    unchecked: [],
    finished: false,
  };

  const objectTo = (judged: JudgedRequest, message: AuditMessage): Objection => {
    const { kind, state, record, owner } = judged;
    if (state === "merged") {
      return checkRecord(
        record,
        facts,
        '"merged" needs a merged PR, a finished task or a saved memory',
        isFinished
      );
    }
    if (state === "open") {
      const objection = checkRecord(record, facts, '"open" needs an open task or ask', isOpen);
      return objection ?? checkOwner(owner, facts, chats);
    }
    if (state === "answered" && kind !== "question") {
      return refuse(
        '"answered" settles a question only: work is merged, open or dropped, and a goal, a principle or an approved proposal is "standing"'
      );
    }
    return checkWords(judged, message, his, facts);
  };

  const addStanding = (judged: JudgedStanding, message: AuditMessage): void => {
    const { request, quote, proposal, record } = judged;
    const verdict = checkStanding(judged, message, his, facts);
    if ("list" in verdict) {
      report[verdict.list].push({ message, request, why: verdict.why });
      return;
    }
    const { state, why = "no record" } = verdict;
    report.directions.push({ message, request, quote, proposal, record, state });
    if (state === "unrecorded") report.unrecorded.push({ message, request, why });
    const quotes = proposal ? [quote, proposal] : [quote];
    const briefed = quotes.every((words) => briefs?.some((brief) => holdsWords(brief, words)));
    if (state === "recorded" && briefs && !briefed) {
      report.refused.push({
        message,
        request,
        why: "it is on record, but the successor's brief does not hold his words",
      });
    }
  };

  for (const message of messages) {
    const judgement = judgements.get(message.id);
    if (judgement === undefined) {
      report.refused.push({ message, why: "not judged yet" });
      continue;
    }
    if (noRequestSchema.safeParse(judgement).success) {
      if (message.from === "chat" && endsOnQuestion(message.text)) {
        report.refused.push({
          message,
          why: "it asks him something, and he has not answered",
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
      if (judged.kind === "standing") {
        addStanding(judged, message);
        continue;
      }
      const { request, state, record = "", owner = "", why } = judged;
      if (state === "gap" || state === "unconfirmed") {
        report.counts[state] += 1;
        const list = state === "gap" ? report.gaps : report.unconfirmed;
        list.push({ message, request, why: why || "no record" });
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

  if (briefs === undefined && report.directions.some(({ state }) => state !== "ended")) {
    report.refused.push({ why: NO_BRIEF });
  }
  const { gaps, unconfirmed, unrecorded, refused, unchecked } = report;
  report.finished = [gaps, unconfirmed, unrecorded, refused, unchecked].every(
    (rows) => rows.length === 0
  );
  return report;
}

export { renderDirections, renderReport } from "./report";
