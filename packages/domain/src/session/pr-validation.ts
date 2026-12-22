/**
 * PR Title/Body Validation Utilities
 * Prevents title duplication patterns in session PR workflow
 */

import { log } from "@minsky/shared/logger";

/**
 * Validates PR title and body to prevent duplication patterns
 */
export function validatePrContent(
  title: string,
  body?: string
): {
  isValid: boolean;
  errors: string[];
  sanitizedBody?: string;
} {
  const errors: string[] = [];
  let sanitizedBody = body;

  if (!title.trim()) {
    errors.push("PR title cannot be empty");
    return { isValid: false, errors };
  }

  // Check if body starts with the title (duplication pattern)
  if (body && body.trim()) {
    const bodyLines = body.trim().split("\n");
    const firstBodyLine = bodyLines[0]?.trim();

    if (firstBodyLine && isDuplicateContent(title.trim(), firstBodyLine)) {
      // Remove the duplicated title from body and mark as validation error
      sanitizedBody = bodyLines.slice(1).join("\n").trim();
      const message = `PR body must not repeat the title as the first line`;
      errors.push(message);
      log.warn("Detected duplicate title in PR body", {
        originalTitle: title,
        duplicatedLine: firstBodyLine,
        originalBodyLength: body.length,
        sanitizedBodyLength: sanitizedBody.length,
      });
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
    sanitizedBody,
  };
}

/**
 * Strips the formatting that does not make two titles different: header marks,
 * conventional-commit prefix, task ID spelling, case and spacing.
 */
function normalizeTitleText(str: string): string {
  return (
    str
      .trim()
      .toLowerCase()
      // Remove markdown header prefixes (# ## ### etc.)
      .replace(/^#+\s*/, "")
      // Remove conventional commit prefixes (feat:, feat(scope):, etc.)
      .replace(/^[a-z]+!?\([^)]*\):\s*/i, "")
      .replace(/^[a-z]+!?:\s*/i, "")
      // Normalize task ID formats: md#123 -> #123, task-md-123 -> #123, task/md-123 -> #123
      .replace(/(?:task-)?md[#-](\d+)/g, "#$1")
      // Normalize branch-style task references: task/mt-123 -> #123, task/md-123 -> #123
      .replace(/task\/[a-z]+-(\d+)/gi, "#$1")
      // Normalize whitespace
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Checks if a string appears to be a duplicate of another string
 * with different formatting (useful for detecting various duplication patterns)
 */
export function isDuplicateContent(content1: string, content2: string): boolean {
  if (!content1 || !content2) return false;

  const norm1 = normalizeTitleText(content1);
  const norm2 = normalizeTitleText(content2);

  // A label line such as "Before:" normalizes to nothing, and every string
  // contains the empty string (mt#4747).
  if (!norm1 || !norm2) return false;

  // Check if one is a substring of the other (handles "Implement X" vs "X" cases)
  return norm1.includes(norm2) || norm2.includes(norm1);
}

/**
 * Marks the lines that belong to a fenced or indented Markdown code block. An
 * unclosed fence runs to the end of the text.
 */
function findCodeLines(lines: string[]): boolean[] {
  let openFence: string | undefined;

  return lines.map((line) => {
    const [, marker, rest = ""] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];

    if (openFence) {
      // Only a bare fence of the same character, at least as long, closes.
      if (marker?.startsWith(openFence) && !rest.trim()) openFence = undefined;
      return true;
    }

    // A backtick fence cannot carry a backtick in its info string.
    if (marker && !(marker.startsWith("`") && rest.includes("`"))) {
      openFence = marker;
      return true;
    }

    return /^(?: {4}|\t)/.test(line);
  });
}

/**
 * Removes the lines that are a copy of the title, and reports which ones.
 *
 * This deletes the author's text, so it matches on equality only. The substring
 * match in isDuplicateContent is for callers that report a problem (mt#4747).
 */
function removeTitleCopies(
  title: string,
  body: string
): { body: string; removed: Array<{ lineNumber: number; text: string }> } {
  const removed: Array<{ lineNumber: number; text: string }> = [];
  if (!body.trim()) return { body, removed };

  const normalizedTitle = normalizeTitleText(title);
  const lines = body.split("\n");
  const isCode = findCodeLines(lines);

  const keptLines = lines.filter((line, i) => {
    if (isCode[i] || !normalizedTitle || normalizeTitleText(line) !== normalizedTitle) return true;

    removed.push({ lineNumber: i + 1, text: line.trim() });
    return false;
  });

  return { body: keptLines.join("\n").trim(), removed };
}

/**
 * Sanitizes PR body to remove common duplication patterns
 */
export function sanitizePrBody(title: string, body: string): string {
  return removeTitleCopies(title, body).body;
}

/**
 * Comprehensive PR content validation and sanitization
 */
export function preparePrContent(
  title?: string,
  body?: string
): {
  title: string;
  body: string;
  warnings: string[];
} {
  const warnings: string[] = [];

  if (!title?.trim()) {
    throw new Error("PR title is required and cannot be empty");
  }

  const { body: sanitizedBody, removed } = removeTitleCopies(title, body || "");

  if (removed.length > 0) {
    warnings.push(
      "Removed duplicate title content from PR body",
      ...removed.map(({ lineNumber, text }) => `Removed body line ${lineNumber}: "${text}"`)
    );
  }

  return {
    title: title.trim(),
    body: sanitizedBody,
    warnings,
  };
}
