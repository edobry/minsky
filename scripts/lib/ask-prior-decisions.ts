import type { Ask, InChatAnswer } from "@minsky/domain/ask/types";

export type Question = Pick<
  Ask,
  | "id"
  | "shortId"
  | "kind"
  | "state"
  | "projectId"
  | "parentTaskId"
  | "routingTarget"
  | "requestor"
  | "title"
  | "question"
  | "createdAt"
  | "respondedAt"
  | "closedAt"
  | "response"
  | "options"
  | "metadata"
>;

export interface LinkedTask {
  id: string;
  projectId: string | null;
  parentId: string | null;
  spec: string | null;
}

export interface PriorDecisionSource {
  tasks(ids: readonly string[]): Promise<LinkedTask[]>;
  asks(taskIds: readonly string[], askRefs: readonly string[]): Promise<Question[]>;
}

export interface PriorDecision {
  ref: string;
  id: string;
  kind: Ask["kind"];
  status: "open" | "answered";
  title: string;
  question: string;
  createdAt: string;
  answeredAt?: string;
  choice?: { value: string; label?: string };
  words?: string;
  /** The numbered part alone answers this question. The whole reply provides context. */
  selectedPart?: InChatAnswer["part"];
  wholeReply?: string;
  note?: string;
  recorderNote?: string;
  answeredVia?: string;
  parentTaskId?: string;
  foundThrough: string;
  warnings: string[];
}

export interface PriorDecisionReport {
  taskId: string;
  complete: boolean;
  gaps: string[];
  tasksRead: number;
  decisions: PriorDecision[];
  leftOut: { ref: string; reason: string }[];
}

export interface LookupOptions {
  excludeAsk?: string;
  asOf?: string;
}

const UNVERIFIED_RELAY = "unverified relay, check the original conversation before asking again";
const refOf = (a: Question) => a.shortId ?? a.id;
const refOrder = (a: Question, b: Question) =>
  refOf(a).localeCompare(refOf(b), "en", { numeric: true });
const date = (s?: string) => Date.parse(s ?? "");

export function snapshotSource(
  tasks: readonly LinkedTask[],
  asks: readonly Question[]
): PriorDecisionSource {
  return {
    tasks: async (ids) => tasks.filter((t) => ids.includes(t.id)),
    asks: async (ids, refs) =>
      asks.filter(
        (a) =>
          (a.parentTaskId && ids.includes(a.parentTaskId)) ||
          refs.includes(a.id) ||
          refs.includes(refOf(a))
      ),
  };
}

function readText(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function joinText(...values: unknown[]) {
  return (
    [...new Set(values.map(readText).filter((s): s is string => s !== undefined))].join("\n") ||
    undefined
  );
}

function addAnswer(item: PriorDecision, ask: Question) {
  const answer = ask.response;
  if (!answer) return;
  const { inChat, payload } = answer;
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const chosen = readText(p["chosen"]);
  const option = readText(p["option"]);
  const approval = p["approved"];
  const value = chosen ?? option;
  item.answeredAt = ask.respondedAt ?? ask.closedAt;
  item.answeredVia = answer.answeredVia;
  if (inChat?.part) {
    item.selectedPart = inChat.part;
    item.wholeReply = readText(inChat.message);
  }
  item.words = joinText(inChat?.part?.text ?? inChat?.message, p["message"], payload);
  item.note = joinText(answer.note, p["note"]);
  item.recorderNote = readText(inChat?.note);

  if (chosen && option && chosen !== option) {
    item.warnings.push("the recorded choice contradicts itself");
  } else if (value) {
    const options = inChat?.options ?? ask.options;
    const label = options?.find((o) => o.value === value)?.label;
    item.choice = label ? { value, label } : { value };
    if (options?.length && !label)
      item.warnings.push("the recorded choice is not one of its options");
  } else if (typeof approval === "boolean") {
    item.choice = { value: approval ? "approved" : "declined" };
  } else if (!item.words) {
    item.warnings.push("the recorded answer could not be read");
  }

  const edits: unknown = ask.metadata["editHistory"];
  if (!Number.isFinite(date(item.answeredAt))) {
    item.warnings.push("the answer date is not recorded");
  } else if (
    Array.isArray(edits) &&
    edits.some((e) => date(readText(e?.editedAt)) > date(item.answeredAt))
  ) {
    item.warnings.push("the question was edited after the answer");
  }
  if (inChat?.question && inChat.question !== ask.question)
    item.warnings.push("the question differs from the one answered in chat");
  if (inChat?.messageCut) item.warnings.push("only part of the chat message was recorded");
  if (ask.kind === "authorization.approve")
    item.warnings.push("an earlier approval gives no permission for a new action");
}

/** Classify using dates before inspecting a later response. Never show the answer during its own filing. */
function includeQuestion(report: PriorDecisionReport, ask: Question, path: string, cutoff: number) {
  const ref = refOf(ask);
  const skip = (reason: string) => report.leftOut.push({ ref, reason });
  if (!Number.isFinite(date(ask.createdAt))) {
    report.gaps.push(`${ref} has no usable creation date`);
    return;
  }
  if (date(ask.createdAt) >= cutoff) return;
  if (ask.kind === "coordination.notify") return skip("not a question for the operator");
  if (ask.metadata["commitMessage"] != null) return skip("automatic commit event");
  if (
    /\blive-(?:probe|verification)\b/i.test(ask.requestor) ||
    /^\s*\[[^\]]*\bprobe\b[^\]]*\]|\blive probe\b|\btest only\b|\btest by\b.*\bplease ignore\b/i.test(
      ask.title
    )
  ) {
    return skip("synthetic verification");
  }
  const ended = ask.state === "cancelled" || ask.state === "expired";
  const resolved = ask.state === "closed" || ask.state === "responded";
  const end = date(ask.respondedAt ?? ask.closedAt);
  if (Number.isFinite(cutoff) && (ended || resolved) && !Number.isFinite(end)) {
    report.gaps.push(`${ref} has no usable resolution date`);
    return;
  }
  const later = end >= cutoff;
  if (ended && !later) return skip("ended without an answer");
  const answered = resolved && !later;
  // No router has run yet, so who should answer is unknown. Listing it beats a silent omission.
  const unrouted = !answered && ask.routingTarget == null;
  if (answered) {
    const by = ask.response?.responder;
    if (!by || by === "policy" || by === "timeout" || by.startsWith("system:")) {
      return skip("closed by the system without an answer");
    }
    // Older records can describe a relayed reply in the responder field. That is a lead only.
    if (/^operator\s+/i.test(by)) return skip(UNVERIFIED_RELAY);
    if (by !== "operator") return skip("answer recorded by an agent, not the operator");
  } else if (!unrouted && ask.routingTarget !== "operator") {
    return skip("not a question for the operator");
  }

  const item: PriorDecision = {
    ref,
    id: ask.id,
    kind: ask.kind,
    status: answered ? "answered" : "open",
    title: ask.title,
    question: ask.question,
    createdAt: ask.createdAt,
    parentTaskId: ask.parentTaskId,
    foundThrough: `${path} ${ref}`,
    warnings: [],
  };
  if (unrouted) item.warnings.push("routing is pending, inspect this question before filing");
  if (answered) addAnswer(item, ask);
  report.decisions.push(item);
}

function flagConflicts(items: PriorDecision[]) {
  const groups = new Map<string, PriorDecision[]>();
  for (const d of items) {
    if (d.status !== "answered") continue;
    const key = d.title.trim().toLowerCase().replace(/\s+/g, " ");
    const group = groups.get(key) ?? [];
    const signature = (v: PriorDecision) => JSON.stringify([v.choice?.value, v.words, v.note]);
    for (const other of group) {
      if (signature(other) === signature(d)) continue;
      for (const [a, b] of [
        [d, other],
        [other, d],
      ] as const) {
        a.warnings.push(`a different answer to the same title is in ${b.ref}`);
      }
    }
    group.push(d);
    groups.set(key, group);
  }
}

const taskMarkers = /(?<![\w-])mt#\d+(?!\w)/gi;
const askMarkers =
  /(?<![\w-])ask#\d+(?!\w)|(?<=minsky:\/\/ask\/)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?![\w-])/gi;

const notFound = (ref: string) => `${ref} was not found`;

function names(task: LinkedTask, pattern: RegExp): string[] {
  return (task.spec ?? "").replaceAll("%23", "#").toLowerCase().match(pattern) ?? [];
}

/** Use the same reference grammar for the bounded database read and the in-memory walk. */
export function linkedIds(tasks: readonly LinkedTask[], kind: "task" | "ask"): string[] {
  const pattern = kind === "task" ? taskMarkers : askMarkers;
  return [...new Set(tasks.flatMap((task) => names(task, pattern)))];
}

/** Read the filing and its parent, then one hop from those two specs. No recursive graph walk. */
export async function findPriorDecisions(
  taskId: string,
  source: PriorDecisionSource,
  options: LookupOptions = {}
): Promise<PriorDecisionReport> {
  const cutoff = options.asOf === undefined ? Infinity : date(options.asOf);
  if (Number.isNaN(cutoff)) throw new Error("Invalid filing date");
  const filing = (await source.tasks([taskId])).find((row) => row.id === taskId);
  if (!filing) throw new Error(notFound(taskId));
  if (!filing.projectId) throw new Error(`${taskId} has no recorded project`);
  const report: PriorDecisionReport = {
    taskId,
    complete: true,
    gaps: [],
    tasksRead: 0,
    decisions: [],
    leftOut: [],
  };
  const paths = new Map<string, string>();
  const tasks = new Map<string, LinkedTask>();
  const accept = (id: string, row: LinkedTask | undefined, path: string) => {
    paths.set(id, path);
    if (!row) report.gaps.push(notFound(id));
    else if (row.projectId !== filing.projectId)
      report.gaps.push(`${id} belongs to another project and was not read`);
    else {
      tasks.set(id, row);
      if (row.spec === null) report.gaps.push(`${id} has no readable spec`);
    }
  };
  accept(taskId, filing, taskId);
  const parent = filing.parentId;
  if (parent && parent !== taskId) {
    const row = (await source.tasks([parent])).find((t) => t.id === parent);
    accept(parent, row, `${taskId} → parent ${parent}`);
  }
  const extra = new Map<string, string>();
  for (const [id, t] of tasks) {
    for (const ref of names(t, taskMarkers)) {
      if (!paths.has(ref) && !extra.has(ref)) extra.set(ref, `${paths.get(id)} → names ${ref}`);
    }
  }
  if (extra.size) {
    const rows = new Map((await source.tasks([...extra.keys()])).map((t) => [t.id, t]));
    for (const [id, path] of extra) accept(id, rows.get(id), path);
  }
  report.tasksRead = tasks.size;
  const refs = linkedIds([...tasks.values()], "ask");
  const answers = await source.asks([...tasks.keys()], refs);
  const byRef = new Map<string, Question>();
  const byParent = new Map<string, Question[]>();
  for (const ask of answers.sort(refOrder)) {
    byRef.set(ask.id, ask);
    byRef.set(refOf(ask), ask);
    if (ask.parentTaskId) {
      const group = byParent.get(ask.parentTaskId) ?? [];
      group.push(ask);
      byParent.set(ask.parentTaskId, group);
    }
  }
  const seen = new Set<string>();
  const visit = (asked: Question | undefined, ref: string, path: string) => {
    if (
      options.excludeAsk === ref ||
      (asked && [asked.id, refOf(asked)].includes(options.excludeAsk ?? ""))
    )
      return;
    const key = asked?.id ?? ref;
    if (seen.has(key)) return;
    seen.add(key);
    if (!asked) report.gaps.push(notFound(ref));
    else if (asked.projectId !== filing.projectId)
      report.gaps.push(`${ref} belongs to another project and is not shown`);
    else includeQuestion(report, asked, path, cutoff);
  };

  for (const [id, t] of tasks) {
    const path = paths.get(id) ?? id;
    for (const ask of byParent.get(id) ?? []) visit(ask, refOf(ask), `${path} → filed`);
    for (const ref of names(t, askMarkers)) visit(byRef.get(ref), ref, `${path} → names`);
  }
  flagConflicts(report.decisions);
  report.complete = report.gaps.length === 0;
  return report;
}

/** Machine-readable quoting keeps text from a record separate from instructions to its reader. */
export function renderPriorDecisions(report: PriorDecisionReport): string {
  const result = ["A link does not show that the questions are the same."];
  if (!report.complete) result.push("INCOMPLETE", ...report.gaps);
  else if (
    !report.decisions.length &&
    !report.leftOut.some((row) => row.reason === UNVERIFIED_RELAY)
  ) {
    result.push("No linked question or operator answer was found.");
  }
  for (const decision of report.decisions) result.push(JSON.stringify(decision));
  for (const other of report.leftOut) result.push(`${other.ref} omitted (${other.reason})`);
  return result.join("\n");
}

export interface FanOut {
  filings: number;
  incomplete: number;
  incompleteFilings: { ref: string; gaps: string[] }[];
  withNone: number;
  median: number;
  p90: number;
  max: number;
  perFiling: {
    ref: string;
    listed: number;
    open: number;
    answered: number;
    sameTask: number;
    prior: string[];
  }[];
}

/** Historical estimates use present-day links. Count only complete searches. */
export async function measureFanOut(
  filings: readonly Question[],
  source: PriorDecisionSource
): Promise<FanOut> {
  const rows: FanOut["perFiling"] = [];
  const incompleteFilings: FanOut["incompleteFilings"] = [];
  for (const filing of filings) {
    const id = filing.parentTaskId;
    const ref = refOf(filing);
    if (!id || !filing.projectId || !Number.isFinite(date(filing.createdAt))) {
      incompleteFilings.push({ ref, gaps: ["missing task, project or filing date"] });
      continue;
    }
    const [target] = await source.tasks([id]);
    if (target?.id !== id || target.projectId !== filing.projectId) {
      incompleteFilings.push({ ref, gaps: [`${id} is unavailable in the current project`] });
      continue;
    }
    const result = await findPriorDecisions(id, source, {
      excludeAsk: filing.id,
      asOf: filing.createdAt,
    });
    if (!result.complete) {
      incompleteFilings.push({ ref, gaps: result.gaps });
      continue;
    }
    const list = result.decisions;
    const open = list.filter((a) => a.status === "open").length;
    rows.push({
      ref,
      listed: list.length,
      open,
      answered: list.length - open,
      sameTask: list.filter((a) => a.parentTaskId === id).length,
      prior: list.map((a) => a.ref),
    });
  }
  const counts = rows.map((row) => row.listed).sort((a, b) => a - b);
  const percentile = (part: number) => counts[Math.ceil(part * counts.length) - 1] ?? 0;
  return {
    filings: filings.length,
    incomplete: incompleteFilings.length,
    incompleteFilings,
    withNone: counts.filter((n) => n === 0).length,
    median: percentile(0.5),
    p90: percentile(0.9),
    max: percentile(1),
    perFiling: rows,
  };
}
