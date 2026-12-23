import { describe, expect, test } from "bun:test";

import {
  inScopeText,
  planReadingSigns,
  planText,
  specWithoutPlanningOutput,
} from "./plan-reading-signs";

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
    const phased = `${spec("the importer")}\n## Plan\n\n### Phase 2\n\nSwitch the readers over.\n`;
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
    expect(specWithoutPlanningOutput(planned)).not.toContain("Planning Audit");
  });

  test("pull requests named only as background are not the plan's own", () => {
    const background = spec(SMALL_SCOPE).replace(
      "## Context\n\nNone.",
      "## Context\n\nThe earlier fix, mt#100, landed in two PRs."
    );
    expect(background).toContain("two PRs");
    expect(planReadingSigns(background)).toEqual({ signs: [], read: false });
  });

  test("pull requests ruled out of scope, or quoted from someone, are not the plan's own", () => {
    const ruledOut = spec(SMALL_SCOPE).replace(
      "Out of scope: the settings page",
      "Out of scope: splitting this into three pull requests, the settings page"
    );
    expect(ruledOut).toContain("three pull requests");
    expect(planReadingSigns(ruledOut).read).toBe(false);
    const quoted = spec(SMALL_SCOPE, 'Fix the label.\n\n> "do it in two PRs if you like"');
    expect(planReadingSigns(quoted).read).toBe(false);
    expect(planText(quoted)).not.toContain("two PRs");
  });

  test("a plan amended below an earlier gap report keeps the signs of the amendment", () => {
    const amended = `${spec(SMALL_SCOPE)}
## Gap Report

Considered three pull requests; the label alone needs one.

### Phase 2 was discussed and dropped

## Amendment

The label is stored per tenant after all.

### Phase 2

Switch the readers over.
`;
    expect(planReadingSigns(amended)).toEqual({ signs: ["several-prs"], read: true });
    const text = specWithoutPlanningOutput(amended);
    expect(text).not.toContain("Considered three pull requests");
    expect(text).not.toContain("discussed and dropped");
    expect(text).toContain("## Amendment");
  });

  test("a Scope section rewritten below a planning section is still read for its signs", () => {
    const rescoped = `## Summary\n\nFix it.\n\n## Planning Audit\n\nNo gaps.\n\n## Scope\n\nIn scope: a backfill of the owner column.\n`;
    expect(planReadingSigns(rescoped).signs).toEqual(["live-data"]);
  });

  test("a spec without a Scope section has no in-scope text", () => {
    expect(inScopeText("## Summary\n\nNothing else.\n")).toBe("");
    expect(planReadingSigns("## Summary\n\nNothing else.\n").read).toBe(false);
  });
});
