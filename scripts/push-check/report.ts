/**
 * What the trial of the quick check found: how long a push waited for its verdict, and where the
 * quick check and `ci.yml` disagree about the same commit.
 */
import type { Edge } from "./selection";
import type { CheckRecord } from "./watch";

/** One run of `ci.yml`, as GitHub lists it. */
export interface CiRun {
  head_sha: string;
  head_branch?: string | null;
  /** Another repository for the pull request of a fork. */
  head_repository?: { full_name?: string } | null;
  /** `push`, `pull_request`, `merge_group` ... */
  event?: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  run_started_at?: string;
  updated_at: string;
  html_url: string;
}

const API = "https://api.github.com";
const PAGE = 100;
/** 20 requests at most: without a token GitHub allows 60 an hour, shared by this address. */
const MOST_PAGES = 20;

export type Fetch = (
  url: string
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The runs of `ci.yml` since `since`, newest first. One request for every hundred. */
export async function fetchCiRuns(
  fetch: Fetch,
  since: string,
  repository = "edobry/minsky"
): Promise<CiRun[]> {
  const runs: CiRun[] = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const query = `per_page=${PAGE}&page=${page}&created=${encodeURIComponent(`>=${since}`)}`;
    const url = `${API}/repos/${repository}/actions/workflows/ci.yml/runs?${query}`;
    // Nothing a setting says may send this anywhere else.
    if (new URL(url).origin !== API) throw new Error(`not GitHub: ${url}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${url}`);
    const { workflow_runs: found = [] } = (await response.json()) as { workflow_runs?: CiRun[] };
    runs.push(...found);
    if (found.length < PAGE) return runs;
  }
  throw new Error(`more than ${MOST_PAGES * PAGE} runs of ci.yml since ${since}: ask for less`);
}

const ms = (time: string): number => new Date(time).getTime();

export interface Compared {
  record: CheckRecord;
  /** The newest finished run of `ci.yml` for this commit. */
  ci?: CiRun;
  /** When the first run of `ci.yml` for it was made: GitHub does that as the push arrives. */
  pushedAt?: number;
  /** From the push to the verdict. From the first sight of it when no run says when it came. */
  toVerdictMs: number;
  ciMs?: number;
}

export function compare(records: readonly CheckRecord[], runs: readonly CiRun[]): Compared[] {
  const bySha = new Map<string, CiRun[]>();
  for (const run of runs) bySha.set(run.head_sha, [...(bySha.get(run.head_sha) ?? []), run]);
  return records.map((record) => {
    const own = (bySha.get(record.head) ?? []).toSorted(
      (a, b) => ms(a.created_at) - ms(b.created_at)
    );
    const ci = own.findLast(({ status }) => status === "completed");
    const pushedAt = own[0] === undefined ? undefined : ms(own[0].created_at);
    return {
      record,
      ci,
      pushedAt,
      toVerdictMs: ms(record.endedAt) - (pushedAt ?? ms(record.seenAt)),
      ciMs: ci && ms(ci.updated_at) - ms(ci.run_started_at ?? ci.created_at),
    };
  });
}

/**
 * Commits that `ci.yml` ran for on a branch during the trial and that have no record at all: they
 * were pushed and replaced while a check was running, so the watcher never saw them. Not those of
 * a fork.
 */
export function unseen(
  records: readonly CheckRecord[],
  runs: readonly CiRun[],
  baseBranch = "main",
  repository = "edobry/minsky"
): string[] {
  const [began] = records.map(({ seenAt }) => ms(seenAt)).toSorted((a, b) => a - b);
  const [ended] = records.map(({ endedAt }) => ms(endedAt)).toSorted((a, b) => b - a);
  if (began === undefined || ended === undefined) return [];
  const known = new Set(records.map(({ head }) => head));
  // The watcher never checks a fork, so a fork's push is not one that it missed.
  const ofFork = (run: CiRun): boolean =>
    run.head_repository?.full_name !== undefined && run.head_repository.full_name !== repository;
  const during = runs.filter(
    (run) =>
      ms(run.created_at) > began &&
      ms(run.created_at) < ended &&
      run.head_branch !== baseBranch &&
      run.event !== "merge_group" &&
      !ofFork(run)
  );
  return [...new Set(during.map((run) => run.head_sha))].filter((head) => !known.has(head));
}

export interface Beside {
  /** See {@link unseen}. */
  unseen?: number;
  /** Lines of the records that could not be read. */
  unreadable?: number;
}

/** The value below which `share` of the numbers lie. 0.5 is the middle case. */
export function quantile(numbers: readonly number[], share: number): number | undefined {
  const sorted = numbers.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
}

const TARGET_MS = 16_000;
const seconds = (value: number | undefined): string =>
  value === undefined ? "none" : `${(value / 1000).toFixed(1)} s`;
const percent = (part: number, whole: number): string =>
  whole === 0 ? "none" : `${Math.round((part / whole) * 100)} %`;

function timesLine(name: string, times: readonly number[]): string {
  const under = times.filter((time) => time < TARGET_MS).length;
  return (
    `| ${name} | ${times.length} | ${seconds(quantile(times, 0.5))} | ` +
    `${seconds(quantile(times, 0.9))} | ${percent(under, times.length)} |`
  );
}

/** "0: 3, 1: 12, 2: 40": how many at each number of steps. */
function stepsLine(lists: readonly number[][]): string {
  const sums: number[] = [];
  for (const list of lists)
    list.forEach((count, steps) => (sums[steps] = (sums[steps] ?? 0) + count));
  const named = sums.flatMap((count, steps) => (count > 0 ? [`${steps}: ${count}`] : []));
  return named.length > 0 ? named.join(", ") : "none";
}

function failingBySteps({ failures }: CheckRecord): number[] {
  const counts: number[] = [];
  for (const { steps } of failures) {
    if (steps !== undefined) counts[steps] = (counts[steps] ?? 0) + 1;
  }
  return Array.from(counts, (count) => count ?? 0);
}

function disagreement({ record, ci }: Compared): string {
  const found = record.failures.map(({ check, file }) => `${check} ${file}`).join(", ");
  const reason =
    record.verdict === "fail"
      ? `the quick check found: ${found}`
      : record.selection?.everything.length
        ? "every test ran here, so the selection is not the cause"
        : `${record.testFiles} test files were selected`;
  return `- ${record.head.slice(0, 9)} (${record.branch}): ${reason}. CI: ${ci?.html_url}`;
}

/** Why a failing test was not part of the first verdict, by its edge to the change. */
export const WHY_LATE: Record<Edge, string> = {
  load: "it loads a changed file, and failed in a zone that step 1 does not run it in",
  lazy: "an `import()` or a `require()` on its way to the change",
  name: "a file name in quotes on its way to the change",
  computed: "a known computed import on its way to the change",
  none: "it does not reach the change: it runs always, or every test ran",
};

type Failure = CheckRecord["failures"][number];

const lateOnes = ({ failures }: CheckRecord): Failure[] =>
  failures.filter(({ step }) => step === 2);

function lateLine({ check, file, edge, steps }: Failure): string {
  const distance = steps === undefined ? "" : `, ${steps} imports from the change`;
  return `${check} ${file} (${edge === undefined ? "unknown" : WHY_LATE[edge]}${distance})`;
}

/**
 * How often the first verdict was the final one, how long each took, and what the first one did
 * not have. Records from before the check had two steps have no first verdict and are counted.
 */
export function firstVerdictSection(ran: readonly Compared[]): string[] {
  const withFirst = ran.flatMap(({ record }) =>
    record.first === undefined ? [] : [{ record, first: record.first }]
  );
  const same = withFirst.filter(({ record, first }) => first.verdict === record.verdict);
  const missed = withFirst.filter(
    ({ record, first }) => first.verdict === "pass" && record.verdict === "fail"
  );
  const early = withFirst.filter(
    ({ record, first }) => first.verdict === "fail" && record.verdict === "pass"
  );
  const whole = withFirst.flatMap(({ record }) =>
    record.startedAt === undefined ? [] : [ms(record.endedAt) - ms(record.startedAt)]
  );
  const firsts = withFirst.map(({ first }) => first.ms);
  const late = withFirst.flatMap(({ record }) => lateOnes(record));
  const byEdge = Object.keys(WHY_LATE).flatMap((edge) => {
    const count = late.filter((failure) => failure.edge === edge).length;
    return count > 0 ? [`${edge}: ${count}`] : [];
  });
  const name = ({ head, branch }: CheckRecord): string => `${head.slice(0, 9)} (${branch})`;
  return [
    "## The first verdict",
    "",
    `Of the ${ran.length} commits with a verdict, ${withFirst.length} have a first verdict: from ` +
      "the tests that load a changed file, the type checks, lint and format alone. The others " +
      "are from before the check had two steps.",
    "",
    `The first verdict was the final one for ${same.length} of ${withFirst.length} ` +
      `(${percent(same.length, withFirst.length)}).`,
    "",
    "| Verdict | Number | Middle case | Slowest tenth from |",
    "| --- | --- | --- | --- |",
    `| first | ${firsts.length} | ${seconds(quantile(firsts, 0.5))} | ${seconds(quantile(firsts, 0.9))} |`,
    `| final | ${whole.length} | ${seconds(quantile(whole, 0.5))} | ${seconds(quantile(whole, 0.9))} |`,
    "",
    "Both count from the start of the check, for the same commits.",
    "",
    `Failing tests that the first verdict did not have, by their edge to the change: ` +
      `${byEdge.length > 0 ? byEdge.join(", ") : "none"}.`,
    "",
    `### The first verdict passed and the final one failed: ${missed.length}`,
    "",
    ...(missed.length > 0
      ? missed.map(
          ({ record }) => `- ${name(record)}: ${lateOnes(record).map(lateLine).join("; ")}`
        )
      : ["None."]),
    "",
    `### The first verdict failed and the final one passed: ${early.length}`,
    "",
    "A first verdict has not run a failing test again alone and has not looked at the base.",
    "",
    ...(early.length > 0
      ? early.map(({ record, first }) => {
          const had = first.failed.map(({ check, file }) => `${check} ${file}`).join(", ");
          return `- ${name(record)}: ${had}`;
        })
      : ["None."]),
    "",
  ];
}

/** The report as Markdown. `cores` splits the commits by how busy the machine was. */
export function render(
  compared: readonly Compared[],
  cores: number,
  { unseen: neverSeen = 0, unreadable = 0 }: Beside = {}
): string {
  const ran = compared.filter(
    ({ record }) => record.verdict === "pass" || record.verdict === "fail"
  );
  const loadOf = ({ record }: Compared): number => record.loadAtStart ?? record.loadAtSeen;
  const groups: [string, (load: number) => boolean][] = [
    ["all", () => true],
    [`load up to ${cores}`, (load) => load <= cores],
    [`load ${cores} to ${cores * 2.5}`, (load) => load > cores && load <= cores * 2.5],
    [`load above ${cores * 2.5}`, (load) => load > cores * 2.5],
  ];
  const known = ran.filter(({ pushedAt }) => pushedAt !== undefined);
  const count = (verdict: string): number =>
    compared.filter(({ record }) => record.verdict === verdict).length;
  const everything = ran.filter(({ record }) => (record.selection?.everything.length ?? 0) > 0);
  const held = compared.filter(
    ({ record }) => record.heldForLoadMs > 0 && record.verdict !== "replaced"
  );
  const judged = ran.filter(
    ({ ci }) => ci?.conclusion === "success" || ci?.conclusion === "failure"
  );
  const missed = judged.filter(
    ({ record, ci }) => record.verdict === "pass" && ci?.conclusion === "failure"
  );
  const alone = judged.filter(
    ({ record, ci }) => record.verdict === "fail" && ci?.conclusion === "success"
  );
  const selected = ran.flatMap(({ record }) =>
    record.selection === undefined || everything.some((one) => one.record === record)
      ? []
      : [record.selection]
  );
  const atLoadCounts = selected.map(({ atLoad }) => atLoad ?? 0);
  const reachedCounts = selected.map(({ reached }) => reached);
  const failing = ran.flatMap(({ record }) => record.failures);
  const partNames = [...new Set(ran.flatMap(({ record }) => record.parts.map(({ part }) => part)))];
  const partTimes = (name: string): number[] =>
    ran.flatMap(({ record }) => record.parts.filter(({ part }) => part === name).map((p) => p.ms));

  return [
    "# The quick check beside CI",
    "",
    `${compared.length - count("replaced")} pushed commits had their turn: ${count("pass")} passed, ${count("fail")} failed, ` +
      `${count("no-result")} without a result, ${count("not-run")} not run because the machine ` +
      `stayed busy. ${held.length} were held back for the load, ` +
      `${seconds(
        quantile(
          held.map(({ record }) => record.heldForLoadMs),
          0.5
        )
      )} in the middle case.`,
    "",
    `Pushes without an answer because a newer one came first: ${count("replaced")} that waited, ` +
      `and ${neverSeen} that came and went while a check was running, known from \`ci.yml\` alone. ` +
      "The times below are of the commits that got a verdict.",
    ...(unreadable > 0 ? ["", `${unreadable} lines of the records could not be read.`] : []),
    "",
    "## From the push to the verdict",
    "",
    `Of the ${ran.length} commits with a verdict, ${known.length} have a run of \`ci.yml\` that ` +
      "says when the push arrived. For the others the time counts from the first sight of the commit.",
    "",
    "| Commits | Number | Middle case | Slowest tenth from | Under 16 s |",
    "| --- | --- | --- | --- | --- |",
    ...groups.map(([name, has]) =>
      timesLine(
        name,
        ran.filter((one) => has(loadOf(one))).map(({ toVerdictMs }) => toVerdictMs)
      )
    ),
    timesLine(
      "`ci.yml` for the same commits",
      judged.flatMap(({ ciMs }) => ciMs ?? [])
    ),
    "",
    `Until the watcher saw a push: ` +
      `${seconds(
        quantile(
          known.map(({ record, pushedAt = 0 }) => ms(record.seenAt) - pushedAt),
          0.5
        )
      )} ` +
      "in the middle case.",
    "",
    "## By part",
    "",
    "| Part | Middle case | Slowest tenth from |",
    "| --- | --- | --- |",
    ...partNames.map((name) => {
      const times = partTimes(name);
      return `| ${name} | ${seconds(quantile(times, 0.5))} | ${seconds(quantile(times, 0.9))} |`;
    }),
    "",
    "## Selection",
    "",
    `Every test ran for ${everything.length} of ${ran.length} commits ` +
      `(${percent(everything.length, ran.length)}). Test files in the middle case otherwise: ` +
      `${
        quantile(
          ran.filter((one) => !everything.includes(one)).map(({ record }) => record.testFiles),
          0.5
        ) ?? "none"
      }.`,
    "",
    `Test files by the number of imports between them and the change, added up over all ` +
      `commits: ${stepsLine(ran.map(({ record }) => record.selection?.bySteps ?? []))}. ` +
      `Failing tests: ${stepsLine(ran.map(({ record }) => failingBySteps(record)))}.`,
    "",
    `Of the test files that reach a change, ${quantile(atLoadCounts, 0.5) ?? "none"} of ` +
      `${quantile(reachedCounts, 0.5) ?? "none"} in the middle case load a changed file ` +
      "whenever they run: over `import ... from` alone. The others reach it through an " +
      "`import()` or a `require()`, or by a file name in quotes. Of the failing tests, " +
      `${failing.filter(({ atLoad }) => atLoad === true).length} were of that kind and ` +
      `${failing.filter(({ atLoad }) => atLoad === false).length} were not.`,
    "",
    ...firstVerdictSection(ran),
    `## The quick check passed and \`ci.yml\` failed: ${missed.length} of ${judged.length}`,
    "",
    ...(missed.length > 0 ? missed.map(disagreement) : ["None."]),
    "",
    `## The quick check failed and \`ci.yml\` passed: ${alone.length} of ${judged.length}`,
    "",
    ...(alone.length > 0 ? alone.map(disagreement) : ["None."]),
    "",
  ].join("\n");
}
