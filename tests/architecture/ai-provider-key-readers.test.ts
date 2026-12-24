/**
 * mt#6390: every reader of an AI provider's key goes through `resolveProviderKey`,
 * so a key supplied through `apiKeyFile` works wherever `apiKey` does.
 *
 * The search: a source file that reaches into `ai.providers` (or `aiConfig.providers`)
 * AND reads a property named `apiKey` or `api_key` anywhere is a finding, unless the
 * allow list says why. It works on the syntax tree, so comments, message strings and
 * type declarations do not count.
 *
 * What it cannot see: a file that is handed the provider settings by another file and
 * reads the key from them.
 */
import { describe, test, expect } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the committed sources ARE the thing under test
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..", "..");
const SOURCE_ROOTS = ["src", "packages", "services", "scripts", ".minsky/hooks"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "generated", "__fixtures__", "target"]);

/**
 * Files that match and are right to, with how many reads each has and why. A count,
 * so that a new read in one of them fails too. Keep it short.
 */
const ALLOWED: Record<string, { reads: number; why: string }> = {
  "packages/domain/src/ai/provider-operations.ts": {
    reads: 6,
    why: "the reads are of settings the AI configuration service has already resolved",
  },
  "packages/domain/src/configuration/validation.ts": {
    reads: 2,
    why: "checks which settings are written; it uses no key",
  },
  "packages/domain/src/configuration/credential-resolver.ts": {
    reads: 3,
    why: "reads the separate `credentials` block, not the provider's key setting",
  },
};

/** `ai.providers` / `ai?.providers` / `x.ai.providers` / `aiConfig.providers`. */
function isAiProviders(node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== "providers") return false;
  const base = node.expression;
  const name = ts.isPropertyAccessExpression(base)
    ? base.name.text
    : ts.isIdentifier(base)
      ? base.text
      : "";
  return name === "ai" || name === "configAi" || name === "aiConfig";
}

const KEY_NAMES = new Set(["apiKey", "api_key"]);

function isKeyRead(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    // Writing `x.apiKey = ...` or `this.apiKey` is not reading a setting.
    const parent = node.parent;
    const assigned =
      ts.isBinaryExpression(parent) &&
      parent.left === node &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    return (
      KEY_NAMES.has(node.name.text) &&
      !assigned &&
      node.expression.kind !== ts.SyntaxKind.ThisKeyword
    );
  }
  if (ts.isElementAccessExpression(node)) {
    const argument = node.argumentExpression;
    return ts.isStringLiteralLike(argument) && KEY_NAMES.has(argument.text);
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const name = node.propertyName ?? node.name;
    return ts.isIdentifier(name) && KEY_NAMES.has(name.text);
  }
  return false;
}

/** The line of each direct key read, or none when the source never reaches into `ai.providers`. */
function directAiKeyReadLines(source: string): number[] {
  const tree = ts.createSourceFile("source.tsx", source, ts.ScriptTarget.Latest, true);
  let providers = false;
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    providers ||= isAiProviders(node);
    if (isKeyRead(node)) lines.push(tree.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return providers ? lines : [];
}

/** How many direct key reads a source has. */
export function directAiKeyReads(source: string): number {
  return directAiKeyReadLines(source).length;
}

function findings(file: string, lines: number[]): string[] {
  return lines.map(
    (line) =>
      `${file}:${line} reads the key setting; call resolveProviderKey(providerSettings) instead`
  );
}

function sourceFiles(dir: string): string[] {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import above
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("readers of an AI provider's key", () => {
  const found = new Map(
    SOURCE_ROOTS.flatMap((root) => sourceFiles(join(ROOT, root)))
      .map((file): [string, number[]] => [
        relative(ROOT, file),
        // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import above
        directAiKeyReadLines(readFileSync(file, "utf8") as string),
      ])
      .filter(([, lines]) => lines.length > 0)
      .sort()
  );

  test("none reads the key setting itself", () => {
    const unexplained = [...found].filter(([file]) => !(file in ALLOWED));
    expect(unexplained.flatMap(([file, lines]) => findings(file, lines))).toEqual([]);
  });

  test("each allowed file still has the reads it was allowed", () => {
    // Every read of a file whose count differs is listed: the search cannot tell which is new.
    const changed = Object.entries(ALLOWED).flatMap(([file, entry]) => {
      const lines = found.get(file) ?? [];
      if (lines.length === entry.reads) return [];
      const summary = `${file}: ${lines.length} reads, ${entry.reads} allowed`;
      return [summary, ...findings(file, lines)];
    });
    expect(changed).toEqual([]);
  });

  test("a finding names the file, the line and what to call instead", () => {
    const source = "const p = config.ai.providers.openai;\nuse(p.apiKey);";
    expect(findings("made-up.ts", directAiKeyReadLines(source))).toEqual([
      "made-up.ts:2 reads the key setting; call resolveProviderKey(providerSettings) instead",
    ]);
  });

  test("the search finds the shapes a direct read takes", () => {
    expect(directAiKeyReads("const k = config.ai?.providers?.openai?.apiKey;")).toBe(1);
    expect(directAiKeyReads("const c = cfg.ai?.providers?.google; use(c?.apiKey);")).toBe(1);
    expect(directAiKeyReads("const { apiKey } = aiConfig.providers[name];")).toBe(1);
    expect(directAiKeyReads('config.ai.providers.openai["apiKey"];')).toBe(1);
    expect(directAiKeyReads("resolveProviderKey(config.ai?.providers?.openai);")).toBe(0);
    expect(directAiKeyReads('log("Set ai.providers.openai.apiKey");')).toBe(0);
    expect(directAiKeyReads("config.observability.providers.braintrust.apiKey;")).toBe(0);
  });
});
