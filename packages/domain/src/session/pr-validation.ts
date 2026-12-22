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

// Anything that can open a code block. The text is not parsed any further: a
// repeated title left in place is harmless, and a deleted line is lost.
const CODE_BLOCK_MARKER = /```|~~~|<pre/i;
// Four spaces or a tab make an indented code block.
const INDENTED_LINE = /^(?: {4}|\t)/;

/**
 * Removes the lines that are a copy of the title, and reports which ones.
 *
 * This deletes the author's text, so it matches on equality only. The substring
 * match in isDuplicateContent is for callers that report a problem. When in
 * doubt a line is kept: nothing is removed from the first code block marker to
 * the end, nor from an indented line (mt#4747). With nothing to remove, the body
 * comes back exactly as it was given.
 */
function removeTitleCopies(
  title: string,
  body: string
): { body: string; removed: Array<{ lineNumber: number; text: string }> } {
  const removed: Array<{ lineNumber: number; text: string }> = [];
  if (!body.trim()) return { body, removed };

  const normalizedTitle = normalizeTitleText(title);
  const lines = body.split("\n");
  const markerAt = lines.findIndex((line) => CODE_BLOCK_MARKER.test(line));
  const searchEnd = markerAt === -1 ? lines.length : markerAt;

  const keptLines = lines.filter((line, i) => {
    const isCopy =
      i < searchEnd &&
      !INDENTED_LINE.test(line) &&
      !!normalizedTitle &&
      normalizeTitleText(line) === normalizedTitle;
    if (isCopy) removed.push({ lineNumber: i + 1, text: line.trim() });
    return !isCopy;
  });

  return { body: removed.length > 0 ? keptLines.join("\n").trim() : body, removed };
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
