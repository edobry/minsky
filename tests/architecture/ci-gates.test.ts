/**
 * The jobs in ci.yml that wait for others and say whether all of them passed (mt#5882). Their
 * names are the ones that branch protection and the merge hooks look for, so each has to be red
 * when any part of a split test suite failed or did not run. These tests run the step from the
 * workflow file with what GitHub would hand it, for one part and for two.
 *
 * And the groups in which the runs of those checks wait for each other (mt#5936).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parse } from "yaml";
import { readTextFileSync } from "@minsky/shared/fs";
import { describePart } from "../../scripts/run-tests-main-sharded";

interface Step {
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean | string;
}
interface Job {
  needs?: string[];
  if?: string;
  env?: Record<string, string>;
  strategy?: { matrix?: { part?: string[] } };
  outputs?: Record<string, string>;
  steps: Step[];
}
type Jobs = Record<string, Job>;
type Needs = Record<string, { result: string; outputs: Record<string, string> }>;

const readWorkflow = (file: string) =>
  readTextFileSync(join(import.meta.dir, "../../.github/workflows", file));
const CI_YML = readWorkflow("ci.yml");
const CI_JOBS = (parse(CI_YML) as { jobs: Jobs }).jobs;
/** A fresh copy, so that a test can change it. */
const ciJobs = (): Jobs => structuredClone(CI_JOBS);

function jobOf(jobs: Jobs, name: string): Job {
  const job = jobs[name];
  if (!job) throw new Error(`ci.yml has no job "${name}"`);
  return job;
}

const OPS_JOB = "test-suites";
const REJECTED = ["failure", "cancelled", "skipped"];
const GATES = [
  { gate: "test-unit", leg: "test-unit-part" },
  { gate: "build", leg: "test-unit-part" },
  { gate: "test-forced-tz", leg: "test-forced-tz-part" },
];

/** The parts that the matrix can name without another change to ci.yml. */
const LAYOUTS = [["1/1"], ["1/2", "2/2"]];

/** The jobs of ci.yml with `parts` in the matrix of every leg that runs in parts. */
function ciJobsWith(parts: string[]): Jobs {
  const jobs = ciJobs();
  for (const { leg } of GATES) jobOf(jobs, leg).strategy = { matrix: { part: parts } };
  return jobs;
}

/** The name of a suite in the reports of its parts, by the command that runs it. */
const SUITE_COMMANDS = { main: "test:sharded", hooks: "test:hooks" };

const FILES = ["a", "b", "c", "d", "e", "f"].map((name) => `${name}.test.ts`);
const splitOver = (count: number) =>
  Array.from({ length: count }, (_, i) => FILES.filter((_file, n) => n % count === i));

/** What `part`, such as "1/2", reports after it ran the files that it planned to run. */
function reportOf(part: string, planned = part): string {
  const [index = 0] = part.split("/").map(Number);
  const [, count = 0] = planned.split("/").map(Number);
  const plan = splitOver(count);
  return JSON.stringify(describePart(plan, index, plan[index - 1] ?? [], 3));
}

/** The outputs of a leg in which every part of the matrix passed. */
function outputsOf(leg: Job): Record<string, string> {
  const commands = leg.steps.map((step) => step.run ?? "").join("\n");
  const outputs: Record<string, string> = {};
  if (leg.outputs?.ops) outputs.ops = "success";
  for (const [suite, command] of Object.entries(SUITE_COMMANDS)) {
    if (!commands.includes(command)) continue;
    for (const part of leg.strategy?.matrix?.part ?? []) {
      const name = `${suite}-${part.split("/")[0]}`;
      if (leg.outputs?.[name]) outputs[name] = reportOf(part);
    }
  }
  return outputs;
}

/** What GitHub hands the job `gate` in `needs` when every leg passed. */
function healthyNeeds(jobs: Jobs, gate: string): Needs {
  const legs = jobOf(jobs, gate).needs ?? [];
  return Object.fromEntries(
    legs.map((leg) => [leg, { result: "success", outputs: outputsOf(jobOf(jobs, leg)) }])
  );
}

function runGate(gate: string, needs: Needs) {
  const { steps, env } = jobOf(ciJobs(), gate);
  const run = Bun.spawnSync(["bash", "-e", "-c", steps.map((step) => step.run).join("\n")], {
    env: { PATH: process.env.PATH, ...env, NEEDS_JSON: JSON.stringify(needs, null, 2) },
  });
  return { exitCode: run.exitCode, output: `${run.stdout}${run.stderr}` };
}

test("the number of parts is written once, and the gates below are tested with it", () => {
  expect(CI_YML.match(/^ +part: /gm)).toHaveLength(1);
  for (const { leg } of GATES) {
    expect(LAYOUTS).toContainEqual(jobOf(ciJobs(), leg).strategy?.matrix?.part ?? []);
  }
});

const RIPGREP_JOBS = ["test-unit-part", "test-forced-tz-part", OPS_JOB];
const installRipgrep = (job: string) => {
  const step = jobOf(CI_JOBS, job).steps.find((s) => s.id === "rg-install");
  if (!step?.run) throw new Error("missing ripgrep install");
  return step.run;
};

// Run the real workflow decision in a shell with no system installer on PATH. Only this
// fixture's binaries and functions can be called. The hash and executable probes are real.
const PACKAGE_FIXTURE = String.raw`
set -eu
root=$(mktemp -d)
trap '/bin/rm -rf -- "$root"' EXIT
export HOME="$root" RUNNER_TEMP="$root" GITHUB_PATH="$root/path" GITHUB_OUTPUT="$root/output"
export RG_DEB_CACHE_HIT=true RG_DEB_SHA256=2687f86ed6784b8a5fca36e6c468e12aa44dc3c7e8137e3160d1a95079bdcd02
export BASH_ENV="$root/stubs"
mkdir "$root/tools" "$root/rg-deb"
step=$1
shift
for tool in bash basename chmod cp cut awk head mkdir mktemp; do
  set -- "$@" "$(command -v "$tool")"
done
if command -v sha256sum >/dev/null; then set -- "$@" "$(command -v sha256sum)"; fi
ln -s "$@" "$root/tools/"
printf approved > "$root/rg-deb/ripgrep.deb"
printf approved > "$root/ripgrep_1.deb"
case "$CASE" in
  miss|offline|bad-install|stale) RG_DEB_CACHE_HIT=false ;;
  wrong-file) RG_DEB_CACHE_HIT=false; printf different > "$root/ripgrep_1.deb" ;;
  corrupt) printf corrupt > "$root/rg-deb/ripgrep.deb" ;;
esac
cat > "$BASH_ENV" <<'FAKES'
if ! command -v sha256sum >/dev/null; then sha256sum() { /usr/bin/shasum -a 256 "$@"; }; fi
timeout() { shift; "$@"; }
sleep() { :; }
dpkg() { [[ "$1" == --print-architecture ]] && printf amd64; }
dpkg-deb() {
  echo read >> "$HOME/events"
  if [[ "$1" == -f ]]; then
    case "$3" in
      Architecture) printf amd64 ;;
      Depends) printf 'libexample (>= 1)' ;;
      Package) printf ripgrep ;;
    esac
  elif [[ "$1" == -x ]]; then
    mkdir -p "$3/usr/bin"
    printf '#!/bin/bash\necho cached >> "$HOME/events"\n[[ "$CASE" != broken ]]\n' > "$3/usr/bin/rg"
    printf other > "$3/usr/bin/unrelated"
  else return 1; fi
}
dpkg-checkbuilddeps() {
  [[ "$*" == *"libexample (>= 1)"* ]] && [[ "$CASE" != missing-lib ]]
}
sudo() {
  echo "$*" >> "$HOME/events"
  [[ "$*" == "timeout 90 apt-get update" ]] && return 0
  [[ "$*" == "timeout 90 apt-get install -y ripgrep" && "$CASE" != offline ]] || return 1
  printf '#!/bin/bash\n[[ "$CASE" != bad-install ]]\n' > "$HOME/tools/rg"
  chmod +x "$HOME/tools/rg"
}
apt-cache() {
  if [[ "$CASE" == stale ]]; then echo 'SHA256: different'; else echo "SHA256: $RG_DEB_SHA256"; fi
}
find() { echo "$HOME/ripgrep_1.deb"; }
FAKES
export PATH="$root/tools"
result=0
bash -e -c "$step" >&2 || result=$?
if [[ -s "$GITHUB_PATH" ]]; then
  read -r bin < "$GITHUB_PATH"
  [[ "$bin" == "$root/"* && -x "$bin/rg" && ! -e "$bin/unrelated" ]] || exit 70
  PATH="$bin:$PATH" rg --version >&2 || exit 71
  echo published
fi
if [[ -s "$GITHUB_OUTPUT" ]]; then /bin/cat "$GITHUB_OUTPUT"; fi
if [[ -s "$root/events" ]]; then /bin/cat "$root/events"; fi
exit "$result"
`;

function provisionRipgrep(scenario: string) {
  const run = Bun.spawnSync(["bash", "-c", PACKAGE_FIXTURE, "fixture", installRipgrep(OPS_JOB)], {
    cwd: join(import.meta.dir, "../.."),
    env: { PATH: process.env.PATH, CASE: scenario },
    timeout: 10_000,
  });
  return { code: run.exitCode, events: run.stdout.toString().trim().split("\n") };
}

describe("CI ripgrep provisioning", () => {
  const apt = "timeout 90 apt-get install -y ripgrep";
  const published = "published";
  const save = "save=true";

  test("all three jobs publish only the verified executable without a system install", () => {
    for (const job of RIPGREP_JOBS) expect(installRipgrep(job)).toBe(installRipgrep(OPS_JOB));
    const { code, events } = provisionRipgrep("hit");
    expect(code).toBe(0);
    expect(events).toContain(published);
    expect(events).toContain("cached");
    expect(events.some((event) => event.startsWith("timeout "))).toBe(false);
    expect(events).not.toContain(save);
  });

  test.each(["miss", "corrupt", "missing-lib", "broken", "stale", "wrong-file"])(
    "%s uses apt without publishing the cached tool",
    (scenario) => {
      const { code, events } = provisionRipgrep(scenario);
      expect(code).toBe(0);
      expect(events).toContain(apt);
      expect(events).not.toContain(published);
      expect(events.includes("cached")).toBe(scenario === "broken");
      if (scenario === "corrupt" || scenario === "miss") expect(events).not.toContain("read");
      expect(events.includes(save)).toBe(scenario !== "stale" && scenario !== "wrong-file");
    }
  );

  test.each(["offline", "bad-install"])("%s fails the job", (scenario) => {
    const { code, events } = provisionRipgrep(scenario);
    expect(code).toBe(1);
    expect(events.filter((line) => line === apt)).toHaveLength(scenario === "offline" ? 3 : 1);
    expect(events).not.toContain(published);
  });
});

describe("private Ops checks", () => {
  test("run once outside the main matrix even if a previous step failed", () => {
    const jobs = ciJobs();
    const invocations = Object.entries(jobs).flatMap(([job, leg]) =>
      leg.steps.filter((s) => s.run?.includes("bun run test:ops")).map((step) => ({ job, step }))
    );
    expect(invocations.map(({ job }) => job)).toEqual([OPS_JOB]);
    const suites = jobOf(jobs, OPS_JOB);
    expect(suites.strategy).toBeUndefined();
    expect(suites.needs).toBeUndefined();
    expect(suites.if).toBeUndefined();
    const step = invocations[0]?.step;
    expect(step?.if).toBe("${{ !cancelled() }}");
    expect(step?.["continue-on-error"]).toBeUndefined();
    expect(step?.run?.trim().split("\n")).toEqual([
      'pg_bin="$(pg_config --bindir)"',
      'export PATH="$pg_bin:$PATH"',
      "bun run test:ops",
    ]);
    expect(step?.id).toBe("ops");
    expect(suites.outputs?.ops).toBe("${{ steps.ops.outcome }}");
  });

  describe.each(["test-unit", "build"])("%s requires Ops", (gate) => {
    test("rejects an absent or unsuccessful suite job", () => {
      const needs = healthyNeeds(ciJobs(), gate);
      const suites = needs[OPS_JOB];
      if (!suites) throw new Error(`${gate} must require ${OPS_JOB}`);
      for (const result of REJECTED) {
        suites.result = result;
        expect({ result, exit: runGate(gate, needs).exitCode }).toEqual({ result, exit: 1 });
      }
      delete needs[OPS_JOB];
      expect(runGate(gate, needs).exitCode).toBe(1);
    });

    test("rejects a green job missing the Ops result or reporting a non-pass", () => {
      const needs = healthyNeeds(ciJobs(), gate);
      const suites = needs[OPS_JOB];
      if (!suites) throw new Error(`${gate} must require ${OPS_JOB}`);
      expect(runGate(gate, needs).exitCode).toBe(0);
      delete suites.outputs.ops;
      expect(runGate(gate, needs).exitCode).toBe(1);
      for (const ops of REJECTED) {
        suites.outputs.ops = ops;
        expect({ ops, exit: runGate(gate, needs).exitCode }).toEqual({ ops, exit: 1 });
      }
    });
  });
});

const CASES = GATES.flatMap((gate) =>
  LAYOUTS.map((parts) => ({ ...gate, parts, count: parts.length }))
);

describe.each(CASES)("the check $gate, over $leg in $count part(s)", ({ gate, leg, parts }) => {
  /** Runs the gate after `change` was made to what the leg handed over. */
  const afterChange = (change: (handed: Needs[string]) => void) => {
    const needs = healthyNeeds(ciJobsWith(parts), gate);
    const handed = needs[leg];
    if (!handed) throw new Error(`${gate} does not need ${leg}`);
    change(handed);
    return runGate(gate, needs);
  };
  /** Runs the gate as it would run with other parts in the matrix of the leg. */
  const withParts = (part: string[]) => runGate(gate, healthyNeeds(ciJobsWith(part), gate));

  test("runs whatever became of the leg: GitHub counts a skipped check as passed", () => {
    expect(jobOf(ciJobs(), gate).if).toBe("${{ always() }}");
  });

  test("is green when every part passed", () => {
    const { exitCode, output } = withParts(parts);
    expect(output).toContain(`${leg}, main suite: ok, ${3 * parts.length} tests in 6 files`);
    expect(exitCode).toBe(0);
  });

  test.each(REJECTED)("is red when the leg is %s", (result) => {
    const { exitCode, output } = afterChange((handed) => {
      handed.result = result;
    });
    expect(output).toContain(`${leg}=${result}`);
    expect(exitCode).toBe(1);
  });

  test("is red when a part is taken out of the matrix", () => {
    const complaint =
      parts.length > 1
        ? `of ${parts.length} parts, only these reported`
        : "no part reported what it ran";
    for (const removed of parts) {
      const { exitCode, output } = withParts(parts.filter((part) => part !== removed));
      expect(output).toContain(complaint);
      expect(exitCode).toBe(1);
    }
  });

  test("is red when a part has a wrong number", () => {
    const [first = ""] = parts;
    const wrong = [[...parts.slice(0, -1), `${parts.length}/${parts.length + 1}`]];
    if (parts.length > 1) wrong.push(parts.map(() => first));
    for (const numbers of wrong) {
      expect({ numbers, exitCode: withParts(numbers).exitCode }).toEqual({ numbers, exitCode: 1 });
    }
  });

  test("is red when a green part does not say what it ran, for each of its suites", () => {
    const names = Object.keys(outputsOf(jobOf(ciJobsWith(parts), leg)));
    expect(names.length).toBeGreaterThanOrEqual(parts.length);
    for (const name of names) {
      const { exitCode } = afterChange((handed) => {
        handed.outputs[name] = "";
      });
      expect({ name, exitCode }).toEqual({ name, exitCode: 1 });
    }
  });

  test("is red when a part ran other files than its own, or planned another split", () => {
    const report = JSON.parse(reportOf(parts[0] ?? "")) as ReturnType<typeof describePart>;
    const [other = ""] = describePart([["other.test.ts"]], 1, [], 0).plan;
    const ranOthers = afterChange((handed) => {
      handed.outputs["main-1"] = JSON.stringify({ ...report, ran: other });
    });
    expect(ranOthers.output).toContain("a part ran other files than its own");
    expect(ranOthers.exitCode).toBe(1);

    const plannedOther = afterChange((handed) => {
      handed.outputs["main-1"] = JSON.stringify({ ...report, plan: [...report.plan, other] });
    });
    expect(plannedOther.output).toContain(
      parts.length > 1 ? "the parts did not plan the same split" : "of 2 parts, only these reported"
    );
    expect(plannedOther.exitCode).toBe(1);
  });

  test("is red when a report cannot be read, and when there is nothing to check", () => {
    const unreadable = afterChange((handed) => {
      handed.outputs["main-1"] = "{";
    });
    expect(unreadable.exitCode).not.toBe(0);
    expect(runGate(gate, {}).exitCode).toBe(1);
  });
});

/** The workflows that test `main` and let a waiting run give way to a newer one. */
const QUEUED_ON_MAIN = [
  "ci.yml",
  "docker-build-smoke.yml",
  "bundle-boot-smoke.yml",
  "test-quality.yml",
];

/** The part of the `github` context that the groups read. A missing property is empty there. */
interface GithubContext {
  workflow: string;
  event_name: string;
  event: { pull_request: { number?: number } };
  ref: string;
  sha: string;
  run_attempt: string;
}

/** Fills in every `${{ }}`. The operators that these expressions use mean the same in JavaScript. */
const evaluate = (value: string, github: GithubContext) =>
  value.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) =>
    String(new Function("github", `return ${expression}`)(github))
  );

describe.each(QUEUED_ON_MAIN)("the runs of %s", (file) => {
  const { concurrency } = parse(readWorkflow(file)) as {
    concurrency: { group: string; "cancel-in-progress": string; queue?: string };
  };
  const push = (sha: string, more: Partial<GithubContext> = {}): GithubContext => ({
    workflow: file,
    event_name: "push",
    event: { pull_request: {} },
    ref: "refs/heads/main",
    sha,
    run_attempt: "1",
    ...more,
  });
  const pullRequest = (number: number, sha: string) =>
    push(sha, {
      event_name: "pull_request",
      event: { pull_request: { number } },
      ref: `refs/pull/${number}/merge`,
    });
  const groupOf = (github: GithubContext) => evaluate(concurrency.group, github);
  const cancelsRunning = (github: GithubContext) =>
    evaluate(concurrency["cancel-in-progress"], github);

  test("on main, a newer push replaces the waiting run and never cancels the running one", () => {
    expect(groupOf(push("bbb"))).toBe(groupOf(push("aaa")));
    expect(cancelsRunning(push("bbb"))).toBe("false");
    // The default keeps one waiting run, the newest. `max` would keep all of them.
    expect(concurrency.queue ?? "single").toBe("single");
  });

  test("a repeated or manual run cannot replace the newest run of main", () => {
    const newest = groupOf(push("bbb"));
    expect(groupOf(push("aaa", { run_attempt: "2" }))).not.toBe(newest);
    expect(groupOf(push("bbb", { event_name: "workflow_dispatch" }))).not.toBe(newest);
  });

  test("a pull request has a group of its own, where the newest push cancels the others", () => {
    expect(groupOf(pullRequest(7, "bbb"))).toBe(groupOf(pullRequest(7, "aaa")));
    expect(cancelsRunning(pullRequest(7, "bbb"))).toBe("true");
    expect(groupOf(pullRequest(8, "aaa"))).not.toBe(groupOf(pullRequest(7, "aaa")));
    expect(groupOf(pullRequest(7, "aaa"))).not.toBe(groupOf(push("aaa")));
  });
});

// For the tray workflow's literal paths and directory globs, apply the last
// matching rule per file. Any included file selects the whole change.
function selectsTray(paths: string[], files: string[]) {
  return files.some((file) =>
    paths.reduce((selected, pattern) => {
      const exclude = pattern.startsWith("!");
      const glob = exclude ? pattern.slice(1) : pattern;
      return new Bun.Glob(glob).match(file) ? !exclude : selected;
    }, false)
  );
}

describe("Cockpit Tray CI", () => {
  const workflow = "cockpit-tray-ci.yml";
  const readme = "cockpit-tray/README.md";
  const widget = "src/cockpit/web/widgets/ReviewerBotStatus.test.tsx";
  const tray = parse(readWorkflow(workflow)) as {
    on: Record<"push" | "pull_request", { branches: string[]; paths: string[] }>;
    jobs: Record<string, { "runs-on": string }>;
  };

  for (const event of ["push", "pull_request"] as const) {
    const { branches, paths } = tray.on[event];

    test(`${event} on main ignores the tray README even alongside unrelated changes`, () => {
      expect(branches).toEqual(["main"]);
      expect(selectsTray(paths, [readme])).toBe(false);
      expect(selectsTray(paths, [readme, widget])).toBe(false);
    });

    test.each([
      "cockpit-tray/src-tauri/src/supervisor.rs",
      "cockpit-tray/src-tauri/Cargo.lock",
      "cockpit-tray/src-tauri/tauri.conf.json",
      "cockpit-tray/package.json",
      "cockpit-tray/src/README.md",
      "cockpit-tray/scripts/smoke-status.sh",
      "contract/cockpit-health-shape.json",
      "src/cockpit/routes/health.ts",
      `.github/workflows/${workflow}`,
    ])(`${event} still builds %s alone or with the README`, (file) => {
      expect(selectsTray(paths, [file])).toBe(true);
      expect(selectsTray(paths, [file, readme])).toBe(true);
    });
  }

  test("the Mac build can still be started manually", () => {
    expect(tray.on).toHaveProperty("workflow_dispatch");
    expect(tray.jobs["cockpit-tray-ci"]?.["runs-on"]).toMatch(/^macos-/);
  });
});
