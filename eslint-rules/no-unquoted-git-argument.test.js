/**
 * @fileoverview Tests for no-unquoted-git-argument (mt#6348). The invalid cases are lines
 * this repository had, shortened.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-unquoted-git-argument.js";
import { RuleTester } from "eslint";
import * as tsParser from "@typescript-eslint/parser";

const tester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 2022, sourceType: "module" },
});

const inFunction = (body) => `async function f(deps, dir, branch, files, options) { ${body} }`;
const reports = (...values) => values.map((value) => ({ messageId: "unquoted", data: { value } }));

tester.run("no-unquoted-git-argument", rule, {
  valid: [
    // The quotes around the format are closed before the value.
    { code: inFunction('await exec(`git log --format="%H" ${safeShellQuote(branch)}`);') },
    {
      code: inFunction(
        "await deps.execInRepository(dir, `git checkout ${safeShellQuote(branch)}`);"
      ),
    },
    {
      code: inFunction("await deps.execAsync(`git log ${safeShellQuote(`origin/${branch}`)} --`);"),
    },
    {
      code: inFunction(
        "const q = safeShellQuote(dir); await exec(`git -C ${q} status`, { timeout: 1 });"
      ),
    },
    {
      code: inFunction(
        "const flag = dir ? `--reference ${safeShellQuote(dir)} ` : ''; await deps.execAsync(`git clone ${flag}x`);"
      ),
    },
    {
      code: inFunction(
        "const q = files.map(safeShellQuote).join(' '); await deps.execAsync(`git add -- ${q}`);"
      ),
    },
    {
      code: inFunction(
        "const q = files.map((file) => safeShellQuote(file)).join(' '); await deps.execAsync(`git add ${q}`);"
      ),
    },
    // Not a git command, and not run.
    { code: inFunction("await deps.execAsync(`ls ${dir}`);") },
    { code: inFunction("log.debug(`git checkout ${branch}`);") },
    { code: inFunction("const match = PATTERN.exec(`${branch}`);") },
  ],
  invalid: [
    // Inside quotes the value's own quotes are ordinary characters.
    {
      code: inFunction('await deps.execAsync(`git checkout "${safeShellQuote(branch)}"`);'),
      errors: [{ messageId: "insideQuotes" }],
    },
    {
      code: inFunction(
        "const q = safeShellQuote(branch); await deps.execAsync(`git commit -m 'on ${q}'`);"
      ),
      errors: [{ messageId: "insideQuotes" }],
    },
    {
      code: inFunction("await deps.execGit('push', `push origin ${branch}`, {});"),
      errors: reports("branch"),
    },
    {
      code: inFunction("await runGitCommandWithLockHandling(`git -C ${dir} stash pop`, deps);"),
      errors: reports("dir"),
    },
    {
      code: inFunction("await deps.execInRepository(dir, `git checkout ${branch}`);"),
      errors: reports("branch"),
    },
    {
      code: inFunction(
        "await gitService.execInRepository(dir, `git pull origin ${options.base}`);"
      ),
      errors: reports("options.base"),
    },
    // Quoting one side of a range leaves the other.
    {
      code: inFunction("await deps.execAsync(`git log ${safeShellQuote(dir)}..${branch}`);"),
      errors: reports("branch"),
    },
    // Double quotes do not stop $(...), and execGitWithTimeout adds the `git`.
    {
      code: inFunction('await execGitWithTimeout("rm", `rm "${branch}"`, { workdir: dir });'),
      errors: reports("branch"),
    },
    {
      code: inFunction(
        "const command = dir ? `fetch ${dir}` : `fetch ${branch}`; await execGitWithTimeout('fetch', command);"
      ),
      errors: reports("dir", "branch"),
    },
    {
      code: inFunction("const cmd = `git clone ${dir}`; await deps.execAsync(cmd);"),
      errors: reports("dir"),
    },
    {
      code: inFunction("const repo = `git -C ${dir}`; await exec(`${repo} worktree prune`);"),
      errors: reports("repo"),
    },
    {
      code: inFunction("execSync(`git init -b ${options.branch}`);"),
      errors: reports("options.branch"),
    },
  ],
});
