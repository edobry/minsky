/**
 * Tests for PR validation utilities
 */

import { describe, test, expect } from "bun:test";
import {
  validatePrContent,
  isDuplicateContent,
  sanitizePrBody,
  preparePrContent,
} from "./pr-validation";
import { TEST_ENTITIES, UI_TEST_PATTERNS } from "../../../../src/utils/test-utils/test-constants";

describe("PR Validation Utilities", () => {
  describe("validatePrContent", () => {
    test("should validate normal PR content without issues", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const body = "## Summary\n\nThis PR fixes the issue where titles are duplicated.";

      const result = validatePrContent(title, body);

      expect(result.isValid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.sanitizedBody).toBe(body);
    });

    test("should detect and error on title duplication in body", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const duplicatedBody =
        "feat(#285): Fix session PR title duplication bug\n\n## Summary\n\nThis PR fixes the issue.";

      const result = validatePrContent(title, duplicatedBody);

      expect(result.isValid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.sanitizedBody).toBe(UI_TEST_PATTERNS.PR_SUMMARY);
    });

    test("should reject empty title", () => {
      const result = validatePrContent("", "Some body content");

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain("PR title cannot be empty");
    });

    test("should handle empty body gracefully", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;

      const result = validatePrContent(title, "");

      expect(result.isValid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.sanitizedBody).toBe("");
    });
  });

  describe("isDuplicateContent", () => {
    test("should detect identical content", () => {
      const content1 = TEST_ENTITIES.TASK_TITLE_285;
      const content2 = TEST_ENTITIES.TASK_TITLE_285;

      expect(isDuplicateContent(content1, content2)).toBe(true);
    });

    test("should detect content with different whitespace", () => {
      const content1 = TEST_ENTITIES.TASK_TITLE_285;
      const content2 = "  feat(#285):   Fix session   PR title duplication bug  ";

      expect(isDuplicateContent(content1, content2)).toBe(true);
    });

    test("should detect content with different case", () => {
      const content1 = TEST_ENTITIES.TASK_TITLE_285;
      const content2 = "FEAT(#285): FIX SESSION PR TITLE DUPLICATION BUG";

      expect(isDuplicateContent(content1, content2)).toBe(true);
    });

    test("should not match different content", () => {
      const content1 = TEST_ENTITIES.TASK_TITLE_285;
      const content2 = "feat(#286): Different issue";

      expect(isDuplicateContent(content1, content2)).toBe(false);
    });

    // BUG REPRODUCTION: Issue from PR #108 - title duplication not detected
    // Generated title: "feat(md#439): Implement minsky backend with database storage"
    // Body first line: "# feat(#439): Implement minsky backend with database storage"
    test("should detect title duplication with markdown header and different task ID formats", () => {
      const generatedTitle = "feat(md#439): Implement minsky backend with database storage";
      const bodyFirstLine = "# feat(#439): Implement minsky backend with database storage";

      expect(isDuplicateContent(generatedTitle, bodyFirstLine)).toBe(true);
    });

    test("should detect duplication with multiple markdown header levels", () => {
      const title = "feat(md#123): Some feature";
      const headers = [
        "# feat(#123): Some feature",
        "## feat(#123): Some feature",
        "### feat(#123): Some feature",
      ];

      headers.forEach((header) => {
        expect(isDuplicateContent(title, header)).toBe(true);
      });
    });

    test("should detect duplication with task-md- format", () => {
      const title1 = "feat(task-md-456): Another feature";
      const title2 = "feat(#456): Another feature";

      expect(isDuplicateContent(title1, title2)).toBe(true);
    });

    test("should handle empty strings", () => {
      expect(isDuplicateContent("", "")).toBe(false);
      expect(isDuplicateContent("content", "")).toBe(false);
      expect(isDuplicateContent("", "content")).toBe(false);
    });
  });

  describe("sanitizePrBody", () => {
    test("should remove lines that duplicate the title", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const body =
        "feat(#285): Fix session PR title duplication bug\n\n## Summary\n\nThis PR fixes the issue.\n\nfeat(#285): Fix session PR title duplication bug\n\n## Changes\n\n- Fixed parsing";

      const result = sanitizePrBody(title, body);

      // Empty lines remain where duplicate titles were removed
      expect(result).toBe(
        "## Summary\n\nThis PR fixes the issue.\n\n\n## Changes\n\n- Fixed parsing"
      );
    });

    test("should preserve non-duplicate content", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const body = "## Summary\n\nThis PR fixes the issue.\n\n## Changes\n\n- Fixed parsing";

      const result = sanitizePrBody(title, body);

      expect(result).toBe(body);
    });

    test("should handle empty body", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const body = "";

      const result = sanitizePrBody(title, body);

      expect(result).toBe("");
    });
  });

  describe("preparePrContent", () => {
    test("should prepare normal content without changes", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const body = UI_TEST_PATTERNS.PR_SUMMARY;

      const result = preparePrContent(title, body);

      expect(result.title).toBe(title);
      expect(result.body).toBe(body);
      expect(result.warnings).toEqual([]);
    });

    // INTEGRATION TEST: Reproduce the exact PR #108 scenario
    test("should catch and fix the exact scenario from PR #108", () => {
      const title = "feat(md#439): Implement minsky backend with database storage";
      const body = `# feat(#439): Implement minsky backend with database storage

## Summary

This PR implements the complete minsky backend with database storage functionality.

## Changes

### Added

- **MinskyTaskBackend implementation** with full database integration`;

      const result = preparePrContent(title, body);

      // Should detect the duplication and sanitize it
      expect(result.title).toBe(title);
      expect(result.body).not.toContain("# feat(#439): Implement minsky backend");
      expect(result.body).toContain("## Summary"); // Rest of content preserved
      expect(result.warnings).toHaveLength(2); // The warning, then the removed line
      expect(result.warnings[0]).toContain("Removed duplicate title content");
    });

    test("should sanitize content with duplication and provide warnings", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;
      const body =
        "feat(#285): Fix session PR title duplication bug\n\n## Summary\n\nThis PR fixes the issue.";

      const result = preparePrContent(title, body);

      expect(result.title).toBe(title);
      expect(result.body).toBe(UI_TEST_PATTERNS.PR_SUMMARY);
      expect(result.warnings).toContain("Removed duplicate title content from PR body");
    });

    test("should throw error for empty title", () => {
      expect(() => preparePrContent("", "Some body")).toThrow(
        "PR title is required and cannot be empty"
      );
      expect(() => preparePrContent(undefined, "Some body")).toThrow(
        "PR title is required and cannot be empty"
      );
    });

    test("should handle undefined body", () => {
      const title = TEST_ENTITIES.TASK_TITLE_285;

      const result = preparePrContent(title, undefined);

      expect(result.title).toBe(title);
      expect(result.body).toBe("");
      expect(result.warnings).toEqual([]);
    });
  });

  describe("lines that are not copies of the title (mt#4747)", () => {
    const TITLE = "fix(mt#4747): Keep label lines in PR text";

    const KEPT_LINES = [
      "pass:",
      "Before:",
      "After:",
      "Negative control:",
      "Negative control: reverted the fix and the test failed",
      "Note: keep this",
      "PR text",
      "label",
      "##",
      `This change does what "${TITLE}" says, and nothing else.`,
      "Keep label lines in PR text, and explain why.",
    ];

    test.each(KEPT_LINES)("keeps the body line %p", (line) => {
      const body = `## Summary\n\n${line}\n\nEvidence follows.`;

      expect(sanitizePrBody(TITLE, body)).toBe(body);
    });

    test.each(KEPT_LINES)("does not report %p as a repeated title on the first line", (line) => {
      const body = `${line}\nEvidence follows.`;

      expect(sanitizePrBody(TITLE, body)).toBe(body);
      expect(preparePrContent(TITLE, body).warnings).toEqual([]);
    });

    test.each(["pass:", "Before:", "##", "fix:"])(
      "isDuplicateContent is false when %p normalizes to nothing",
      (line) => {
        expect(isDuplicateContent(line, TITLE)).toBe(false);
        expect(isDuplicateContent(TITLE, line)).toBe(false);
        expect(validatePrContent(TITLE, `${line}\nEvidence follows.`).isValid).toBe(true);
      }
    );

    test("keeps YAML keys in a code block", () => {
      const body = "```yaml\non:\n  push:\njobs:\n  test:\n```";

      expect(sanitizePrBody(TITLE, body)).toBe(body);
    });

    test.each([
      ["a backtick fence", `\`\`\`\n${TITLE}\n\`\`\``],
      ["a tilde fence", `~~~text\n${TITLE}\n~~~`],
      ["a longer fence holding a shorter one", `\`\`\`\`\n\`\`\`\n${TITLE}\n\`\`\`\n\`\`\`\``],
      ["a fence indented in a list", `- item\n\n  \`\`\`\n  ${TITLE}\n  \`\`\``],
      ["an unclosed fence", `\`\`\`\n${TITLE}`],
      ["an indented code block", `Log:\n\n    ${TITLE}`],
    ])("keeps a copy of the title inside %s", (_name, body) => {
      expect(sanitizePrBody(TITLE, body)).toBe(body);
    });

    test.each([
      ["a marker indented by four spaces", `\`\`\`\n    \`\`\`\n${TITLE}\n\`\`\``],
      ["a closed code block", `\`\`\`\ncode\n\`\`\`\n# ${TITLE}\nText`],
      ["a pre element", `<PRE>\n${TITLE}\n</PRE>`],
    ])("keeps a copy of the title that follows %s", (_name, body) => {
      expect(sanitizePrBody(TITLE, body)).toBe(body);
    });

    test("removes a copy of the title that precedes a code block", () => {
      const body = `# ${TITLE}\n\`\`\`\ncode\n\`\`\``;

      expect(sanitizePrBody(TITLE, body)).toBe("```\ncode\n```");
    });

    test("returns the body as given when it removes nothing", () => {
      expect(sanitizePrBody(TITLE, "\nText\n")).toBe("\nText\n");
    });

    test.each([
      "Keep label lines in PR text",
      "### KEEP LABEL LINES IN PR TEXT",
      "# fix(#4747): Keep label lines in PR text",
      "fix:   Keep label  lines in PR text",
    ])("removes the title copy %p", (copy) => {
      expect(sanitizePrBody(TITLE, `${copy}\nText`)).toBe("Text");
    });

    test("names each removed line in the warnings", () => {
      const body = `# ${TITLE}\nText\nKeep label lines in PR text`;

      const { warnings } = preparePrContent(TITLE, body);

      expect(warnings).toEqual([
        "Removed duplicate title content from PR body",
        `Removed body line 1: "# ${TITLE}"`,
        'Removed body line 3: "Keep label lines in PR text"',
      ]);
    });

    test("does not warn when only surrounding whitespace is trimmed", () => {
      expect(preparePrContent(TITLE, "Text\n").warnings).toEqual([]);
    });
  });
});
