import { describe, expect, test } from "bun:test";

import { inScopeText, planReadingSigns, specBeforePlanningOutput } from "./plan-reading-signs";

const SMALL_SCOPE = "src/ui/export-button.tsx";

const spec = (scope: string, summary = "Fix the label on the export button.") => `## Summary

${summary}

## Success Criteria

- [ ] The label reads "Export".

## Scope

In scope: ${scope}

Out of scope: the settings page, .minsky/rules/ and any backfill.

## Acceptance Tests

- The button shows the label.

## Context

None.
`;

describe("planReadingSigns", () => {
  test("a small task carries no sign and is left alone", () => {
    expect(planReadingSigns(spec(SMALL_SCOPE))).toEqual({ signs: [], read: false });
  });

  test("a plan that lands as several pull requests is read", () => {
    const hard = spec(
      "the order service and its two callers",
      "Move order totals to the new ledger. This lands as three pull requests."
    );
    expect(planReadingSigns(hard)).toEqual({ signs: ["several-prs"], read: true });
  });

  test("numbered phases count as several pull requests", () => {
    const phased = `${spec("the importer")}\n### Phase 2\n\nSwitch the readers over.\n`;
    expect(planReadingSigns(phased).signs).toEqual(["several-prs"]);
  });

  test("a rule every agent loads, in scope, is a sign", () => {
    const verdict = planReadingSigns(spec("one sentence in .minsky/rules/testing.mdc"));
    expect(verdict).toEqual({ signs: ["all-agents-rule"], read: true });
  });

  test("stored data in scope is a sign: a backfill, a migration, an --execute run", () => {
    for (const scope of [
      "a backfill of the owner column",
      "a new migration that splits the table",
      "run scripts/fix-owners.ts --execute",
    ]) {
      expect(planReadingSigns(spec(scope)).signs).toEqual(["live-data"]);
    }
  });

  test("a rule or a backfill named only as out of scope trips nothing", () => {
    // The shared fixture rules both out; an in-scope text that names neither stays unread.
    expect(planReadingSigns(spec(SMALL_SCOPE)).read).toBe(false);
  });

  test("several signs are reported together, in a fixed order", () => {
    const verdict = planReadingSigns(
      spec("a backfill, and CLAUDE.md gets one line", "Two PRs: the backfill, then the rule.")
    );
    expect(verdict.signs).toEqual(["several-prs", "all-agents-rule", "live-data"]);
  });

  test("what a planning pass appended is not read for signs", () => {
    const planned = `${spec(SMALL_SCOPE)}\n## Planning Audit (READY)\n\nConsidered three pull requests and a backfill; neither is needed.\n`;
    expect(planReadingSigns(planned).read).toBe(false);
    expect(specBeforePlanningOutput(planned)).not.toContain("Planning Audit");
  });

  test("a spec without a Scope section has no in-scope text", () => {
    expect(inScopeText("## Summary\n\nNothing else.\n")).toBe("");
    expect(planReadingSigns("## Summary\n\nNothing else.\n").read).toBe(false);
  });
});
