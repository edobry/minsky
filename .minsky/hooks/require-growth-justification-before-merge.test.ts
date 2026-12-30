#!/usr/bin/env bun
// Unit tests for the growth-justification merge gate (mt#2874).
//
// Covers: rules-dir file matching, the mt#2648 marker-acceptance forms
// (both shapes), delta computation at the 2,000-byte boundary, the
// reduction-never-triggers rule, and the fail-open/silent paths.

import { describe, test, expect, afterAll } from "bun:test";
import {
  isRulesDirFile,
  findRulesDirFiles,
  hasSizeBudgetJustification,
  checkGrowthJustification,
  isOverrideSet,
  GROWTH_THRESHOLD_BYTES,
  OVERRIDE_ENV_VAR,
  RULES_DIR_PREFIX,
  ruleIdFromRulesPath,
  findTouchedCeilingBreaches,
  buildPerRuleCeilingDenyMessage,
} from "./require-growth-justification-before-merge";
import type { PrFile } from "./pr-context";

function makeFile(filename: string, status: PrFile["status"] = "modified"): PrFile {
  return { filename, status, previous_filename: null };
}

/** The marker label both size checks accept (lint: no-magic-string-duplication). */
const JUSTIFICATION_LABEL = "Size-budget justification:";

/** Shared fixture path, reused across several describe blocks below (lint: no-magic-string-duplication). */
const HOOK_FILES_RULE = ".minsky/rules/hook-files.mdc";

// ---------------------------------------------------------------------------
// isRulesDirFile / findRulesDirFiles
// ---------------------------------------------------------------------------

describe("isRulesDirFile", () => {
  test("matches a file under .minsky/rules/", () => {
    expect(isRulesDirFile(HOOK_FILES_RULE)).toBe(true);
  });

  test("matches the prefix directory itself as a substring boundary", () => {
    expect(isRulesDirFile(`${RULES_DIR_PREFIX}decision-defaults.mdc`)).toBe(true);
  });

  test("does not match a file outside .minsky/rules/", () => {
    expect(isRulesDirFile("src/hooks/pre-commit.ts")).toBe(false);
    expect(isRulesDirFile(".minsky/hooks/pr-context.ts")).toBe(false);
    expect(isRulesDirFile("CLAUDE.md")).toBe(false);
  });

  test("is null/undefined-safe", () => {
    expect(isRulesDirFile(null)).toBe(false);
    expect(isRulesDirFile(undefined)).toBe(false);
  });
});

describe("findRulesDirFiles", () => {
  test("returns files whose filename is under .minsky/rules/", () => {
    const files = [
      makeFile(HOOK_FILES_RULE),
      makeFile("src/index.ts"),
      makeFile(".minsky/rules/key-architecture.mdc"),
    ];
    expect(findRulesDirFiles(files)).toEqual([
      HOOK_FILES_RULE,
      ".minsky/rules/key-architecture.mdc",
    ]);
  });

  test("returns empty array when no files touch the rules dir", () => {
    const files = [makeFile("src/index.ts"), makeFile("docs/readme.md")];
    expect(findRulesDirFiles(files)).toEqual([]);
  });

  test("counts a rename AWAY from .minsky/rules/ via previous_filename", () => {
    const files: PrFile[] = [
      {
        filename: "docs/archived-rule.md",
        status: "renamed",
        previous_filename: ".minsky/rules/old-rule.mdc",
      },
    ];
    expect(findRulesDirFiles(files)).toEqual(["docs/archived-rule.md"]);
  });

  test("counts a rename INTO .minsky/rules/ via filename", () => {
    const files: PrFile[] = [
      {
        filename: ".minsky/rules/new-rule.mdc",
        status: "renamed",
        previous_filename: "scratch/draft.mdc",
      },
    ];
    expect(findRulesDirFiles(files)).toEqual([".minsky/rules/new-rule.mdc"]);
  });
});

// ---------------------------------------------------------------------------
// hasSizeBudgetJustification — mt#2648 marker forms
// ---------------------------------------------------------------------------

describe("hasSizeBudgetJustification — fenced content scan (PR #2533 R1)", () => {
  // Third instance of the mt#3530 class. This gate's MARKER scan already rejects a
  // fence-quoted marker, so mt#3530 scoped it out on that question — but its CONTENT
  // scan had the same truncate-on-heading-like-line bug the R1 review surfaced in the
  // two siblings, so it is fixed in the same round.
  // As with `hasExecutionEvidence`, the fenced-`#` truncation is UNREACHABLE here —
  // this gate only checks that the collected content is non-empty, and the fence's
  // opening ``` line already satisfies that. Measured both ways: unfixed=true,
  // fixed=true. So no test asserts a verdict change from the content-scan gating;
  // one would pass either way and assert nothing. The gating is kept for consistency
  // with the family, and the boundary case below is the part that can actually fail.
  test("still stops at a REAL heading, so an empty section stays empty", () => {
    const body = ["Size-budget justification:", "", "## Next", "", "text"].join("\n");
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });
});

describe("hasSizeBudgetJustification", () => {
  test("accepts the plain-label form with a colon", () => {
    const body = "## Summary\n\nSize-budget justification: this rule fires every turn.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });

  test("accepts a Markdown heading form with a trailing colon", () => {
    const body = "## Size-budget justification:\n\nThis content must be always-loaded because X.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });

  test("accepts a Markdown heading form WITHOUT a trailing colon", () => {
    const body = "### Size-budget justification\n\nRationale here.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });

  test("accepts any heading level 1-6", () => {
    for (let level = 1; level <= 6; level++) {
      const hashes = "#".repeat(level);
      const body = `${hashes} Size-budget justification\n\nContent.`;
      expect(hasSizeBudgetJustification(body)).toBe(true);
    }
  });

  test("is case-insensitive", () => {
    const body = "SIZE-BUDGET JUSTIFICATION: uppercase content here.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });

  test("rejects a plain-label form WITHOUT a colon", () => {
    const body = "Size-budget justification this content matters.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("rejects a negated marker", () => {
    const body = "No Size-budget justification: needed here, trivial change.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("rejects a negated Markdown heading", () => {
    const body = "## No Size-budget justification needed\n\nSee above.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("rejects a marker with no following content", () => {
    const body = "## Size-budget justification\n\n## Next Section\n\nOther content.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("rejects a heading whose inline content is trailing spaces only (R1 gap fix)", () => {
    // The heading line itself has ONLY whitespace after the colon, and the
    // following line is blank too — this must fall through exactly like the
    // "no following content" case above (trim() reduces the captured group
    // to an empty string, so `inlineContent.length > 0` must be false and
    // the scan must continue to the next real section rather than
    // false-accepting whitespace as justification content).
    const body = "## Size-budget justification:   \n\n## Next Section\n\nOther content.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("accepts real content on a later line even when the heading line has trailing spaces only", () => {
    const body =
      "## Size-budget justification:   \nThis fires every turn, no cheaper channel fits.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });

  test("ignores a marker inside an HTML comment", () => {
    const body = "<!-- Size-budget justification: hidden -->\n\nActual body text.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("returns false when the marker is entirely absent", () => {
    const body = "## Summary\n\nJust a normal PR body with no marker.";
    expect(hasSizeBudgetJustification(body)).toBe(false);
  });

  test("accepts inline content on the same line as the plain label", () => {
    const body = "Size-budget justification: fires every turn, no cheaper channel fits.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });

  test("accepts content on a subsequent line after a heading with no inline content", () => {
    const body = "## Size-budget justification:\nContent on the next line.";
    expect(hasSizeBudgetJustification(body)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// checkGrowthJustification — delta computation + boundary + reduction rule
// ---------------------------------------------------------------------------

describe("checkGrowthJustification", () => {
  const RULES_FILES = [makeFile(HOOK_FILES_RULE)];
  const NON_RULES_FILES = [makeFile("src/index.ts")];

  test("is silent (never blocks) when the PR does not touch .minsky/rules/**", () => {
    const result = checkGrowthJustification(NON_RULES_FILES, "", 200_000, 100_000);
    expect(result.blocked).toBe(false);
    expect(result.rulesFiles).toEqual([]);
    expect(result.deltaBytes).toBeNull();
  });

  test("computes delta as headSizeBytes - baseSizeBytes", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 114_500, 111_000);
    expect(result.deltaBytes).toBe(3500);
  });

  test("blocks growth strictly above the threshold with no marker", () => {
    const result = checkGrowthJustification(RULES_FILES, "no marker here", 103_000, 100_000);
    expect(result.deltaBytes).toBe(3000);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("3000 bytes");
    expect(result.reason).toContain(JUSTIFICATION_LABEL);
    expect(result.reason).toContain("Rule-admission ladder");
    expect(result.reason).toContain(OVERRIDE_ENV_VAR);
  });

  test("says that only short.md is measured while the short guide is on", () => {
    const result = checkGrowthJustification(RULES_FILES, "no marker here", 103_000, 100_000);
    expect(result.reason).toContain("`compile.shortText: true`");
    expect(result.reason).toContain(
      ".minsky/rules/always-loaded/short.md: only growth of that file is measured here"
    );
  });

  test("allows growth strictly above the threshold WITH a marker present", () => {
    const body = "Size-budget justification: this check runs every turn, no cheaper channel fits.";
    const result = checkGrowthJustification(RULES_FILES, body, 103_000, 100_000);
    expect(result.blocked).toBe(false);
    expect(result.justificationFound).toBe(true);
  });

  test("allows growth of 1.5K (under the 2K threshold) without a marker", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 101_500, 100_000);
    expect(result.deltaBytes).toBe(1500);
    expect(result.blocked).toBe(false);
  });

  test("boundary: growth exactly AT the threshold (2000) does not trigger", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 102_000, 100_000);
    expect(result.deltaBytes).toBe(GROWTH_THRESHOLD_BYTES);
    expect(result.blocked).toBe(false);
  });

  test("boundary: growth one byte ABOVE the threshold (2001) triggers without a marker", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 102_001, 100_000);
    expect(result.deltaBytes).toBe(GROWTH_THRESHOLD_BYTES + 1);
    expect(result.blocked).toBe(true);
  });

  test("thresholdBytes override (mt#2874 §7a live-verification seam): a real sub-2000 delta blocks under a lowered test threshold", () => {
    // Mirrors the live-verification exercise: growth of 1936 bytes (a REAL
    // historical delta, PR #1935/mt#2801) is under the production 2000
    // threshold but exceeds a deliberately lowered test threshold.
    const result = checkGrowthJustification(RULES_FILES, "", 101_936, 100_000, 1000);
    expect(result.deltaBytes).toBe(1936);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("1936 bytes");
    expect(result.reason).toContain("threshold: 1000 bytes");
  });

  test("thresholdBytes override does not affect the reduction-never-triggers rule", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 99_000, 100_000, 1);
    expect(result.deltaBytes).toBe(-1000);
    expect(result.blocked).toBe(false);
  });

  test("a reduction never triggers, even a large one, regardless of marker absence", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 90_000, 140_000);
    expect(result.deltaBytes).toBe(-50_000);
    expect(result.blocked).toBe(false);
  });

  test("a reduction on a rules-touching PR is silent (no warnings, no block)", () => {
    const result = checkGrowthJustification(RULES_FILES, "", 90_000, 100_000);
    expect(result.blocked).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  test("deny message lists the touched rules files", () => {
    const files = [makeFile(HOOK_FILES_RULE), makeFile(".minsky/rules/decision-defaults.mdc")];
    const result = checkGrowthJustification(files, "", 103_000, 100_000);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(HOOK_FILES_RULE);
    expect(result.reason).toContain(".minsky/rules/decision-defaults.mdc");
  });
});

// ---------------------------------------------------------------------------
// isOverrideSet
// ---------------------------------------------------------------------------

describe("isOverrideSet", () => {
  const original = process.env[OVERRIDE_ENV_VAR];

  afterAll(() => {
    if (original === undefined) {
      delete process.env[OVERRIDE_ENV_VAR];
    } else {
      process.env[OVERRIDE_ENV_VAR] = original;
    }
  });

  test("is false when the env var is unset", () => {
    delete process.env[OVERRIDE_ENV_VAR];
    expect(isOverrideSet()).toBe(false);
  });

  test("is true for '1'", () => {
    process.env[OVERRIDE_ENV_VAR] = "1";
    expect(isOverrideSet()).toBe(true);
  });

  test("is true for 'true'", () => {
    process.env[OVERRIDE_ENV_VAR] = "true";
    expect(isOverrideSet()).toBe(true);
  });

  test("is false for an unrecognized value", () => {
    process.env[OVERRIDE_ENV_VAR] = "nope";
    expect(isOverrideSet()).toBe(false);
  });
});

describe("per-rule ceiling priced at the authoring PR (mt#3676)", () => {
  const OVER_RULE = "hook-observers";
  const OTHER_OVER_RULE = "decision-defaults";
  const rulePath = (id: string): string => `${RULES_DIR_PREFIX}${id}.mdc`;
  /** A non-rules source path, reused below (lint: no-magic-string-duplication). */
  const NON_RULE_FILE = "src/hooks/pre-commit.ts";

  describe("ruleIdFromRulesPath", () => {
    test("extracts the rule id from a rules-dir .mdc path", () => {
      expect(ruleIdFromRulesPath(rulePath(OVER_RULE))).toBe(OVER_RULE);
    });

    test("returns null for a non-rules path or a non-.mdc file", () => {
      expect(ruleIdFromRulesPath(`docs/${OVER_RULE}.mdc`)).toBeNull();
      expect(ruleIdFromRulesPath(`${RULES_DIR_PREFIX}${OVER_RULE}.md`)).toBeNull();
      expect(ruleIdFromRulesPath(NON_RULE_FILE)).toBeNull();
    });

    test("returns null for a NESTED path — it is not a rule (PR #2652 R1)", () => {
      // The loader reads .minsky/rules non-recursively, so nothing under a
      // subdirectory is a rule. A greedy capture returned "sub/hook-observers",
      // an id no violation can carry — so a real breach would go unbilled.
      expect(ruleIdFromRulesPath(`${RULES_DIR_PREFIX}sub/${OVER_RULE}.mdc`)).toBeNull();
    });

    test("a nested file does not bill the PR for the same-named top-level rule", () => {
      expect(
        findTouchedCeilingBreaches(
          [{ id: OVER_RULE, size: 15170 }],
          [makeFile(`${RULES_DIR_PREFIX}sub/${OVER_RULE}.mdc`)]
        )
      ).toEqual([]);
    });
  });

  describe("findTouchedCeilingBreaches", () => {
    test("bills a PR for a rule it actually edited", () => {
      const breaches = findTouchedCeilingBreaches(
        [{ id: OVER_RULE, size: 15170 }],
        [makeFile(rulePath(OVER_RULE))]
      );
      expect(breaches).toEqual([{ id: OVER_RULE, size: 15170 }]);
    });

    test("does NOT bill a PR for a pre-existing breach it never touched", () => {
      // The mispricing this task exists to remove: the breach belongs to
      // whoever authored it, not to the next PR through the gate.
      expect(
        findTouchedCeilingBreaches(
          [{ id: OVER_RULE, size: 15170 }],
          [makeFile(NON_RULE_FILE), makeFile(rulePath("code-style"))]
        )
      ).toEqual([]);
    });

    test("bills only the touched subset when several rules are over", () => {
      const breaches = findTouchedCeilingBreaches(
        [
          { id: OVER_RULE, size: 15170 },
          { id: OTHER_OVER_RULE, size: 15004 },
        ],
        [makeFile(rulePath(OTHER_OVER_RULE))]
      );
      expect(breaches).toEqual([{ id: OTHER_OVER_RULE, size: 15004 }]);
    });

    test("allows a rules PR when nothing is over the ceiling", () => {
      expect(findTouchedCeilingBreaches([], [makeFile(rulePath(OVER_RULE))])).toEqual([]);
    });
  });

  describe("buildPerRuleCeilingDenyMessage", () => {
    test("names the rule and its measured size", () => {
      const msg = buildPerRuleCeilingDenyMessage([{ id: OVER_RULE, size: 15170 }]);
      expect(msg).toContain(OVER_RULE);
      expect(msg).toContain("15170");
    });

    test("offers the split remedy and the same override as the aggregate check", () => {
      const msg = buildPerRuleCeilingDenyMessage([{ id: OVER_RULE, size: 15170 }]);
      expect(msg).toContain("SPLIT");
      expect(msg).toContain(OVERRIDE_ENV_VAR);
      expect(msg).toContain(JUSTIFICATION_LABEL);
    });

    test("pluralizes across multiple breaches", () => {
      const msg = buildPerRuleCeilingDenyMessage([
        { id: OVER_RULE, size: 15170 },
        { id: OTHER_OVER_RULE, size: 15004 },
      ]);
      expect(msg).toContain("rules past the");
      expect(msg).toContain(OTHER_OVER_RULE);
    });
  });
});
