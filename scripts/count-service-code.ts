#!/usr/bin/env bun
/**
 * Counts our own code for running services: production lines and test lines apart.
 *
 *   bun scripts/count-service-code.ts                  count the working files
 *   bun scripts/count-service-code.ts --ref <commit>   count a commit, without checking it out
 *   bun scripts/count-service-code.ts --parts          also print one line per part
 *
 * Counted: the program files (see LANGUAGES) under cockpit-tray/ and deploy/minikube/.
 * Not counted: documents, configuration, lockfiles, markup, Dockerfiles and compose files.
 * A line is what `wc -l` counts, comments and blank lines included.
 *
 * Test lines are: test files, rehearsals and their stand-ins, the smoke and verify scripts,
 * and the `#[cfg(test)]` items inside Rust files.
 */

export const FOLDERS = ["cockpit-tray", "deploy/minikube"] as const;

const LANGUAGES: Record<string, string> = {
  rs: "Rust",
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  py: "Python",
  sql: "SQL",
  sh: "shell",
};

export interface Count {
  production: number;
  test: number;
}

export interface FileCount extends Count {
  path: string;
  language: string;
}

export function languageOf(path: string): string | undefined {
  return LANGUAGES[path.slice(path.lastIndexOf(".") + 1)];
}

/** True when every line of the file is test code, by its path alone. */
export function isTestFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    /(^|\/)tests?\//.test(path) ||
    /\.(test|spec)\.[a-z]+$/.test(name) ||
    /_tests?\.(rs|py)$/.test(name) ||
    /^test_.*\.py$/.test(name) ||
    /-(rehearsal|standin)\.ts$/.test(name) ||
    /^smoke-.*\.(sh|py|ts)$/.test(name) ||
    /-smoke\.(sh|py|ts)$/.test(name) ||
    // Only the shell ones: a verify-*.ts or .py can be a tool that runs in service.
    /^verify-.*\.sh$/.test(name)
  );
}

/** Rust source with comments and literals blanked, so braces can be matched. Newlines stay. */
function maskRust(source: string): string {
  // Comments, raw strings, strings and char literals. A lifetime ('a) matches none of these.
  const literal =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\bb?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.[^\n']*|[^\\\n'])'/g;
  return source.replace(literal, (text) => text.replace(/[^\n]/g, " "));
}

/** Index just past the item that starts at `from`: its closing brace, or its `;` or `,`. */
function itemEnd(mask: string, from: number): number {
  const rest = mask.slice(from);
  // A field or a match arm ends at a comma; a declaration may hold commas in its generics.
  const declaration =
    /^\s*(#\[[^\]]*\]\s*)*(pub(\([^)]*\))?\s+)?(async\s+|unsafe\s+)*(fn|mod|impl|use|struct|enum|const|static|type|trait|let|macro_rules)\b/;
  const commaEnds = !declaration.test(rest);
  let nested = 0;
  let braces = 0;
  for (let i = from; i < mask.length; i++) {
    const c = mask[i];
    if (c === "(" || c === "[") nested++;
    else if (c === ")" || c === "]") nested--;
    else if (c === "{") braces++;
    else if (c === "}") {
      braces--;
      if (braces <= 0) return i + 1;
    } else if (nested === 0 && braces === 0 && (c === ";" || (c === "," && commaEnds))) {
      return i + 1;
    }
  }
  return mask.length;
}

/** The arguments of a cfg predicate list, split at the commas that are not inside parentheses. */
function topLevelArguments(list: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      found.push(list.slice(from, i));
      from = i + 1;
    }
  }
  return [...found, list.slice(from)];
}

/** True when the item is compiled for tests only. Nothing under `not` or `any` counts. */
function requiresTest(predicate: string): boolean {
  const trimmed = predicate.trim();
  if (trimmed === "test") return true;
  const all = /^all\s*\(([\s\S]*)\)$/.exec(trimmed);
  return all ? topLevelArguments(all[1] ?? "").some(requiresTest) : false;
}

/** Number of lines that belong to `#[cfg(test)]` items in a Rust file. */
export function rustTestLines(source: string): number {
  const mask = maskRust(source);
  const attribute = /#(!?)\[cfg\(([^\]]*)\)\s*\]/g;
  const lineAt = (index: number) => mask.slice(0, index).split("\n").length;
  const lines = new Set<number>();
  for (const match of mask.matchAll(attribute)) {
    if (!requiresTest(match[2] ?? "")) continue;
    // `#![cfg(test)]` covers the whole file.
    if (match[1]) return countLines(source);
    const start = match.index ?? 0;
    const end = itemEnd(mask, start + match[0].length);
    for (let line = lineAt(start); line <= lineAt(end - 1); line++) lines.add(line);
  }
  return lines.size;
}

/** Lines as `wc -l` counts them. */
export function countLines(source: string): number {
  return source.split("\n").length - 1;
}

export function countFile(path: string, source: string): FileCount {
  const total = countLines(source);
  const language = languageOf(path) ?? "other";
  let test = 0;
  if (isTestFile(path)) test = total;
  else if (language === "Rust") test = rustTestLines(source);
  return { path, language, production: total - test, test };
}

const withoutExtension = (path: string) => path.replace(/\.[a-z]+$/, "");

/**
 * A part is a file together with its tests: `backup.ts` and `backup.test.ts` are one.
 * A test file with no such file beside it is a part under its own full name.
 */
export function partOf(path: string, paths: string[]): string {
  const stem = withoutExtension(path)
    .replace(/(\.(test|spec)|_tests?)$/, "")
    .replace(/\/test_([^/]+)$/, "/$1");
  if (stem === withoutExtension(path)) return stem;
  return paths.some((other) => !isTestFile(other) && withoutExtension(other) === stem)
    ? stem
    : path;
}

export function sumBy(files: FileCount[], key: (file: FileCount) => string): Map<string, Count> {
  const sums = new Map<string, Count>();
  for (const file of files) {
    const sum = sums.get(key(file)) ?? { production: 0, test: 0 };
    sum.production += file.production;
    sum.test += file.test;
    sums.set(key(file), sum);
  }
  return new Map([...sums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function folderOf(path: string): string {
  return FOLDERS.find((folder) => path.startsWith(`${folder}/`)) ?? "other";
}

function row(name: string, count: Count): string {
  const cell = (n: number) => String(n).padStart(11);
  return `${name.padEnd(56)}${cell(count.production)}${cell(count.test)}`;
}

export function report(files: FileCount[], label: string, parts: boolean): string {
  const header = `${"".padEnd(56)}${"production".padStart(11)}${"tests".padStart(11)}`;
  const out = [`Our own code for running services, ${label}`, "", header];
  const total: Count = { production: 0, test: 0 };
  for (const [folder, sum] of sumBy(files, (f) => folderOf(f.path))) {
    out.push(row(`${folder}/`, sum));
    const inFolder = files.filter((f) => folderOf(f.path) === folder);
    for (const [language, part] of sumBy(inFolder, (f) => f.language)) {
      out.push(row(`  ${language}`, part));
    }
    total.production += sum.production;
    total.test += sum.test;
  }
  out.push(row("total", total));
  if (parts) {
    out.push("", "Parts", header);
    const paths = files.map((f) => f.path);
    for (const [name, sum] of sumBy(files, (f) => partOf(f.path, paths))) out.push(row(name, sum));
  }
  return out.join("\n");
}

export interface Sources {
  git(cwd: string, args: string[]): string;
  /** The text of a working file, or undefined when it does not exist. */
  readFile(path: string): Promise<string | undefined>;
}

const sources: Sources = {
  git(cwd, args) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr).trim()}`);
    }
    return result.stdout.toString();
  },
  async readFile(path) {
    const file = Bun.file(path);
    return (await file.exists()) ? file.text() : undefined;
  },
};

/** Counts a commit, or the working files (tracked and new, ignored ones left out). */
async function collect(root: string, commit: string | undefined, from: Sources) {
  const list = commit
    ? ["ls-tree", "-r", "--name-only", "-z", commit, "--", ...FOLDERS]
    : ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...FOLDERS];
  // Only program files are ever opened.
  const paths = [...new Set(from.git(root, list).split("\0"))].filter((p) => p && languageOf(p));
  const files: FileCount[] = [];
  for (const path of paths.sort()) {
    const text = commit
      ? from.git(root, ["show", `${commit}:${path}`])
      : await from.readFile(`${root}/${path}`);
    // A tracked file that was deleted in the working tree has no lines.
    if (text !== undefined) files.push(countFile(path, text));
  }
  return files;
}

/** The report for the given command-line arguments, for the repository that holds `fromDir`. */
export async function run(args: string[], fromDir: string, from: Sources = sources) {
  let ref: string | undefined;
  let parts = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--parts") parts = true;
    else if (args[i] === "--ref" && args[i + 1]) ref = args[++i];
    else throw new Error("usage: count-service-code.ts [--ref <commit>] [--parts]");
  }
  const root = from.git(fromDir, ["rev-parse", "--show-toplevel"]).trim();
  const commit = ref
    ? from.git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim()
    : undefined;
  const label = commit ? `commit ${commit}` : "working files";
  return report(await collect(root, commit, from), label, parts);
}

if (import.meta.main) {
  process.stdout.write(`${await run(process.argv.slice(2), import.meta.dir)}\n`);
}
