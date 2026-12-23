import { safeTruncate } from "@minsky/shared/safe-truncate";

/**
 * Truncates `content` to at most `maxLength` characters, ending in "..." when
 * truncation occurred. Surrogate-pair safe via `safeTruncate`.
 */
export function truncateContent(content: string, maxLength: number): string {
  if (content.length <= maxLength) {
    return content;
  }

  return `${safeTruncate(content, maxLength - 3, "head")}...`;
}
