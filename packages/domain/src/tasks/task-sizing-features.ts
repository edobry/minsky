import { createHash } from "crypto";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { TaskStatus } from "./taskConstants";

export interface SizingInput {
  title: string | null;
  spec?: string | null;
  kind: string;
  status: string | null;
  /** Includes previously launched work that returned to READY. */
  started: boolean;
  parent: boolean;
  dependencies: number;
}

// Limit the bounded database prefix and the in-process parser together.
// Current intakes reached 16,640 before Context and 55,273 with appendices.
// Only an explicit boundary can make a longer document safe to score.
export const SIZING_TITLE_LIMIT = 256;
export const SIZING_SPEC_LIMIT = 32_768;

const beforeWork = new Set<string>([TaskStatus.TODO, TaskStatus.PLANNING, TaskStatus.READY]);
const signals = {
  "data-change": /\b(?:migrat(?:e|ion)s?|backfills?|ddl|alter table|data loss)\b/i,
  rollout: /\b(?:roll(?:back|out)s?|deploy(?:ment)?s?|cutover|feature flags?|canary)\b/i,
  "access-control":
    /\b(?:auth(?:entication|orization)?|permissions?|credentials?|secrets?|rls|oauth)\b/i,
  concurrency:
    /\b(?:race|races|concurrent|concurrency|atomic(?:ity)?|locking|idempoten\w*|deadlock)\b/i,
  compatibility: /\b(?:compatib\w*|backwards?|breaking change|deprecat\w*|legacy|parity)\b/i,
  integration:
    /\b(?:end[- ]to[- ]end|e2e|integration|live (?:test|check|probe|smoke)|playwright)\b/i,
  interfaces: /\b(?:api|cli|mcp|webhooks?|rpc|sdk|http|grpc)\b/i,
  presentation: /\b(?:ui|ux|react|css|layout|render|dom|viewport|a11y|accessibility)\b/i,
} as const;
type SizingSignal = keyof typeof signals;

export function isSizingSignal(value: string): value is SizingSignal {
  return Object.hasOwn(signals, value);
}

export interface SizingFeatures {
  fingerprint: string;
  titleLength: number;
  scopeLength: number;
  verificationLength: number;
  criteria: number;
  checks: number;
  files: number;
  roots: number;
  codeSpans: number;
  checkboxes: number;
  verificationTerms: number;
  boundaryTerms: number;
  dependencies: number;
  parent: boolean;
  signals: SizingSignal[];
}

export type SizingRejection =
  | "unsupported-kind"
  | "not-before-work"
  | "missing-scope"
  | "missing-verification"
  | "oversized-input";

function normalize(line: string): string {
  return line
    .replace(/\b(?:mt|gh|md|ask|mem|ws|pr\s*)#\d+\b|#\d+\b/gi, "")
    .replace(/\[[ xX]\]/g, "[]")
    .replace(/\s+/g, " ")
    .trim();
}

const sections = new Map<string, "scope" | "criteria" | "checks">([
  ["summary", "scope"],
  ["scope", "scope"],
  ["success criteria", "criteria"],
  ["acceptance criteria", "criteria"],
  ["acceptance tests", "checks"],
  ["verification", "checks"],
]);

const excludedSection =
  /^(?:out[ -]of[ -]scope|exclusions?|excluded?|does not cover|non[ -]?goals?|implementation notes?|notes?|outcomes?|reviews?|evidence|results?|appendix|context|work log|post[ -]merge|validation results?)\b/i;

function prospectiveSections(spec: string) {
  const parts = { scope: [] as string[], criteria: [] as string[], checks: [] as string[] };
  let section: keyof typeof parts | undefined;
  let fence: string | undefined;
  let depth = 2;
  let ignoredDepth: number | undefined;
  const headings = new Map<number, string>();
  const seen = new Set<string>();
  for (const raw of safeTruncate(spec, SIZING_SPEC_LIMIT, "head").split("\n")) {
    const line = raw.trim();
    const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    // Only a template field can start an intake section. Its subheadings
    // inherit that field. Exclusions hide a whole subtree up to its next peer.
    const match = /^(#{1,6})(?:\s+|$)(.*)$/.exec(line);
    if (match?.[1]) {
      depth = match[1].length;
      const label = (match[2] ?? "")
        .replace(/\*\*/g, "")
        .replace(/\s+#+$/, "")
        .replace(/:$/, "")
        .trim();
      if (ignoredDepth !== undefined && depth > ignoredDepth) continue;
      ignoredDepth = undefined;
      for (const level of headings.keys()) if (level >= depth) headings.delete(level);
      if (depth > 2) {
        if (!section) continue;
        if (excludedSection.test(label)) ignoredDepth = depth;
        else if (label && !/^in scope$/i.test(label)) headings.set(depth, normalize(label));
        continue;
      }
      const heading = depth === 2 ? label.toLowerCase() : undefined;
      if (
        heading &&
        /^(?:outcomes?|reviews?|implementation notes|results?|appendix)\b/.test(heading)
      ) {
        return parts;
      }
      if (
        heading &&
        !sections.has(heading) &&
        parts.checks.length &&
        parts.scope.length &&
        (heading === "context" || parts.criteria.length)
      )
        return parts;
      section = heading && !seen.has(heading) ? sections.get(heading) : undefined;
      if (heading && section) seen.add(heading);
      continue;
    }
    if (!section || !line || ignoredDepth !== undefined) continue;
    const body = line.replace(/^[-+*]\s+/, "").replace(/\*\*/g, "");
    if (
      /^(?:out(?: of scope)?|excluded?|non[- ]?goals?|notes?|implementation notes|outcomes?|review|evidence|results?|duplicate check)\s*[:\u2014-]/i.test(
        body
      )
    ) {
      ignoredDepth = depth;
      continue;
    }
    const clean = normalize(line.replace(/\s+out of scope\s*:.*$/i, ""));
    if (!clean || /^\W*in scope:\W*$/i.test(clean)) continue;
    // An empty heading cannot satisfy scope or verification on its own.
    parts[section].push(...headings.values(), clean);
    headings.clear();
  }
  return spec.length > SIZING_SPEC_LIMIT ? undefined : parts;
}

function countItems(lines: readonly string[]): number {
  const items = lines.filter((s) => /^(?:[-+*]|\d+[.)]|(?:SC|AT)[- ]?\d+[:.)]?)\s/i.test(s));
  return items.length || Number(lines.length > 0);
}

/** Pure, local and vocabulary-free output. The digest identifies normalized
 * prospective input, so consumers can spot drift without storing the text. */
export function sizingFeatures(input: SizingInput): SizingFeatures | { reason: SizingRejection } {
  if (input.kind !== "implementation") return { reason: "unsupported-kind" };
  if (input.started || !input.status || !beforeWork.has(input.status)) {
    return { reason: "not-before-work" };
  }
  const { spec, title } = input;
  if (!spec || !title) return { reason: "missing-scope" };
  if (title.length > SIZING_TITLE_LIMIT) {
    return { reason: "oversized-input" };
  }
  const name = normalize(title);
  const prospective = prospectiveSections(spec);
  if (!prospective) return { reason: "oversized-input" };
  const { scope, criteria, checks } = prospective;
  if (!name || !scope.length) return { reason: "missing-scope" };
  if (!criteria.length && !checks.length) return { reason: "missing-verification" };
  const plan = scope.join("\n");
  const verification = [...criteria, ...checks].join("\n");
  const text = [name, plan, verification].join("\n");
  const paths = /(?<![\w./@-])[\w./@-]+\.(?:tsx?|jsx?|css|mdc?|json|sql|ya?ml|py|sh|go|rs)\b/gi;
  const namedFiles = text.match(paths);
  const prose = text.replace(paths, " ");
  const { parent, dependencies } = input;
  const canonical = JSON.stringify([name, plan, criteria, checks, parent, dependencies]);
  return {
    fingerprint: createHash("sha256").update(canonical).digest("hex"),
    titleLength: name.length,
    scopeLength: plan.length,
    verificationLength: verification.length,
    files: new Set(namedFiles).size,
    roots: new Set(namedFiles?.filter((p) => p.includes("/")).map((p) => p.split("/")[0])).size,
    codeSpans: text.match(/`[^`\n]+`/g)?.length ?? 0,
    checkboxes: text.match(/^[-*+]\s+\[\]/gm)?.length ?? 0,
    verificationTerms:
      prose.match(/\b(?:tests?|assert|verify|lint|typecheck|e2e|ci|smoke)\b/gi)?.length ?? 0,
    boundaryTerms:
      prose.match(
        /\b(?:dependency|depends|blocked|migration|schema|cross[- ]cutting|rollback|external|deploy|integration|backfill|compatibility)\b/gi
      )?.length ?? 0,
    criteria: countItems(criteria),
    checks: countItems(checks),
    parent,
    dependencies,
    signals: (Object.keys(signals) as SizingSignal[]).filter((key) => signals[key].test(prose)),
  };
}
