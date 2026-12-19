/**
 * Pre-commit check: no NEW Node.js idiom where the project uses Bun.
 *
 * Flags, on lines the commit ADDS:
 *  - a `#!/usr/bin/env node` shebang (line 1 of any file),
 *  - `npm run ` and `npx ` in source files.
 *
 * Files exempt from the `npm run` / `npx` patterns (documentation and config):
 * `*.md`, a top-level `README*`, `docs/**`, `package.json`, `*.lock`, `*.yaml`,
 * `*.yml`, `*.toml`, and the reviewer's mined benchmark corpus. Lines whose
 * trimmed start is `//`, `*` or `#` are comments and are skipped.
 *
 * Only ADDED lines are read (`git diff --cached -U0`), so a pre-existing line in
 * a file that is edited for another reason does not block. In a MERGE commit,
 * "added" means added relative to both parents: the index is also diffed
 * against `MERGE_HEAD`, and a line is reported only if both diffs add it.
 * Merging `main` into a task branch therefore does not block on a line main
 * already carries, while a line written to resolve a conflict is in neither
 * parent and is still caught. A rename is read as a delete plus an add.
 *
 * Exemption for a line whose subject IS one of these commands (a test fixture,
 * a help message naming the banned form): put `node-shim-allow: <reason>` on
 * that line, as a comment (`//` or `#`, outside any string literal). A reason
 * is required. The marker exempts only the `npm run` /
 * `npx` patterns on its own line, never the shebang. A string-literal
 * predicate was rejected because `execSync("npm run build")` is a string
 * literal too; a commit-wide override was rejected because it would also
 * exempt every real violation in the commit.
 */

import { execGitWithTimeout } from "@minsky/domain/utils/git-exec";
import { log } from "@minsky/shared/logger";
import { keepViolationsAddedVsBothParents, readMergeHead } from "./doc-task-id-detector";

export interface NodeShimViolation {
  filePath: string;
  /** 1-based line number in the new (index) version of the file. */
  line: number;
  message: string;
}

/** The marker must OPEN a comment (`//` or `#`); see {@link hasAllowMarker}. */
const ALLOW_RE = /(?:\/\/|#)\s*node-shim-allow:\s*\S/;
const NPM_RUN_RE = /npm run /; // node-shim-allow: the pattern this check matches
const NPX_RE = /\bnpx /; // node-shim-allow: the pattern this check matches
const NODE_SHEBANG = "#!/usr/bin/env node";

/** Documentation and config files are exempt from the `npm run` / `npx` patterns. */
export function isNodeShimExemptPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".md") ||
    lower.startsWith("readme") ||
    lower.startsWith("docs/") ||
    lower === "package.json" ||
    lower.endsWith(".lock") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml") ||
    lower.endsWith(".toml") ||
    // The reviewer benchmark corpus is verbatim-mined PR data that quotes these
    // idioms; it is data, not source.
    lower.startsWith("services/reviewer/eval/corpus/")
  );
}

/**
 * Pure: the line with the CONTENTS of its single-line string literals removed
 * (quotes kept), so text inside a string can never read as code or a comment.
 * A backslash escapes the next character inside a string.
 */
export function stripStringContents(line: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] ?? "";
    if (quote === null) {
      out += c;
      if (c === '"' || c === "'" || c === "`") quote = c;
    } else if (c === "\\") {
      i += 1;
    } else if (c === quote) {
      out += c;
      quote = null;
    }
  }
  return out;
}

/**
 * Pure: whether the line carries the exemption marker as an actual comment —
 * `// node-shim-allow: <reason>` or `# node-shim-allow: <reason>` outside any
 * string literal. Marker text inside the command string itself, as in
 * `execSync("npm run build node-shim-allow: x")`, does not count.
 */
export function hasAllowMarker(line: string): boolean {
  return ALLOW_RE.test(stripStringContents(line));
}

/** Pure: the violations on one added line of `filePath`. */
export function scanAddedLine(filePath: string, line: number, text: string): string[] {
  const out: string[] = [];
  const content = text.replace(/\r$/, "");
  if (line === 1 && content === NODE_SHEBANG) {
    out.push(`has '${NODE_SHEBANG}' shebang — use '#!/usr/bin/env bun' instead`);
  }
  if (isNodeShimExemptPath(filePath) || hasAllowMarker(content)) return out;
  const stripped = content.trimStart();
  if (stripped.startsWith("//") || stripped.startsWith("*") || stripped.startsWith("#")) return out;
  if (NPM_RUN_RE.test(content)) out.push("contains 'npm run' — use 'bun run' instead"); // node-shim-allow: message names the banned form
  if (NPX_RE.test(content)) out.push("contains 'npx' — use 'bunx' instead"); // node-shim-allow: message names the banned form
  return out;
}

function diffPath(header: string): string | null {
  const target = header.slice(4).trim();
  if (target === "/dev/null") return null;
  const unquoted = target.startsWith('"') && target.endsWith('"') ? target.slice(1, -1) : target;
  return unquoted.replace(/^b\//, "");
}

/** Pure: scan a zero-context unified diff for Node idioms on added lines. */
export function findAddedNodeShims(diffText: string): NodeShimViolation[] {
  const violations: NodeShimViolation[] = [];
  let currentPath: string | null = null;
  let newLine = 0;
  let inHunk = false;
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("diff --git")) {
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      currentPath = diffPath(raw);
      continue;
    }
    if (!inHunk && raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (raw.startsWith("+")) {
      if (currentPath !== null) {
        for (const message of scanAddedLine(currentPath, newLine, raw.slice(1))) {
          violations.push({ filePath: currentPath, line: newLine, message });
        }
      }
      newLine += 1;
    } else if (inHunk && raw.startsWith(" ")) {
      // A context line: present in both versions. `-U0` emits none by default,
      // but `diff.interHunkContext` makes git join nearby hunks with context.
      newLine += 1;
    }
  }
  return violations;
}

const NODE_SHIM_DIFF_ARGS =
  "-U0 --no-color --no-renames --diff-filter=ACMR --src-prefix=a/ --dst-prefix=b/";

export interface NodeShimCheckResult {
  success: boolean;
  message: string;
  exitCode: number;
}

/** Pre-commit runner: blocks on a Node idiom the staged change adds. */
export async function runNodeShimCheck(projectRoot: string): Promise<NodeShimCheckResult> {
  log.cli("🚫 Checking for Node.js shims in staged lines...");
  try {
    const diff = await execGitWithTimeout("diff", `diff --cached ${NODE_SHIM_DIFF_ARGS}`, {
      workdir: projectRoot,
      timeout: 15000,
    });
    let violations = findAddedNodeShims(diff.stdout.toString());
    const mergeHead = violations.length > 0 ? await readMergeHead(projectRoot) : null;
    if (mergeHead) {
      const vsMergeHead = await execGitWithTimeout(
        "diff",
        `diff --cached ${mergeHead} ${NODE_SHIM_DIFF_ARGS}`,
        { workdir: projectRoot, timeout: 15000 }
      );
      violations = keepViolationsAddedVsBothParents(
        violations,
        findAddedNodeShims(vsMergeHead.stdout.toString())
      );
    }
    if (violations.length === 0) {
      log.cli("✅ No Node.js shims in staged lines.");
      return { success: true, message: "Node shim check passed", exitCode: 0 };
    }

    log.cli("❌ Node.js shims detected in staged lines! Commit blocked.");
    log.cli("");
    for (const v of violations) log.cli(`   🚫 ${v.filePath}:${v.line}: ${v.message}`);
    log.cli("");
    log.cli("💡 Replace Node.js idioms with Bun equivalents:");
    log.cli("   • Shebang:  #!/usr/bin/env node  →  #!/usr/bin/env bun");
    log.cli("   • Runner:   npm run <script>     →  bun run <script>"); // node-shim-allow: help text names the banned form
    log.cli("   • Executor: npx <pkg>            →  bunx <pkg>"); // node-shim-allow: help text names the banned form
    log.cli(
      "   • A line whose subject IS the command (a fixture): add 'node-shim-allow: <reason>'"
    );
    log.cli("📖 See bun_over_node.mdc for details.");
    return {
      success: false,
      message: `Node.js shims found in ${violations.length} location(s)`,
      exitCode: 1,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    log.error(`❌ Node shim check failed: ${errorMsg}`);
    return { success: false, message: `Node shim check failed: ${errorMsg}`, exitCode: 1 };
  }
}
