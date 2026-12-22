// Loaded only in the isolated merge guard processes. A PATH shim would lose to
// execWithPath's Homebrew prefix. Keep real git and intercept all forge/CLI calls.
import * as hooks from "../../.minsky/hooks/types";

const pr = {
  number: 1234,
  title: "Fixture",
  body: "post-merge config",
  headSha: "abc1234",
  baseBranch: "main",
};

const execWithPath: typeof hooks.execWithPath = (cmd, options) => {
  if (cmd[0] === "git") return hooks.execWithPath(cmd, options);
  const success = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const head = cmd.indexOf("--head");
  if (
    cmd[0] === "gh" &&
    cmd[1] === "pr" &&
    cmd[2] === "list" &&
    head >= 0 &&
    cmd[head + 1] === "codex/mt-5717-reviewer-polling"
  )
    return success(pr);
  const endpoint = `repos/example/fixture/pulls/${pr.number}`;
  if (cmd.includes(`${endpoint}/reviews`)) return success([]);
  if (cmd.includes(`${endpoint}/files`))
    return success([
      { filename: "src/fixture.test.ts", status: "added" },
      { filename: "src/fixture.ts", status: "modified" },
    ]);
  return { exitCode: 1, stdout: "", stderr: "Unexpected fixture request" };
};

Bun.plugin({
  name: "merge-gate-forge",
  setup(build) {
    build.onResolve({ filter: /^\.\/types$/ }, () => ({ path: "types", namespace: "fixture" }));
    build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
      exports: { ...hooks, execWithPath },
      loader: "object",
    }));
  },
});
