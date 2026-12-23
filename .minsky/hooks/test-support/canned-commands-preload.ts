/**
 * Preload for tests that run a hook as its own process (`bun --preload <this> <hook>`).
 *
 * Every command that the hook would start gets a canned answer, so nothing leaves the machine:
 * no `gh` call, no `minsky events emit` for a refusal. The answers describe one pull request that
 * every merge gate refuses: it has no review, a new test file without evidence, a deploy file
 * without a verification section, a grown rule file and a step outside the pull request.
 *
 * It replaces `Bun.spawnSync` and `Bun.spawn` in the child process only. The gates call `gh`
 * through a shared helper that puts Homebrew's directory first in PATH, so a fake `gh` on PATH
 * would lose to the real one.
 */

const PR = {
  number: 4242,
  title: "feat: made-up pull request",
  body: "## Summary\n\nAfter the merge, run the post-merge config step by hand.",
  headSha: "a".repeat(40),
  baseBranch: "main",
};

const PR_FILES = [
  { filename: "src/made-up.test.ts", status: "added" },
  { filename: "services/reviewer/src/server.ts", status: "modified" },
  { filename: ".minsky/rules/code-style.mdc", status: "modified" },
];

const GROWN_FILE_BYTES = 90_000;
const FORMER_FILE_BYTES = 10_000;

function answer(cmd: readonly string[]): string | null {
  const line = cmd.join(" ");
  if (/git remote get-url origin$/.test(line)) return "https://github.com/example/made-up.git";
  if (/^gh pr (view|list) /.test(line)) return JSON.stringify(PR);
  if (/^gh api \S+\/pulls\/4242\/files /.test(line)) return JSON.stringify(PR_FILES);
  if (/^gh api \S+\/pulls\/4242\/reviews$/.test(line)) return "[]";
  if (/^gh api \S+\/compare\//.test(line)) return "b".repeat(40);
  if (/^gh api \S+\/contents\/\S+\?ref=a+ /.test(line)) return String(GROWN_FILE_BYTES);
  if (/^gh api \S+\/contents\/\S+\?ref=b+ /.test(line)) return String(FORMER_FILE_BYTES);
  if (/ compile --check /.test(line)) return JSON.stringify({ perRuleViolations: [] });
  return null;
}

Object.assign(Bun, {
  spawnSync: (cmd: string[]) => {
    const stdout = answer(cmd);
    return {
      exitCode: stdout === null ? 1 : 0,
      stdout: Buffer.from(stdout ?? ""),
      stderr: Buffer.from(stdout === null ? "no canned answer" : ""),
    };
  },
  spawn: () => ({ unref: () => {} }),
});
