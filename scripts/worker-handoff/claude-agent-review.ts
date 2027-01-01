import { isAbsolute, normalize } from "node:path";

// A reviewer with only a task ID is a whole-PR reviewer. A real section assignment
// needs the exact path supplied independently by the owner, never a guessed diff.
export function checkReviewInput(role: string, prompt: string, reviewDiff?: string) {
  if (role !== "reviewer") return reviewDiff === undefined;
  if (
    !reviewDiff ||
    !isAbsolute(reviewDiff) ||
    reviewDiff !== normalize(reviewDiff) ||
    reviewDiff === "/" ||
    reviewDiff.trim() !== reviewDiff ||
    reviewDiff.includes("\0") ||
    /[\r\n]/.test(reviewDiff)
  )
    return false;
  let offset = prompt.indexOf(reviewDiff);
  while (offset >= 0) {
    const previous = prompt[offset - 1] ?? " ";
    const next = prompt[offset + reviewDiff.length] ?? " ";
    if (/[\s"'(`]/.test(previous) && /[\s"'(),:`]/.test(next)) return true;
    offset = prompt.indexOf(reviewDiff, offset + 1);
  }
  return false;
}

// Match the named publication routes before they run. Never grant a tool on a match.
export const submission =
  /^(?:mcp__[^ ]+__)?(?:session_update|session_pr_(?:review_(?:submit|dismiss|thread_resolve)|create|edit|approve|check_run_submit|close|merge)|session_commit|git_push|git_commit|merge_pull_request|create_pull_request|pull_request_review_write|add_comment_to_pending_review|create_pull_request_review|submit_pending_pull_request_review|add_issue_comment)$/;

// Live hooks report fully qualified tools. Receipts use the same names without the Minsky prefix.
const readyAction = /^(?:session_update|session_commit|git_push|session_pr_create)$/;
export function readyPublication(tool: string) {
  return tool.startsWith("mcp__minsky__") && readyAction.test(tool.slice("mcp__minsky__".length));
}

export function outsideReadyDuty(tool: string) {
  return submission.test(tool) && !readyAction.test(tool) && !readyPublication(tool);
}

export const findingsMatcher = `^(?:Agent|Task|${submission.source})$`;
