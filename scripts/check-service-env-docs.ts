#!/usr/bin/env bun
/**
 * Check each service's operator settings against DEPLOY.md. Run with --list or --json.
 * Resolve literal and same-file constant reads, config helpers and nested registries.
 * Follow a constructor's process.env fallback through this.env to a local helper.
 * Dynamic keys and imported constants remain out of scope.
 */

import ts from "typescript";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVICES_DIR = join(REPO_ROOT, "services");

export const ENV_HELPER_NAMES = ["requireEnv", "optionalEnv", "parsePositiveIntEnv"] as const;

// Keep the exported line-preserving utility. The scanner now uses source positions directly.
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) ?? []).length))
    .replace(/\/\/.*$/gm, "");
}

const REGISTRY = /^[A-Z][A-Z0-9_]*_ENV_VARS?(?:_NAMES)?$/;
const HELPERS = new Set<string>(ENV_HELPER_NAMES);
type Kind = "direct" | "helper" | "registry";
type SettingRead = { name: string; line: number; kind: Kind };

function unwrap(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

// Resolve local declarations without following imports, loading libraries or reading tsconfig.
function bind(file: ts.SourceFile) {
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === file.fileName ? file : undefined);
  const checker = ts.createProgram([file.fileName], options, host).getTypeChecker();
  return (node: ts.Node) => {
    const symbol = checker.getSymbolAtLocation(node);
    // Imports have an alias declaration, often without a valueDeclaration.
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) return symbol.declarations?.[0];
    return symbol?.valueDeclaration;
  };
}

function constantValue(binding: ts.Declaration | undefined) {
  if (!binding || !ts.isVariableDeclaration(binding) || !binding.initializer) return;
  if (ts.isVariableDeclarationList(binding.parent) && binding.parent.flags & ts.NodeFlags.Const)
    return unwrap(binding.initializer);
}

function isProcessModule(node: ts.Node | undefined): boolean {
  if (!node || !ts.isStringLiteral(node)) return false;
  return node.text === "node:process" || node.text === "process";
}

function importsProcess(binding: ts.Declaration, resolve: ReturnType<typeof bind>): boolean {
  if (ts.isImportEqualsDeclaration(binding)) {
    const ref = binding.moduleReference;
    if (binding.isTypeOnly || !ts.isExternalModuleReference(ref)) return false;
    return isProcessModule(ref.expression);
  }
  const init = constantValue(binding);
  if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression)) {
    return (
      init.expression.text === "require" &&
      !resolve(init.expression) &&
      init.arguments.length === 1 &&
      isProcessModule(init.arguments[0])
    );
  }
  if (
    ts.isImportSpecifier(binding) &&
    (binding.isTypeOnly || binding.propertyName?.text !== "default")
  )
    return false;
  const entry = ts.findAncestor(binding, ts.isImportDeclaration);
  return !!entry && !entry.importClause?.isTypeOnly && isProcessModule(entry.moduleSpecifier);
}

function isEnvField(node: ts.Expression): node is ts.PropertyAccessExpression {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ThisKeyword &&
    node.name.text === "env"
  );
}

function writesOnly(node: ts.Node): boolean {
  const p = node.parent;
  if (ts.isDeleteExpression(p)) return true;
  return (
    ts.isBinaryExpression(p) &&
    p.left === node &&
    p.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}

function readSettings(code: string): SettingRead[] {
  if (
    !code.includes("process") &&
    !code.includes("_ENV_VAR") &&
    !ENV_HELPER_NAMES.some((name) => code.includes(name))
  )
    return [];
  const file = ts.createSourceFile("service.ts", code, ts.ScriptTarget.Latest, true);
  const reads: SettingRead[] = [];
  const fields = new Set<ts.Declaration>();
  const calls: ts.CallExpression[] = [];
  const uses: ts.ElementAccessExpression[] = [];
  let lookup: ReturnType<typeof bind> | undefined;
  const declaration = (node: ts.Node) => (lookup ??= bind(file))(node);

  function isEnv(node: ts.Expression): boolean {
    if (!ts.isPropertyAccessExpression(node) || node.name.text !== "env") return false;
    const base = node.expression;
    if (!ts.isIdentifier(base) || base.text !== "process") return false;
    const binding = declaration(base);
    return !binding || importsProcess(binding, declaration);
  }

  function record(kind: Kind, name: string, node: ts.Node) {
    if (!/^[A-Z][A-Z0-9_]{3,}$/.test(name)) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    reads.push({ kind, name, line });
  }

  function registry(node: ts.Node) {
    if (ts.isStringLiteral(node)) record("registry", node.text, node);
    ts.forEachChild(node, registry);
  }

  function inspect(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (!node.initializer || !REGISTRY.test(node.name.text)) return;
      const value = unwrap(node.initializer);
      if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value))
        registry(value);
    } else if (ts.isPropertyAccessExpression(node)) {
      if (isEnv(node.expression) && !writesOnly(node)) record("direct", node.name.text, node);
    } else if (ts.isElementAccessExpression(node) && !writesOnly(node)) {
      const key = node.argumentExpression;
      if (ts.isIdentifier(key)) uses.push(node);
      if (ts.isStringLiteral(key) && isEnv(node.expression)) record("direct", key.text, node);
    } else if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const name = ts.isPropertyAccessExpression(fn) ? fn.name : fn;
      const arg = node.arguments[0];
      if (ts.isIdentifier(name) && HELPERS.has(name.text) && arg && ts.isStringLiteral(arg)) {
        record("helper", arg.text, node);
      }
      if (ts.isIdentifier(fn) && node.arguments.some(isEnvField)) calls.push(node);
    } else if (ts.isBinaryExpression(node) && isEnvField(node.left)) {
      if (
        node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
        !ts.isBinaryExpression(node.right)
      )
        return;
      if (node.right.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) return;
      if (!isEnv(unwrap(node.right.right)) || !ts.findAncestor(node, ts.isConstructorDeclaration))
        return;
      const field = declaration(node.left.name);
      if (field) fields.add(field);
    }
  }

  function visit(node: ts.Node) {
    inspect(node);
    ts.forEachChild(node, visit);
  }
  visit(file);

  // Collect calls before resolving reads. The helper can precede the class.
  const params = new Set<ts.Declaration>();
  for (const call of calls) {
    const fn = declaration(call.expression);
    if (!fn || !ts.isFunctionDeclaration(fn)) continue;
    call.arguments.forEach((arg, index) => {
      if (!isEnvField(arg)) return;
      const field = declaration(arg.name);
      const param = fn.parameters[index];
      if (field && fields.has(field) && param) params.add(param);
    });
  }
  for (const use of uses) {
    if (!isEnv(use.expression)) {
      if (!params.size || !ts.isIdentifier(use.expression)) continue;
      const param = declaration(use.expression);
      if (!param || !params.has(param)) continue;
    }
    const value = constantValue(declaration(use.argumentExpression));
    if (value && ts.isStringLiteral(value)) record("direct", value.text, use);
  }
  return reads.sort((a, b) => a.line - b.line);
}

function extractor(kind?: Kind) {
  return (code: string) =>
    readSettings(code)
      .filter((read) => !kind || read.kind === kind)
      .map((read) => read.name);
}

export const extractDirectReads = extractor("direct");
export const extractHelperReads = extractor("helper");
export const extractRegistryNames = extractor("registry");
export const extractEnvNames = extractor();

// Platform settings and test switches are never operator configuration.
export const PLATFORM_INJECTED_PREFIXES = ["RAILWAY_"] as const;
export const NOT_OPERATOR_FACING = [
  "RUN_INTEGRATION_TESTS",
  "RUN_TESTCONTAINER_TESTS",
  "REVIEWER_EVAL_LIVE_RUN_CONFIRMED",
] as const;

export function isOperatorFacing(name: string): boolean {
  if (PLATFORM_INJECTED_PREFIXES.some((p) => name.startsWith(p))) return false;
  return !(NOT_OPERATOR_FACING as readonly string[]).includes(name);
}

function walkTs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    // Exclude the harness and ambient declarations from the deployed source.
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts"))
      out.push(full);
  }
  return out;
}

export interface ServiceReport {
  service: string;
  hasDeployDoc: boolean;
  hasDockerfile: boolean;
  /** Every distinct name read by the service's `src/`, sorted. */
  read: string[];
  /** Read but absent from DEPLOY.md, grandfather list NOT yet applied. */
  undocumented: string[];
  /** Undocumented and NOT grandfathered — these fail the check. */
  failing: string[];
  /** Grandfathered names no longer read anywhere — the list should shrink. */
  staleGrandfathered: string[];
  /** Name -> first `src`-relative `path:line` that reads it. */
  locations: Record<string, string>;
}

/** Names exempted at ship time, with provenance. Burn-down: mt#4990. */
export interface Grandfather {
  recordedAt: string;
  burndownTask: string;
  names: Record<string, string[]>;
}

export function loadGrandfather(): Grandfather {
  const path = join(REPO_ROOT, "scripts", "service-env-docs-grandfathered.json");
  if (!existsSync(path)) return { recordedAt: "", burndownTask: "", names: {} };
  return JSON.parse(readFileSync(path, "utf8")) as Grandfather;
}

export function undocumentedNames(read: string[], doc: string): string[] {
  const tokens = new Set(doc.match(/[a-zA-Z0-9_]+/g));
  return read.filter((name) => !tokens.has(name));
}

export function envReadLocations(code: string): Map<string, number> {
  const locations = new Map<string, number>();
  for (const { name, line } of readSettings(code)) {
    if (!locations.has(name)) locations.set(name, line);
  }
  return locations;
}

export function auditService(service: string, grandfather: Grandfather): ServiceReport {
  const dir = join(SERVICES_DIR, service);
  const locations = new Map<string, string>();
  for (const file of walkTs(join(dir, "src"))) {
    const rel = file.slice(dir.length + 1);
    for (const [name, line] of envReadLocations(readFileSync(file, "utf8"))) {
      if (!locations.has(name)) locations.set(name, `${rel}:${line}`);
    }
  }
  const read = [...locations.keys()].filter(isOperatorFacing).sort();

  const docPath = join(dir, "DEPLOY.md");
  const hasDeployDoc = existsSync(docPath);
  const doc = hasDeployDoc ? readFileSync(docPath, "utf8") : "";
  const undocumented = undocumentedNames(read, doc);
  const exempt = new Set(grandfather.names[service] ?? []);
  // A missing runbook is a single service finding, never one failure per name.
  const failing = hasDeployDoc ? undocumented.filter((n) => !exempt.has(n)) : [];
  const staleGrandfathered = [...exempt].filter((n) => !undocumented.includes(n)).sort();

  return {
    service,
    hasDeployDoc,
    hasDockerfile: existsSync(join(dir, "Dockerfile")),
    read,
    undocumented,
    failing,
    staleGrandfathered,
    locations: Object.fromEntries(locations),
  };
}

/** Services that have a `src/` tree — the population this check can speak about. */
export function listServices(): string[] {
  if (!existsSync(SERVICES_DIR)) return [];
  return readdirSync(SERVICES_DIR)
    .filter((s) => existsSync(join(SERVICES_DIR, s, "src")))
    .sort();
}

export function auditAll(grandfather = loadGrandfather()): ServiceReport[] {
  return listServices().map((s) => auditService(s, grandfather));
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const grandfather = loadGrandfather();
  const reports = auditAll(grandfather);

  if (args.has("--json")) {
    console.log(JSON.stringify({ grandfather, reports }, null, 2));
  }

  // A service with a Dockerfile deploys, so it needs a runbook. Naming it is
  // the point: a silent skip is how it would acquire the same debt invisibly.
  const deployableWithoutDoc = reports.filter((r) => r.hasDockerfile && !r.hasDeployDoc);

  const totalExempt = Object.values(grandfather.names).flat().length;
  const failures = reports.filter((r) => r.failing.length > 0);

  if (!args.has("--json")) {
    for (const r of reports.filter((r) => r.hasDeployDoc)) {
      console.log(
        `${r.service}: ${r.read.length} read, ${r.read.length - r.undocumented.length} documented, ` +
          `${r.undocumented.length} undocumented (${r.failing.length} failing, ` +
          `${r.undocumented.length - r.failing.length} grandfathered)`
      );
      if (args.has("--list")) for (const n of r.undocumented) console.log(`    ${n}`);
    }
    // Printed every run, not only on failure: an exemption nobody sees is an
    // exemption nobody removes.
    console.log(
      `\ngrandfathered: ${totalExempt} name(s), recorded ${grandfather.recordedAt || "?"}, ` +
        `burn-down ${grandfather.burndownTask || "?"}`
    );
    for (const r of deployableWithoutDoc) {
      console.log(`\nNOTE: services/${r.service} has a Dockerfile and no DEPLOY.md.`);
      console.log(
        `      Its ${r.read.length} env var(s) are unchecked — it deploys with no runbook.`
      );
    }
  }

  for (const r of reports) {
    if (r.staleGrandfathered.length > 0) {
      console.error(
        `\nservices/${r.service}: ${r.staleGrandfathered.length} grandfathered name(s) are no ` +
          `longer undocumented — remove them from the list:\n  ${r.staleGrandfathered.join("\n  ")}`
      );
    }
  }

  if (failures.length > 0) {
    console.error("\nUNDOCUMENTED ENV VARS — add them to the service's DEPLOY.md:");
    for (const r of failures) {
      for (const n of r.failing) {
        const at = r.locations[n] ?? "unknown location";
        console.error(
          `  ${n}\n      read at services/${r.service}/${at}` +
            `\n      not documented in services/${r.service}/DEPLOY.md`
        );
      }
    }
    process.exit(1);
  }

  if (!args.has("--json")) console.log("\nOK — every newly-read env var is documented.");
}

if (import.meta.main) main();
