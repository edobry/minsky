/** A reference is evidence for review. Only a reviewed open task can own an answer.
 * Neither a reference nor an owner demonstrates that the requested work happened.
 */
import { TaskStatus } from "@minsky/domain/tasks/taskConstants";
import { isTerminal } from "@minsky/domain/tasks/workflows";

export const DECISION_KINDS = ["direction.decide", "authorization.approve"] as const;

export interface AskRow {
  id: string;
  shortId: string | null;
  kind: string;
  state: string;
  projectId: string | null;
  parentTaskId: string | null;
  requestor: string;
  title: string;
  /** Filed by `session_commit` for one commit, not by an agent with a question. */
  machineFiled: boolean;
  respondedAt: string | null;
  options: unknown;
  response: unknown;
}

export interface ParentRow {
  id: string;
  status: string | null;
  projectId: string | null;
}

export interface OpenTaskRow {
  id: string;
  title: string | null;
  /** Null when the task has no stored spec. */
  spec: string | null;
}

export interface FollowThroughSnapshot {
  projectId: string;
  asks: readonly AskRow[];
  /** Scoped identities that could collide with a candidate, including other kinds and states. */
  relatedAskIds: readonly string[];
  parents: readonly ParentRow[];
  /** The open tasks of the project. */
  openTasks: readonly OpenTaskRow[];
}

export interface OperatorAnswer {
  choice?: string;
  choiceLabel?: string;
  choiceDescription?: string;
  approved?: boolean;
  message?: string;
  /** The operator's own words beside the choice. They can narrow or reverse it. */
  notes: string[];
  /** Words of the agent that recorded a chat answer. Not the operator's. */
  recorderNote?: string;
}

export type Exclusion =
  | "other-kind"
  | "not-answered"
  | "not-operator"
  | "relayed-by-agent"
  | "other-project"
  | "no-project"
  | "machine-filed"
  | "synthetic"
  | "unreadable-answer";

/** Exclusions a reader may want to overrule. The others are rule closes or another project's. */
const NAMED_EXCLUSIONS: ReadonlySet<Exclusion> = new Set<Exclusion>([
  "relayed-by-agent",
  "no-project",
  "machine-filed",
  "synthetic",
  "unreadable-answer",
]);

export type ParentState = "finished" | "open" | "none" | "not-found" | "unknown";

const OPERATOR = "operator";
const SYNTHETIC_REQUESTOR = /\blive-(?:probe|verification)\b/i;
const SYNTHETIC_TITLE =
  /^\s*\[[^\]]*\bprobe\b[^\]]*\]|\blive probe\b|\btest only\b|\btest by\b.*\bplease ignore\b/i;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function words(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The recorded answer with every note beside it, or null when nothing readable is stored. */
export function readOperatorAnswer(ask: AskRow): OperatorAnswer | null {
  const response = record(ask.response);
  const payload = record(response["payload"]);
  const inChat = record(response["inChat"]);

  const chosen = words(payload["chosen"]);
  const alternative = words(payload["option"]);
  if (chosen && alternative && chosen !== alternative) return null;
  const choice = chosen ?? alternative;
  const message = words(payload["message"]) ?? words(response["payload"]);
  const approved = typeof payload["approved"] === "boolean" ? payload["approved"] : undefined;
  if (choice === undefined && message === undefined && approved === undefined) return null;

  const options = Array.isArray(ask.options) ? ask.options.map(record) : [];
  const option = options.find((each) => String(each["value"]) === choice);
  const label = words(option?.["label"]);
  const description = words(option?.["description"]);
  const recorderNote = words(inChat["note"]);
  const notes = [words(response["note"]), words(payload["note"]), words(inChat["message"])].filter(
    (note): note is string => note !== undefined && note !== message
  );

  return {
    ...(choice !== undefined ? { choice } : {}),
    ...(label !== undefined ? { choiceLabel: label } : {}),
    ...(description !== undefined ? { choiceDescription: description } : {}),
    ...(approved !== undefined ? { approved } : {}),
    ...(message !== undefined ? { message } : {}),
    notes,
    ...(recorderNote !== undefined ? { recorderNote } : {}),
  };
}

/** Why an ask is left out, or null when it holds an answer the operator gave in this project. */
export function exclusionOf(ask: AskRow, projectId: string): Exclusion | null {
  if (!(DECISION_KINDS as readonly string[]).includes(ask.kind)) return "other-kind";
  if (ask.state !== "closed" && ask.state !== "responded") return "not-answered";
  // The responder used to be free text, and some agents wrote "not the operator" into it.
  const responder = words(record(ask.response)["responder"]);
  if (responder !== OPERATOR) {
    return responder?.startsWith(`${OPERATOR} `) ? "relayed-by-agent" : "not-operator";
  }
  if (ask.projectId === null) return "no-project";
  if (ask.projectId !== projectId) return "other-project";
  if (ask.machineFiled) return "machine-filed";
  if (SYNTHETIC_REQUESTOR.test(ask.requestor) || SYNTHETIC_TITLE.test(ask.title)) {
    return "synthetic";
  }
  return readOperatorAnswer(ask) === null ? "unreadable-answer" : null;
}

interface AskCitations {
  shortIds: ReadonlySet<string>;
  ids: ReadonlySet<string>;
}

interface AmbiguousReference {
  task: string;
  prefix: string;
  matches: number;
}

const SHORT_ID = /(?<![a-z0-9_-])ask#\d+(?![a-z0-9_])/g;
const ID_PART = /(?<![a-z0-9_-])[0-9a-f]{8}(?:-[0-9a-f]+)*(?![a-z0-9_])/g;
export const PREFIX_CHARS = 8;

// All scoped identities with a candidate's first eight digits count, even open or excluded Asks.
function identityIndex(snapshot: FollowThroughSnapshot) {
  const index = new Map<string, Set<string>>();
  const ids = [
    ...snapshot.asks.filter((a) => a.projectId === snapshot.projectId).map((a) => a.id),
    ...snapshot.relatedAskIds,
  ];
  for (const id of ids) {
    const key = id.slice(0, PREFIX_CHARS).toLowerCase();
    const group = index.get(key) ?? new Set<string>();
    group.add(id.toLowerCase());
    index.set(key, group);
  }
  return index;
}

function askCitationsIn(
  task: OpenTaskRow,
  index: ReadonlyMap<string, ReadonlySet<string>>,
  ambiguous: AmbiguousReference[]
): AskCitations {
  const lower = `${task.title ?? ""}\n${task.spec ?? ""}`
    .toLowerCase()
    .replaceAll("ask%23", "ask#");
  const ids = new Set<string>();
  for (const part of new Set(lower.match(ID_PART) ?? [])) {
    const group = index.get(part.slice(0, PREFIX_CHARS));
    if (!group) continue;
    const matches = [...group].filter((id) => id.startsWith(part));
    const [match] = matches;
    if (matches.length === 1 && match) ids.add(match);
    else if (matches.length > 1)
      ambiguous.push({ task: task.id, prefix: part, matches: matches.length });
  }
  return { shortIds: new Set(lower.match(SHORT_ID) ?? []), ids };
}

function citesAsk(citations: AskCitations, ask: Pick<AskRow, "id" | "shortId">): boolean {
  return (
    (ask.shortId !== null && citations.shortIds.has(ask.shortId.toLowerCase())) ||
    citations.ids.has(ask.id.toLowerCase())
  );
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set(Object.values(TaskStatus));

/** False for a status that is not in the task vocabulary: its meaning is unknown, not open. */
export function isOpenStatus(status: string | null): boolean {
  return status !== null && KNOWN_STATUSES.has(status) && !isTerminal(status);
}

export function parentStateOf(
  parentTaskId: string | null,
  parents: ReadonlyMap<string, ParentRow>,
  projectId: string
): ParentState {
  if (!parentTaskId) return "none";
  const parent = parents.get(parentTaskId);
  if (!parent) return "not-found";
  if (parent.projectId !== projectId || parent.status === null) return "unknown";
  if (isTerminal(parent.status)) return "finished";
  return isOpenStatus(parent.status) ? "open" : "unknown";
}

/** One answer on a list. It holds no question, choice or note, so a list can be shared. */
export interface FollowThroughRow {
  ref: string;
  kind: string;
  respondedAt: string | null;
  parentTaskId: string | null;
  parentState: ParentState;
  hasNote: boolean;
  citedBy: string[];
  owner?: string;
}

export interface ReviewedOwner {
  ask: string;
  task: string;
}

export interface RefusedOwner extends ReviewedOwner {
  reason: "ask-not-a-candidate" | "task-not-open-here" | "task-does-not-name-ask";
}

export interface FollowThroughProjection {
  counts: {
    read: number;
    kept: number;
    excluded: Partial<Record<Exclusion, number>>;
    parents: Record<ParentState, number>;
    noOpenCitation: number;
    citedOnly: number;
    owned: number;
    openTasks: number;
    openTasksWithoutSpec: number;
  };
  /** Answers to review, including those with only incidental references. */
  reviewQueue: string[];
  unresolvedParents: string[];
  ambiguousReferences: AmbiguousReference[];
  noOpenCitation: FollowThroughRow[];
  citedOnly: FollowThroughRow[];
  owned: FollowThroughRow[];
  excluded: { ref: string; reason: Exclusion }[];
  refusedOwners: RefusedOwner[];
}

export interface ProjectionOptions {
  owners?: readonly ReviewedOwner[];
  omitTasks?: readonly string[];
}

const refOf = (ask: Pick<AskRow, "id" | "shortId">): string => ask.shortId ?? ask.id;

function numberIn(ref: string): number {
  const match = /#(\d+)$/.exec(ref);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function byAnswerTime(a: AskRow, b: AskRow): number {
  const time = (ask: AskRow) => {
    const value = Date.parse(ask.respondedAt ?? "");
    return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
  };
  return (
    time(a) - time(b) ||
    numberIn(refOf(a)) - numberIn(refOf(b)) ||
    (a.id < b.id ? -1 : Number(a.id > b.id))
  );
}

export function projectFollowThrough(
  snapshot: FollowThroughSnapshot,
  { owners = [], omitTasks = [] }: ProjectionOptions
): FollowThroughProjection {
  const { projectId } = snapshot;
  const omitted = new Set(
    omitTasks.filter((id) => snapshot.openTasks.some((task) => task.id === id))
  );
  const parents = new Map(snapshot.parents.filter((p) => !omitted.has(p.id)).map((p) => [p.id, p]));
  const index = identityIndex(snapshot);
  const ambiguousReferences: AmbiguousReference[] = [];
  const unresolvedParents: string[] = [];
  const tasks = snapshot.openTasks
    .filter((task) => !omitted.has(task.id))
    .map((task) => ({
      id: task.id,
      citations: askCitationsIn(task, index, ambiguousReferences),
    }))
    .sort((a, b) => numberIn(a.id) - numberIn(b.id));
  const openIds = new Set(tasks.map((task) => task.id));

  const excludedCounts: Partial<Record<Exclusion, number>> = {};
  const excluded: FollowThroughProjection["excluded"] = [];
  const parentCounts: Record<ParentState, number> = {
    finished: 0,
    open: 0,
    none: 0,
    "not-found": 0,
    unknown: 0,
  };
  const candidates = new Map<string, FollowThroughRow>();
  let kept = 0;

  for (const ask of [...snapshot.asks].sort(byAnswerTime)) {
    const ref = refOf(ask);
    const reason = exclusionOf(ask, projectId);
    if (reason !== null) {
      excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1;
      if (NAMED_EXCLUSIONS.has(reason)) excluded.push({ ref, reason });
      continue;
    }
    kept += 1;
    const parentState = parentStateOf(ask.parentTaskId, parents, projectId);
    parentCounts[parentState] += 1;
    if (parentState === "open") continue;
    if (parentState === "unknown") {
      unresolvedParents.push(ref);
      continue;
    }
    candidates.set(ref, {
      ref,
      kind: ask.kind,
      respondedAt: ask.respondedAt,
      parentTaskId: ask.parentTaskId || null,
      parentState,
      hasNote: (readOperatorAnswer(ask)?.notes.length ?? 0) > 0,
      citedBy: tasks.filter((task) => citesAsk(task.citations, ask)).map((task) => task.id),
    });
  }

  const refusedOwners: RefusedOwner[] = [];
  const accepted = new Map<string, string>();
  for (const { ask, task } of owners) {
    const row = candidates.get(ask);
    if (!row) refusedOwners.push({ ask, task, reason: "ask-not-a-candidate" });
    else if (!openIds.has(task)) refusedOwners.push({ ask, task, reason: "task-not-open-here" });
    else if (!row.citedBy.includes(task)) {
      refusedOwners.push({ ask, task, reason: "task-does-not-name-ask" });
    } else accepted.set(ask, task);
  }

  const rows = [...candidates.values()];
  const owned = rows.flatMap((row) => {
    const owner = accepted.get(row.ref);
    return owner === undefined ? [] : [{ ...row, owner }];
  });
  const unowned = rows.filter((row) => !accepted.has(row.ref));
  const noOpenCitation = unowned.filter((row) => row.citedBy.length === 0);
  const citedOnly = unowned.filter((row) => row.citedBy.length > 0);

  return {
    counts: {
      read: snapshot.asks.length,
      kept,
      excluded: excludedCounts,
      parents: parentCounts,
      noOpenCitation: noOpenCitation.length,
      citedOnly: citedOnly.length,
      owned: owned.length,
      openTasks: tasks.length,
      openTasksWithoutSpec: snapshot.openTasks.filter(
        (task) => task.spec === null && !omitted.has(task.id)
      ).length,
    },
    reviewQueue: unowned.map((row) => row.ref),
    unresolvedParents,
    ambiguousReferences: ambiguousReferences.sort(
      (a, b) => a.task.localeCompare(b.task) || a.prefix.localeCompare(b.prefix)
    ),
    noOpenCitation,
    citedOnly,
    owned,
    excluded,
    refusedOwners,
  };
}

export interface FollowThroughReport {
  asStored: FollowThroughProjection;
  /** The same records read as if the omitted tasks did not exist. */
  withOmission?: FollowThroughProjection;
  /** Omitted tasks that were not among the open ones, so leaving them out changed nothing. */
  omittedNotFound: string[];
}

export function buildFollowThroughReport(
  snapshot: FollowThroughSnapshot,
  { owners = [], omitTasks = [] }: ProjectionOptions
): FollowThroughReport {
  const open = new Set(snapshot.openTasks.map((task) => task.id));
  return {
    asStored: projectFollowThrough(snapshot, { owners }),
    ...(omitTasks.length > 0
      ? { withOmission: projectFollowThrough(snapshot, { owners, omitTasks }) }
      : {}),
    omittedNotFound: omitTasks.filter((task) => !open.has(task)),
  };
}

function spread<T>(rows: readonly T[], size: number): T[] {
  if (size >= rows.length) return [...rows];
  if (size <= 1) return rows.slice(0, size);
  return Array.from({ length: size }, (_, i) =>
    Math.round((i * (rows.length - 1)) / (size - 1))
  ).flatMap((index) => rows.slice(index, index + 1));
}

/**
 * A sample for reading by hand: an equal share per kind, evenly spaced over rows that are already
 * in time order. A kind with fewer rows than its share gives the rest to the others.
 */
export function sampleAcrossAges<T extends { kind: string }>(
  rows: readonly T[],
  size: number
): T[] {
  const kinds = new Set(rows.map((row) => row.kind));
  const groups = [...kinds]
    .map((kind) => rows.filter((r) => r.kind === kind))
    .sort((a, b) => a.length - b.length);
  const picked = new Set<T>();
  groups.forEach((group, index) => {
    const share = Math.floor((size - picked.size) / (groups.length - index));
    for (const row of spread(group, share)) picked.add(row);
  });
  return rows.filter((row) => picked.has(row));
}
