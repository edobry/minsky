import { describe, expect, test } from "bun:test";
import { sizingFeatures, type SizingInput, type SizingRejection } from "./task-sizing-features";
import { TaskStatus } from "./taskConstants";

const heading = {
  summary: "## Summary",
  scope: "## Scope",
  criteria: "## Success Criteria",
  checks: "## Acceptance Tests",
  context: "## Context",
};

const base: SizingInput = {
  title: "Show named sections",
  kind: "implementation",
  status: TaskStatus.READY,
  started: false,
  parent: false,
  dependencies: 0,
  spec: [
    heading.summary,
    "Make headings visible.",
    heading.scope,
    "In scope: src/render.ts",
    "Out of scope: migrations and rollback",
    heading.criteria,
    "- [ ] Show each section",
    heading.checks,
    "1. Check an empty view",
    heading.context,
    "Review of earlier migration and deploy",
  ].join("\n"),
};

function features(input: Partial<SizingInput> = {}) {
  const value = sizingFeatures({ ...base, ...input });
  if ("reason" in value) throw new Error(value.reason);
  return value;
}

describe("sizing evidence before work", () => {
  test("isolates planned changes and counts verification obligations", () => {
    const facts = features();
    expect(facts).toMatchObject({ criteria: 1, checks: 1, files: 1, signals: [] });
    const more = features({
      spec: base.spec?.replace(
        heading.context,
        "2. Verify rollback after database migration\n## Context"
      ),
      dependencies: 2,
      parent: true,
    });
    expect(more).toMatchObject({ checks: 2, dependencies: 2, parent: true });
    expect(more.signals).toContain("data-change");
    expect(more.signals).toContain("rollout");
    expect(more.fingerprint).not.toBe(facts.fingerprint);
  });

  test("uses nested planned changes and checks while skipping excluded subtrees", () => {
    const plan = [
      heading.scope,
      "### In scope",
      "- Update src/list.ts",
      "### Out of scope",
      "#### Migration",
      "- Alter schema and migrate src/old.ts",
      "### Compatibility",
      "#### Existing callers",
      "- Keep src/input.ts working",
      heading.criteria,
      "### List view",
      "- [ ] Retain focus",
      heading.checks,
      "### Integration",
      "- Open a list",
      "### Review",
      "#### Rollback",
      "1. Test deployment of src/new.ts",
      "### Unit",
      "- Verify sort order",
    ];
    const facts = features({ spec: plan.join("\n") });
    expect(facts).toMatchObject({
      files: 2,
      criteria: 1,
      checks: 2,
      signals: ["compatibility", "integration"],
    });
    const clean = plan.filter((_, i) => ![3, 4, 5, 15, 16, 17].includes(i));
    expect(facts).toEqual(features({ spec: clean.join("\n") }));
  });

  test("headings and notes alone cannot qualify a task for an estimate", () => {
    const empty = "## Scope\n### In scope\n## Acceptance Tests\n### Integration\n- Write the check";
    expect(sizingFeatures({ ...base, spec: empty })).toEqual({ reason: "missing-scope" });
    const notes =
      "## Summary\nPlan this\n## Acceptance Tests\n### Integration\n### Implementation notes\n#### Results\n- Deployed";
    expect(sizingFeatures({ ...base, spec: notes })).toEqual({ reason: "missing-verification" });
  });

  test("ignores outcomes, nested work notes, IDs, checks marked done and fenced examples", () => {
    const extra = [
      "### Review",
      "security failure in PR #666",
      "```md",
      heading.scope,
      "deploy all changes",
      "```",
      "## Outcome",
      "database migration deployed",
      "### Acceptance Tests",
      "- a retrospective",
    ].join("\n");
    expect(features({ spec: `${base.spec}\n${extra}` })).toEqual(features());
    const marked = base.spec?.replace("[ ]", "[x]");
    expect(features({ spec: marked })).toEqual(features());
    expect(features({ title: "mt#453 Show named sections" })).toEqual(features());
    expect(
      features({ spec: base.spec?.replace(heading.context, "### Notes\nDeployed\n## Context") })
    ).toEqual(features());
  });

  test("uses the title, planned interfaces and distinct paths without retaining task text", () => {
    const value = features({
      title: "Cross the CLI and MCP boundary",
      spec: base.spec?.replace(
        "src/render.ts",
        "src/render.ts twice src/render.ts and one other packages/domain/check.ts"
      ),
    });
    expect(value.files).toBe(2);
    expect(value.signals).toContain("interfaces");
    expect(JSON.stringify(value)).not.toContain("render.ts");
    expect(JSON.stringify(value)).not.toContain("Cross the CLI");
  });

  test("measures scope breadth separately from repeated mentions or checked boxes", () => {
    const evidence = features({
      spec: base.spec
        ?.replace("src/render.ts", "`src/render.ts` `src/a.ts` `packages/app/x.ts`")
        .replace("Check an empty view", "Verify a schema change"),
    });
    expect(evidence).toMatchObject({
      files: 3,
      roots: 2,
      codeSpans: 3,
      checkboxes: 1,
      verificationTerms: 1,
      boundaryTerms: 1,
    });
  });

  test("ignores later copies of intake headings and bulky planning appendices", () => {
    const copied = "\n## Scope\nMigrate a database\n## Acceptance Tests\n- run an integration test";
    expect(features({ spec: base.spec + copied })).toEqual(features());
    expect(features({ spec: base.spec + "x".repeat(100_000) })).toEqual(features());
    expect(features({ spec: base.spec?.replace(heading.context, "## Outcome") + copied })).toEqual(
      features()
    );
  });

  test("admits evidence before the plan and stops at an appendix after the last field", () => {
    const spec = [
      heading.summary,
      "Use blank rows",
      "## Evidence and diagnosis",
      "Database migrations trigger rollbacks",
      heading.context,
      "Deploy now",
      heading.criteria,
      "- Keep blank rows",
      heading.scope,
      "Filter empty columns",
      heading.checks,
      "- Verify a blank row",
      "## Planning",
      "x".repeat(55_000),
    ].join("\n");
    expect(features({ spec })).toMatchObject({ criteria: 1, checks: 1, signals: [] });
  });

  test("rejects unknowns, unsuitable work, unstructured or retrospective evidence", () => {
    const reject = (changes: Partial<SizingInput>, reason: SizingRejection) =>
      expect(sizingFeatures({ ...base, ...changes })).toEqual({ reason });
    reject({ kind: "umbrella" }, "unsupported-kind");
    reject({ status: TaskStatus.DONE }, "not-before-work");
    reject({ status: TaskStatus.READY, started: true }, "not-before-work");
    reject({ status: null }, "not-before-work");
    reject({ title: null }, "missing-scope");
    reject({ spec: null }, "missing-scope");
    reject({ spec: "## Outcome\n### Summary\nShip\n## Notes\nPR merged" }, "missing-scope");
    reject({ spec: "## Scope\nOut of scope: everything" }, "missing-scope");
    reject({ spec: "## Summary\nFix it" }, "missing-verification");
    reject({ spec: `## Summary\n${"x".repeat(100_000)}` }, "oversized-input");
  });
});
