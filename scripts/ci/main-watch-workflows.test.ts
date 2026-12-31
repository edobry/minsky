/**
 * Drift guard for `main-watch.yml`'s `workflows:` list (mt#1948, mt#2480).
 *
 * GitHub requires the list and matches it by workflow name, so a workflow that
 * is added or renamed without it fails on `main` with nobody told.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is the repository's own workflow files; a fake fs would check a copy of them */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { FAILING_CONCLUSIONS } from "./main-watch-alert";

const WORKFLOW_DIR = join(import.meta.dir, "..", "..", ".github", "workflows");

/** Workflows that run on main and are deliberately not watched, with the reason. */
const NOT_WATCHED: Record<string, string> = {
  "main-watch": "it is the watcher",
  "Post-Deploy Health Monitor":
    "runs every 10 minutes and files its own P0 issue; a failing run is how it reports one",
};

interface Workflow {
  name: string;
  on: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Whether a workflow with this `on:` block runs for a push to main or on a schedule. */
function runsOnMain(on: unknown): boolean {
  if (typeof on === "string") return on === "push" || on === "schedule";
  if (Array.isArray(on)) return on.includes("push") || on.includes("schedule");
  const triggers = asRecord(on);
  if ("schedule" in triggers) return true;
  if (!("push" in triggers)) return false;
  const push = asRecord(triggers.push);
  const names = (key: string) => (Array.isArray(push[key]) ? (push[key] as string[]) : null);
  const matchesMain = (patterns: string[]) =>
    patterns.some((pattern) => new Bun.Glob(pattern).match("main"));
  const branches = names("branches");
  if (branches) return matchesMain(branches);
  const ignored = names("branches-ignore");
  if (ignored) return !matchesMain(ignored);
  // A push filtered only by tags never runs for a branch.
  return !("tags" in push) && !("tags-ignore" in push);
}

function unwatched(workflows: Workflow[], watched: string[]): string[] {
  return workflows
    .filter((workflow) => runsOnMain(workflow.on))
    .map((workflow) => workflow.name)
    .filter((name) => !watched.includes(name) && !(name in NOT_WATCHED));
}

const workflows: Workflow[] = readdirSync(WORKFLOW_DIR)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => parse(readFileSync(join(WORKFLOW_DIR, file), "utf8") as string) as Workflow);

const mainWatch = parse(readFileSync(join(WORKFLOW_DIR, "main-watch.yml"), "utf8") as string);
const watched: string[] = mainWatch.on.workflow_run.workflows;

describe("main-watch's workflow list", () => {
  it("names every workflow that runs on a push to main or on a schedule", () => {
    expect(unwatched(workflows, watched)).toEqual([]);
  });

  it("names only workflows that exist and run on main", () => {
    const onMain = workflows.filter((w) => runsOnMain(w.on)).map((w) => w.name);

    expect(watched.filter((name) => !onMain.includes(name))).toEqual([]);
    expect(Object.keys(NOT_WATCHED).filter((name) => watched.includes(name))).toEqual([]);
  });

  it("names a new push-on-main or scheduled workflow that is missing", () => {
    const added: Workflow[] = [
      { name: "test-drift", on: { push: { branches: ["main"] } } },
      { name: "nightly-drift", on: { schedule: [{ cron: "0 0 * * *" }] } },
      { name: "pr-only", on: { pull_request: { branches: ["main"] } } },
      { name: "tag-only", on: { push: { tags: ["v*"] } } },
    ];

    expect(unwatched([...workflows, ...added], watched)).toEqual(["test-drift", "nightly-drift"]);
  });

  it("starts a runner for the same conclusions the script reports", () => {
    const condition: string = mainWatch.jobs["detect-main-red"].if;
    const listed = [...condition.matchAll(/conclusion == '([a-z_]+)'/g)].map((match) => match[1]);

    expect(listed).toEqual(FAILING_CONCLUSIONS);
  });

  it("holds no permission beyond reading the code and writing issues", () => {
    expect(mainWatch.permissions).toEqual({ contents: "read", issues: "write" });
    expect(mainWatch.jobs["detect-main-red"].permissions).toBeUndefined();
  });

  it("lets only the hourly job read workflow runs, and starts it by the clock or by hand", () => {
    const job = mainWatch.jobs["close-recovered"];

    expect(job.permissions).toEqual({ contents: "read", issues: "write", actions: "read" });
    expect(mainWatch.on.schedule).toHaveLength(1);
    expect(mainWatch.on).toHaveProperty("workflow_dispatch");
    expect(job.if).toContain("'schedule'");
    expect(job.if).toContain("'workflow_dispatch'");
  });
});
