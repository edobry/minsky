#!/usr/bin/env bun
// Run with bun scripts/verify-staged-formatting.ts after changing lint-staged or Prettier.
// Cache loss is deterministic even when the competing unlinks happen to succeed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const root = join(import.meta.dir, "..");
const repo = mkdtempSync(join(tmpdir(), "minsky-staged-"));
const view = "sample view.tsx";
const files = {
  "sample.test.ts": { input: "export const answer=42", expected: "export const answer = 42;\n" },
  "sample.test.js": { input: "var sample=42", expected: "let sample = 42;\n" },
  [view]: { input: "export const view=<div/>", expected: "export const view = <div />;\n" },
  "data.json": { input: '{"answer":42}', expected: '{ "answer": 42 }\n' },
  "note.md": { input: "#  Heading", expected: "# Heading\n" },
};

// Never inherit GIT_DIR or GIT_INDEX_FILE from an enclosing hook.
function run(args: string[], expected = 0) {
  const result = Bun.spawnSync(args, {
    cwd: repo,
    env: {
      HOME: repo,
      PATH: [join(root, "node_modules/.bin"), process.env.PATH].join(delimiter),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.exitCode !== expected) {
    throw new Error(
      `${args.join(" ")} exited ${result.exitCode}\n${result.stdout}${result.stderr}`
    );
  }
  return result.stdout.toString();
}

try {
  run(["git", "init", "-q"]);
  for (const config of [".lintstagedrc.json", "package.json", ".prettierrc.json"]) {
    await Bun.write(join(repo, config), Bun.file(join(root, config)));
  }
  await Bun.write(
    join(repo, "eslint.config.mjs"),
    'export default [{rules: {"no-var": "error"}}];'
  );
  const cache = Bun.file(join(repo, "node_modules/.cache/prettier/.prettier-cache"));
  const check = ["bun", "run", "format:check"];
  const staged = ["lint-staged", "--no-stash"];
  await Bun.write(join(repo, view), files[view].expected);
  run(check);
  const before = await cache.text();

  for (const [name, { input }] of Object.entries(files)) {
    await Bun.write(join(repo, name), input);
  }
  run(["git", "add", "--", ...Object.keys(files)]);
  run(staged);
  if (!(await cache.exists()) || (await cache.text()) !== before) {
    throw new Error("Staged formatting removed or modified the format:check cache");
  }
  for (const [name, { expected }] of Object.entries(files)) {
    const actual = run(["git", "show", `:${name}`]);
    if (actual !== expected) {
      throw new Error(`Unexpected staged content for ${name}: ${JSON.stringify(actual)}`);
    }
  }
  run(["git", "diff", "--exit-code"]);
  run(check);

  await Bun.write(join(repo, view), files[view].input);
  run(check, 1);
  await Bun.write(join(repo, view), "export const view = <");
  run(["git", "add", "--", view]);
  run(staged, 1);
  console.log("Staged fixes, cache preservation, edit detection and syntax failure verified.");
} finally {
  rmSync(repo, { recursive: true, force: true });
}
