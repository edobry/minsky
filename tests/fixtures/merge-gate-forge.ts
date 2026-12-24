// Loaded only in the isolated merge guard processes. A PATH shim would lose to
// execWithPath's Homebrew prefix. Keep real git and intercept all forge/CLI calls.
import * as hooks from "../../.minsky/hooks/types";

const REPO = "example/fixture";

interface FixturePullRequest {
  number: number;
  title: string;
  body: string;
  headSha: string;
  baseBranch: string;
  /** As gh prints it. An unmarked review counts only when this differs from its account. */
  author?: string;
  files: Array<{ filename: string; status: string }>;
  reviews: Array<{ body: string; commit_id: string; submitted_at: string; user: object }>;
  /** Size of CLAUDE.md on the head; it has 1000 bytes on the base. */
  claudeMdBytes: number;
  /** How many asks for the file list GitHub leaves unanswered before it gives the list. */
  filesFailures?: number;
  /** How many lookups by head branch GitHub leaves unanswered before it answers. */
  lookupFailures?: number;
  /** How long the gate's clock says each lookup by head branch took. No real time passes. */
  lookupTakesMs?: number;
}

/** How far the gate's clock is ahead of the real one. */
let clockAheadMs = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockAheadMs;

/** Longer than the evidence gate allows before it starts its warn-only checks. */
const SLOW_LOOKUP_MS = 25_000;

const NEW_TEST_FILE = "src/fixture.test.ts";
const UNAVAILABLE = "gh: Service Unavailable (HTTP 503)";

/** A pull request that the evidence and deploy gates refuse once they have read its files. */
function unreadListPullRequest(
  number: number,
  headSha: string,
  filesFailures: number,
  body = "## Summary\n\nWording only."
): FixturePullRequest {
  return {
    ...cleanPullRequest(number, headSha),
    body,
    files: [
      { filename: NEW_TEST_FILE, status: "added" },
      { filename: "src/fixture.ts", status: "modified" },
    ],
    filesFailures,
  };
}

/** A pull request that passes every check. */
function cleanPullRequest(number: number, headSha: string): FixturePullRequest {
  return {
    number,
    title: "Clean fixture",
    author: "app/minsky-ai",
    body: "## Summary\n\nWording only.",
    headSha,
    baseBranch: "main",
    files: [{ filename: "notes/fixture.md", status: "modified" }],
    reviews: [
      {
        body: "## Spec verification\n\nMet.\n\n## Documentation impact\n\nNone.",
        commit_id: headSha,
        submitted_at: "2026-01-01T00:00:00Z",
        user: { login: "minsky-reviewer[bot]" },
      },
    ],
    claudeMdBytes: 1000,
  };
}

/** A base branch that requires FAILING_CHECK, which did not pass on the heads below. */
const GUARDED_BRANCH = "guarded";
const FAILING_CHECK = "fixture-required";
/** `gh` cannot read the CI results of this head, so only the minsky CLI can. */
const GH_OUTAGE_SHA = "ffff5555";

function redPullRequest(number: number, headSha: string): FixturePullRequest {
  return { ...cleanPullRequest(number, headSha), baseBranch: GUARDED_BRANCH };
}

/** GitHub does not answer for this branch. */
const UNREACHABLE_BRANCH = "task/mt-503";

/** Open pull requests by head branch. The two clean ones pass every check, the others do not. */
const OPEN_PULL_REQUESTS: Record<string, FixturePullRequest> = {
  "task/mt-1": cleanPullRequest(1, "aaaa1111"),
  "codex/mt-8-clean": cleanPullRequest(8, "dddd8888"),
  "task/mt-4": redPullRequest(4, "eeee4444"),
  "task/mt-10": unreadListPullRequest(10, "aaaa0010", Infinity),
  "task/mt-11": unreadListPullRequest(11, "aaaa0011", 1),
  // Its body satisfies both gates, so no file list could make either refuse it.
  "task/mt-12": unreadListPullRequest(
    12,
    "aaaa0012",
    Infinity,
    "Execution evidence: 1 pass, 0 fail\n\n" +
      "Deploy verification: run deployment_wait-for-latest after merge."
  ),
  "task/mt-13": { ...unreadListPullRequest(13, "aaaa0013", 0), lookupFailures: 1 },
  "task/mt-14": {
    ...unreadListPullRequest(14, "aaaa0014", 0),
    lookupFailures: 1,
    lookupTakesMs: SLOW_LOOKUP_MS,
  },
  "task/mt-15": { ...unreadListPullRequest(15, "aaaa0015", 0), lookupTakesMs: SLOW_LOOKUP_MS },
  "task/mt-16": { ...unreadListPullRequest(16, "aaaa0016", 1), lookupTakesMs: SLOW_LOOKUP_MS },
  "task/mt-5": redPullRequest(5, GH_OUTAGE_SHA),
  "task/mt-2": {
    number: 2,
    title: "Blocking fixture",
    body: "post-merge config",
    headSha: "bbbb2222",
    baseBranch: "main",
    files: [
      { filename: NEW_TEST_FILE, status: "added" },
      { filename: "src/fixture.ts", status: "modified" },
      { filename: ".minsky/rules/fixture.mdc", status: "modified" },
    ],
    reviews: [],
    claudeMdBytes: 9000,
  },
  // Touches a rule and stays under the aggregate limit, so only the per-rule ceiling can refuse it.
  "task/mt-3": {
    number: 3,
    title: "Rule fixture",
    body: "## Summary\n\nOne rule.",
    headSha: "cccc3333",
    baseBranch: "main",
    files: [{ filename: ".minsky/rules/fixture.mdc", status: "modified" }],
    reviews: [],
    claudeMdBytes: 1000,
  },
  "codex/mt-5717-reviewer-polling": {
    number: 1234,
    title: "Fixture",
    body: "post-merge config",
    headSha: "abc1234",
    baseBranch: "main",
    files: [
      { filename: NEW_TEST_FILE, status: "added" },
      { filename: "src/fixture.ts", status: "modified" },
    ],
    reviews: [],
    claudeMdBytes: 1000,
  },
};

const CHECK_RUNS = {
  total_count: 1,
  check_runs: [{ name: "bundle-boot-smoke", status: "completed", conclusion: "success" }],
};

const CHECKS_WITH_A_FAILURE = [
  ...CHECK_RUNS.check_runs,
  { name: FAILING_CHECK, status: "completed", conclusion: "failure" },
];

/** Numbers that only `gh pr view <n> --json state,title` knows: one merged PR. */
const MERGED_PR_NUMBER = "7";

const success = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
const failure = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
const UNEXPECTED_REQUEST = failure("Unexpected fixture request");
const text = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const jsonFields = (cmd: string[]) => cmd[cmd.indexOf("--json") + 1];

function answerPrView(cmd: string[]) {
  const fields = jsonFields(cmd);
  if (fields === "state,title") {
    return cmd[3] === MERGED_PR_NUMBER ? text("MERGED\tMerged fixture") : UNEXPECTED_REQUEST;
  }
  const pr = Object.values(OPEN_PULL_REQUESTS).find((p) => String(p.number) === cmd[3]);
  if (!pr || !cmd.includes(REPO)) return UNEXPECTED_REQUEST;
  if (fields === "body") return text(pr.body);
  if (fields === "files") return text(pr.files.map((f) => f.filename).join("\n"));
  if (fields === "headRefOid,baseRefName") {
    return success({ headRefOid: pr.headSha, baseRefName: pr.baseBranch });
  }
  return UNEXPECTED_REQUEST;
}

function answerPrCommand(cmd: string[]) {
  if (cmd[2] === "view" && !/^\d+$/.test(cmd[3] ?? "")) {
    // What gh 2.108.0 answers, whatever branch the folder is on: `--repo` needs a number.
    return failure("argument required when using the --repo flag");
  }
  if (cmd[2] === "view") return answerPrView(cmd);
  const head = cmd.indexOf("--head");
  if (cmd[2] === "list" && head < 0 && cmd.includes(REPO)) {
    return success(
      Object.entries(OPEN_PULL_REQUESTS).map(([headRefName, pr]) => ({
        number: pr.number,
        title: pr.title,
        headRefName,
        baseRefName: pr.baseBranch,
      }))
    );
  }
  if (cmd[2] === "list" && head >= 0) {
    const branch = cmd[head + 1] ?? "";
    process.stderr.write(`[fixture-forge] head=${branch}\n`);
    if (branch === UNREACHABLE_BRANCH) return failure(UNAVAILABLE);
    const known = cmd.includes(REPO) ? OPEN_PULL_REQUESTS[branch] : undefined;
    const asked = (branchAsked.get(branch) ?? 0) + 1;
    branchAsked.set(branch, asked);
    clockAheadMs += known?.lookupTakesMs ?? 0;
    if (asked <= (known?.lookupFailures ?? 0)) return failure(UNAVAILABLE);
    if (!known) {
      // As gh answers: jq builds its object from a list without a first entry.
      const plain = cmd[cmd.indexOf("--jq") + 1] === ".[0]";
      return success(
        plain ? null : { baseBranch: null, body: "", headSha: null, number: null, title: null }
      );
    }
    const {
      files: _files,
      reviews: _reviews,
      claudeMdBytes: _bytes,
      filesFailures: _filesFailures,
      lookupFailures: _lookupFailures,
      lookupTakesMs: _lookupTakesMs,
      ...meta
    } = known;
    return success(meta);
  }
  return UNEXPECTED_REQUEST;
}

/** Lookups of each head branch in this process. */
const branchAsked = new Map<string, number>();

/** The time limit of the call being answered. */
let limitMs: number | undefined;

/** Asks for each file list in this process, which runs one gate once. */
const filesAsked = new Map<number, number>();

function answerApiCall(cmd: string[]) {
  const path = cmd[2] ?? "";
  for (const pr of Object.values(OPEN_PULL_REQUESTS)) {
    if (path === `repos/${REPO}/pulls/${pr.number}/reviews`) return success(pr.reviews);
    if (path === `repos/${REPO}/pulls/${pr.number}/files`) {
      // The same path also gives the diffs; only asks for the list are counted and left out.
      if (cmd.some((part) => part.includes("patch"))) return success(pr.files);
      const asked = (filesAsked.get(pr.number) ?? 0) + 1;
      filesAsked.set(pr.number, asked);
      process.stderr.write(`[fixture-forge] files=${pr.number} limit=${limitMs}\n`);
      if (asked <= (pr.filesFailures ?? 0)) return failure(UNAVAILABLE);
      return success(pr.files);
    }
    if (path.startsWith(`repos/${REPO}/commits/${pr.headSha}/check-runs`)) {
      if (pr.headSha === GH_OUTAGE_SHA) return failure(UNAVAILABLE);
      if (pr.baseBranch !== GUARDED_BRANCH) return success(CHECK_RUNS);
      return success({ total_count: 2, check_runs: CHECKS_WITH_A_FAILURE });
    }
    if (path === `repos/${REPO}/compare/main...${pr.headSha}`)
      return { exitCode: 0, stdout: "base0000", stderr: "" };
    if (path === `repos/${REPO}/contents/CLAUDE.md?ref=${pr.headSha}`)
      return success(pr.claudeMdBytes);
  }
  if (path === `repos/${REPO}/contents/CLAUDE.md?ref=base0000`) return success(1000);
  if (path === `repos/${REPO}/branches/main/protection`)
    return success({ required_status_checks: { contexts: [] } });
  if (path === `repos/${REPO}/branches/${GUARDED_BRANCH}/protection`)
    return success({ required_status_checks: { contexts: [FAILING_CHECK] } });
  return UNEXPECTED_REQUEST;
}

const execWithPath: typeof hooks.execWithPath = (cmd, options) => {
  if (cmd[0] === "git") return hooks.execWithPath(cmd, options);
  // gh could not start in a folder that is gone. Let a real command fail there in its place.
  const started = hooks.execWithPath(["true"], options);
  if (started.exitCode !== 0) return started;
  limitMs = options?.timeout;
  if (cmd[0] === "gh" && cmd[1] === "pr") return answerPrCommand(cmd);
  if (cmd[0] === "gh" && cmd[1] === "api") return answerApiCall(cmd);
  if (cmd[0] === "minsky" && cmd[2] === "check_runs_list" && cmd[3] === GH_OUTAGE_SHA) {
    return success({ checks: CHECKS_WITH_A_FAILURE });
  }
  return UNEXPECTED_REQUEST;
};

// Some hooks call the plain wrapper, which must not reach the real `gh` either.
const execSync: typeof hooks.execSync = (cmd, options) => execWithPath(cmd, options);

Bun.plugin({
  name: "merge-gate-forge",
  setup(build) {
    build.onResolve({ filter: /^\.\/types$/ }, () => ({ path: "types", namespace: "fixture" }));
    build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
      exports: { ...hooks, execWithPath, execSync },
      loader: "object",
    }));
  },
});
