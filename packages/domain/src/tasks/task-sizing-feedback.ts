import { z } from "zod";
import { sizingReference } from "./task-sizing";
import { SIZING_VERSION, sizingFits, sizingMedians } from "./task-sizing-calibration";
import { demandBand, quantile } from "./task-sizing-model";

/** Internal joins only. Never expose workspace, conversation, SHA or message identifiers. */
export interface WorkspaceLink {
  id: string;
  owner: string | null;
  started: number;
}

export interface Launch {
  parent: string | null;
  agent: string | null;
  started: number;
  ended: number | null;
  workspace: string | null;
  /** Only for a child found via a workspace spawn, verified against its own metadata. */
  spawnTool?: string | null;
}

export interface Opening {
  number: number;
  at: number;
  head: string;
  files: number | null;
  merged: boolean;
  closed: boolean;
  revisions: string[];
  blockers?: (string | null)[];
  reviews: { head: string; at: number; iteration: number; verdict: string; blockers: number }[];
}

export interface FeedbackTask {
  taskId: string;
  status: string;
  ready: number;
  created?: number;
  forecast: unknown;
  pulls: Opening[];
  workspaces: WorkspaceLink[];
  /** The opening PR can identify an archive to search, never an implementation assignment. */
  directAuthors?: { id: string; owner: string }[];
  launches: Launch[];
  priorWork?: boolean;
  /** Historical stop when deciding whether a whole worker can count. */
  through?: number;
  incomplete?: boolean;
}

export interface WorkerReading {
  attribution?: "spawn" | "dispatch-workspace" | "execution";
  taskId: string;
  source: "codex" | "claude";
  started: number;
  ended?: number | null;
  model: string | null;
  state: "complete" | "incomplete" | "ambiguous" | "resumed" | "missing";
  tokens: number | null;
  cached: number | null;
  weighted: number | null;
}

export interface FeedbackEvidence {
  tasks: FeedbackTask[];
  workers: WorkerReading[];
  issues: string[];
  truncated: boolean;
}

const changes = "request_changes";
const projection = z
  .object({
    low: z.number().nonnegative(),
    estimate: z.number().positive(),
    high: z.number().positive(),
  })
  .refine((p) => p.high >= p.low);
const snapshot = z.object({
  state: z.literal("estimated"),
  version: z.literal(SIZING_VERSION),
  breadth: projection.and(z.object({ unit: z.literal("opening-pr-files") })),
  workload: projection.and(z.object({ unit: z.literal(sizingReference.unit) })),
});

function observedPr(pr: Opening | undefined) {
  if (!pr) return null;
  const reviews = pr.reviews.filter((r) => r.at >= pr.at);
  const first = reviews.find((r) => r.head === pr.head && r.iteration === 1);
  const decision =
    first?.verdict === changes || first?.verdict === "approve" ? first.verdict : null;
  const earliestChange = reviews
    .filter((r) => r.verdict === changes)
    .reduce<
      (typeof reviews)[number] | undefined
    >((first, row) => (!first || first.at > row.at ? row : first), undefined);
  const reviewed = new Set(reviews.map((r) => r.head));
  const revisions = new Set([...pr.revisions, ...reviewed]);
  revisions.delete(pr.head);
  const blockers = pr.blockers ?? [];
  const fileChanged = blockers.filter((d) => d === "fixed-by-code-change").length;
  const fileUnchanged = blockers.filter((d) => d === "resolved-without-code-change").length;
  return {
    number: pr.number,
    files: pr.files,
    merged: pr.merged,
    closed: pr.closed || pr.merged,
    firstReview: decision,
    firstBlockers: decision ? first?.blockers : null,
    blockingFindings: {
      total: blockers.length,
      fileChanged,
      fileUnchanged,
      otherOrUnknown: blockers.length - fileChanged - fileUnchanged,
    },
    reviewedHeads: reviewed.size,
    revisions: revisions.size,
    reviewedAfterChanges:
      !!earliestChange &&
      reviews.some((r) => r.head !== earliestChange.head && r.at > earliestChange.at),
  };
}

export function workerAttribution(worker: WorkerReading) {
  return worker.attribution ?? (worker.source === "codex" ? "workspace-inference" : "invocation");
}

/** Unknown attempts block substitution, including a later worker that only did review fixes. */
export function observedUsage(
  readings: WorkerReading[],
  pr: Pick<Opening, "at"> | undefined,
  task: FeedbackTask
) {
  const ordered = readings.toSorted((a, b) => a.started - b.started);
  const first = ordered[0];
  const tied = first && ordered[1]?.started === first.started;
  const late = first && pr && first.started > pr.at;
  // Codex dispatch can leave one anonymous pending launch for the matched workspace.
  // A separate earlier attempt cannot be replaced by the first readable transcript.
  const earlier = task.launches.filter((l) => first && l.started < first.started);
  const dispatch = earlier[0];
  const unmatched =
    earlier.length > 1 ||
    (dispatch &&
      !(
        first?.source === "codex" &&
        !dispatch.agent &&
        !dispatch.parent &&
        !dispatch.ended &&
        task.workspaces.length === 1 &&
        dispatch.workspace === task.workspaces[0]?.id
      ));
  const usable =
    first &&
    !unmatched &&
    !late &&
    !tied &&
    first.state === "complete" &&
    first.model &&
    first.tokens !== null;
  const measured = ordered.filter((w) => w.state === "complete" && w.tokens !== null);
  return {
    first: usable ? first : null,
    dispatches: task.launches.length,
    attribution: usable ? workerAttribution(first) : null,
    observedWeighted:
      measured.length && measured.every((w) => w.weighted !== null)
        ? measured.reduce((sum, w) => sum + (w.weighted ?? 0), 0)
        : null,
    mixed: new Set(ordered.map((w) => [w.source, w.model].join("/"))).size > 1,
    reason: usable
      ? null
      : unmatched
        ? "earlier-unlinked-dispatch"
        : tied
          ? "ambiguous"
          : late
            ? "after-opening"
            : (first?.state ?? "unlinked"),
    observedWorkers: ordered.length,
    measuredWorkers: measured.length,
    observedTokens:
      measured.length && new Set(measured.map((w) => w.source)).size === 1
        ? measured.reduce((sum, w) => sum + (w.tokens ?? 0), 0)
        : null,
    workers: ordered,
  };
}

function score(prediction: z.output<typeof projection>, target: keyof typeof sizingFits) {
  return { ...prediction, size: demandBand(prediction.estimate, sizingFits[target].boundaries) };
}

function evaluate(task: FeedbackTask, workers: WorkerReading[]) {
  const { taskId, status, ready } = task;
  const pr = task.pulls.toSorted((a, b) => a.at - b.at || a.number - b.number)[0];
  const parsed = snapshot.safeParse(task.forecast);
  const started =
    task.priorWork ||
    (pr && pr.at < ready) ||
    task.launches.some((l) => l.started < ready) ||
    workers.some((w) => w.started < ready);
  if (!parsed.success || started || task.incomplete) {
    const abstained = z.object({ state: z.literal("abstained") }).safeParse(task.forecast).success;
    return {
      taskId,
      status,
      ready,
      excluded: task.incomplete
        ? "incomplete"
        : abstained
          ? "abstained"
          : started
            ? "afterStart"
            : "incompatible",
      forecast: null,
      outcome: null,
      usage: observedUsage([], undefined, task),
    } as const;
  }
  return {
    taskId,
    status,
    ready,
    excluded: null,
    forecast: {
      breadth: score(parsed.data.breadth, "breadth"),
      workload: score(parsed.data.workload, "workload"),
    },
    outcome: observedPr(pr),
    usage: observedUsage(workers, pr, task),
  } as const;
}

type Case = Extract<ReturnType<typeof evaluate>, { excluded: null }>;

function comparison(cases: Case[], target: keyof typeof sizingFits) {
  const baseline = sizingMedians[target];
  const limits = sizingFits[target].boundaries;
  let n = 0,
    exact = 0,
    baselineExact = 0,
    inRange = 0,
    large = 0,
    missedLarge = 0,
    small = 0;
  let absolute = 0,
    baselineAbsolute = 0;
  for (const row of cases) {
    const first = row.usage.first;
    const actual =
      target === "breadth"
        ? row.outcome?.files
        : first?.source === "claude"
          ? first.weighted
          : null;
    if (actual == null || !Number.isFinite(actual) || actual < 0) continue;
    const guess = row.forecast[target];
    const band = demandBand(actual, limits);
    n++;
    absolute += Math.abs(guess.estimate - actual);
    baselineAbsolute += Math.abs(baseline - actual);
    if (guess.size === band) exact++;
    if (demandBand(baseline, limits) === band) baselineExact++;
    if (band === "s") small++;
    if (actual >= guess.low && actual <= guess.high) inRange++;
    if (band === "l") {
      large++;
      if (guess.size !== "l") missedLarge++;
    }
  }
  return {
    n,
    baseline,
    mae: n ? absolute / n : null,
    baselineMae: n ? baselineAbsolute / n : null,
    exact,
    baselineExact,
    alwaysSmallExact: small,
    large,
    missedLarge,
    inRange,
  };
}

function outcomes(cases: Case[]) {
  const prs = cases.flatMap((row) => (row.outcome ? [row.outcome] : []));
  return {
    blockingFindings: prs.reduce((n, p) => n + p.blockingFindings.total, 0),
    fileChanged: prs.reduce((n, p) => n + p.blockingFindings.fileChanged, 0),
    fileUnchanged: prs.reduce((n, p) => n + p.blockingFindings.fileUnchanged, 0),
    otherOrUnknown: prs.reduce((n, p) => n + p.blockingFindings.otherOrUnknown, 0),
    withFileChanges: prs.filter((p) => p.blockingFindings.fileChanged > 0).length,
    mixedWorkers: cases.filter((r) => r.usage.mixed).length,
    soloOpeningApprovals: cases.filter(
      (r) => r.usage.first && r.usage.observedWorkers === 1 && r.outcome?.firstReview === "approve"
    ).length,
    tasks: cases.length,
    opened: prs.length,
    open: prs.filter((p) => !p.closed).length,
    merged: prs.filter((p) => p.merged).length,
    closedUnmerged: prs.filter((p) => p.closed && !p.merged).length,
    reviewedAtOpen: prs.filter((p) => p.firstReview !== null).length,
    approvedAtOpen: prs.filter((p) => p.firstReview === "approve").length,
    changesRequested: prs.filter((p) => p.firstReview === changes).length,
    revised: prs.filter((p) => p.revisions > 0).length,
    reviewedAfterChanges: prs.filter((p) => p.reviewedAfterChanges).length,
    multipleWorkers: cases.filter((row) => row.usage.observedWorkers > 1).length,
  };
}

function median(values: (number | null | undefined)[]) {
  const valid = values.filter((n): n is number => n != null);
  return valid.length ? Math.round(quantile(valid, 0.5)) : null;
}

/** Compare the order of actual worker tokens with the order predicted by
 * the workload score. Pairs share tasks. They are not independent samples. */
function modelRanking(cases: Case[]) {
  const groups = Map.groupBy(cases, (row) =>
    [row.usage.first?.source, row.usage.first?.model].join("/")
  );
  return Array.from(groups.values()).map((group) => {
    const worker = group[0]?.usage.first;
    let pairs = 0;
    let ranked = 0;
    for (const [i, left] of group.entries()) {
      for (const right of group.slice(i + 1)) {
        const a = left.usage.first?.tokens;
        const b = right.usage.first?.tokens;
        if (a == null || b == null || a === b) continue;
        const sign = Math.sign(
          (a - b) * (left.forecast.workload.estimate - right.forecast.workload.estimate)
        );
        pairs++;
        if (sign === 0) ranked += 0.5;
        if (sign > 0) ranked++;
      }
    }
    return {
      source: worker?.source,
      model: worker?.model,
      measured: group.length,
      pairs,
      ranked,
      concordance: pairs ? ranked / pairs : null,
    };
  });
}

function workerBands(cases: Case[]) {
  const groups = new Map<string, Case[]>();
  for (const row of cases) {
    const worker = row.usage.first;
    if (!worker) continue;
    const key = [worker.source, worker.model, row.forecast.workload.size].join("/");
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return Array.from(groups.values()).flatMap((group) => {
    const row = group[0];
    const worker = row?.usage.first;
    if (!row || !worker) return [];
    return [
      {
        source: worker.source,
        model: worker.model,
        band: row.forecast.workload.size,
        firstTokensMedian: median(group.map((r) => r.usage.first?.tokens)),
        firstWeightedMedian: median(group.map((r) => r.usage.first?.weighted)),
        outcomes: outcomes(group),
      },
    ];
  });
}

export function buildSizingFeedback({ tasks, workers, issues, truncated }: FeedbackEvidence) {
  const earliest = new Map<string, FeedbackTask>();
  for (const task of tasks) {
    const previous = earliest.get(task.taskId);
    if (!previous || task.ready < previous.ready) earliest.set(task.taskId, task);
  }
  const grouped = Map.groupBy(workers, (worker) => worker.taskId);
  const cases = Array.from(earliest.values(), (task) =>
    evaluate(task, grouped.get(task.taskId) ?? [])
  );
  const eligible = cases.filter((r): r is Case => !r.excluded);
  const metered = eligible.filter((r) => r.usage.first);
  const coverage = {
    tasks: cases.length,
    eligible: eligible.length,
    metered: metered.length,
    unmetered: eligible.length - metered.length,
    codex: metered.filter((r) => r.usage.first?.source === "codex").length,
    claude: metered.filter((r) => r.usage.first?.source === "claude").length,
    noPr: eligible.filter((r) => !r.outcome).length,
    multipleWorkers: eligible.filter((r) => r.usage.observedWorkers > 1).length,
    incomplete: cases.filter((r) => r.excluded === "incomplete").length,
    abstained: cases.filter((r) => r.excluded === "abstained").length,
    incompatible: cases.filter((r) => r.excluded === "incompatible").length,
    afterStart: cases.filter((r) => r.excluded === "afterStart").length,
  };
  const breadth = comparison(eligible, "breadth");
  const workload = comparison(eligible, "workload");
  const routing = {
    ready: false,
    reasons: [
      ...(coverage.unmetered ? ["missing-first-worker-usage"] : []),
      ...(!coverage.claude || !coverage.codex ? ["missing-provider-evidence"] : []),
      ...(!workload.n ? ["no-comparable-workload"] : []),
      ...(breadth.n && breadth.exact <= breadth.alwaysSmallExact
        ? ["scope-does-not-beat-always-small"]
        : []),
      ...(workload.n && (workload.mae ?? 0) >= (workload.baselineMae ?? 0)
        ? ["workload-does-not-beat-median"]
        : []),
      ...(breadth.missedLarge ? ["missed-large-changes"] : []),
      "observational-assignments",
      "no-controlled-quality-or-cost-comparison",
    ],
  };
  const summary = {
    state: "available",
    version: SIZING_VERSION,
    truncated: truncated || coverage.incomplete > 0,
    issues: coverage.incomplete ? [...issues, "evidence-truncated"] : issues,
    coverage,
    breadth,
    workload,
    outcomes: outcomes(eligible),
    routing,
  } as const;
  return {
    summary,
    byBand: (["s", "m", "l"] as const).map((band) => ({
      band,
      outcomes: outcomes(eligible.filter((r) => r.forecast.workload.size === band)),
    })),
    byWorker: workerBands(metered),
    byModel: modelRanking(metered),
    cases,
  };
}

export type FeedbackReport = ReturnType<typeof buildSizingFeedback>;
