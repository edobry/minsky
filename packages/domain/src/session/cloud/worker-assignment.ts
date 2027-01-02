/** The first message of work to a Claude cloud worker. */

export interface WorkerAssignment {
  taskId: string;
  title: string;
  /** What the caller adds. */
  instructions?: string;
}

export function writeWorkerAssignment({ taskId, title, instructions }: WorkerAssignment): string {
  const branch = `claude/${taskId.replace("#", "-")}`;
  const type = "<type>";
  const paragraphs = [
    `You are the implementer of the Minsky task ${taskId}, ${title}. You work alone on this ` +
      "cloud machine. Nobody answers questions here: where a step needs someone else, write it " +
      "into your report and stop.",
    "Call Minsky's tools with `bun scripts/cloud-workspace/minsky.ts <tool> '<json>'`. " +
      "`--list` shows the tools, and `--args-file <path>` takes the arguments from a file.",
    `Read the whole task with tasks_spec_get, {"taskId":"${taskId}"}, and look for memories ` +
      "with memory_search.",
    `Git: start from the newest main, on the branch \`${branch}\`. Minsky's guard ` +
      "`block-git-gh-cli` refuses some Git commands and names tools that act on the Mac. For a " +
      "Git command that it refuses, and for nothing else, put " +
      "`MINSKY_HOOK_OVERRIDE=block-git-gh-cli` before that one command. It is logged.",
    "Work test first. Run the affected tests, the type check and the linter as the repository's " +
      "rules name them.",
    "Commit and push with the ordinary hooks. A commit message is " +
      `\`${type}(${taskId}): <what>\` and ends with ` +
      "`Co-Authored-By: Claude <noreply@anthropic.com>`.",
    `Then call session_update with {"task":"${taskId}","branch":"${branch}"}, and after it ` +
      "session_pr_create with `task`, `type` (feat, fix, docs, refactor, test or chore), " +
      "`title` (no prefix, no number, at most 80 characters) and " +
      "`body`: Summary, Key changes, Testing with an `Execution evidence` part, " +
      "`Deploy verification:` where a deploy file changed, and the line " +
      "`🤖 Generated with [Claude Code](https://claude.com/claude-code)`.",
    "In every case, also when you stop early, end with a report in the task: a section " +
      "`## Worker report, <UTC time>` of at most 15 lines. Add it with tasks_spec_patch, whose " +
      "`content` is the line `// ... existing code ...` followed by your section.",
    "Do not merge, touch no other branch, print no secret, and switch off or skip no hook, " +
      "test or check.",
    ...(instructions?.trim() ? [`From the caller:\n\n${instructions.trim()}`] : []),
  ];
  return paragraphs.join("\n\n");
}
