/** The guide is the data boundary between compile and file tools. Only compile
 * may load project modules. The reader accepts one flat id and the conventional
 * module suffix, never an arbitrary path from the guide. */
import {
  FILE_SPECIFIC_RULES_END,
  FILE_SPECIFIC_RULES_HEADING,
  INDEXED_MDC_FILE,
  MONOLITHIC_GENERATED_BANNER,
} from "../rules/compile/banner-constants";
import { RULE_TS_SOURCE } from "./rule-sources";

export const SOURCE_ROOT = ".minsky/rules";
export const MDC_EXTENSION = ".mdc";
const LINK = `- \`${SOURCE_ROOT}/`;
const GLOBS = "` globs `";
const MODULE_SUFFIX = `/${RULE_TS_SOURCE}`;

export interface ModulePointer {
  id: string;
  patterns: string[];
}
export type ScopedRuleFile = string | ModulePointer;

function validModuleId(id: string): boolean {
  return (
    id !== "." &&
    id !== ".." &&
    !id.endsWith(MDC_EXTENSION) &&
    INDEXED_MDC_FILE.test(id + MDC_EXTENSION)
  );
}

export function indexEntry(id: string, source: string, patterns: string[]): string {
  const module = source.endsWith(MODULE_SUFFIX);
  if (module ? !validModuleId(id) : !INDEXED_MDC_FILE.test(id + MDC_EXTENSION)) {
    throw new Error(
      `Rule ${id} cannot be indexed. Use one filename without backticks or line breaks.`
    );
  }
  if (!module) return `${LINK}${id}${MDC_EXTENSION}\``;
  const globs = JSON.stringify(patterns).replaceAll("`", "\\u0060");
  return `${LINK}${id}${MODULE_SUFFIX}${GLOBS}${globs}\``;
}

function parseEntry(text: string): ScopedRuleFile | null {
  if (INDEXED_MDC_FILE.test(text)) return text;
  const [id, encoded, extra] = text.split(MODULE_SUFFIX + GLOBS);
  if (!id || !validModuleId(id) || !encoded || extra !== undefined) return null;
  let patterns: unknown;
  try {
    patterns = JSON.parse(encoded);
  } catch {
    // intentional-swallow: malformed guide text cannot opt a module into delivery.
    return null;
  }
  if (
    !Array.isArray(patterns) ||
    !patterns.length ||
    !patterns.every((p) => typeof p === "string" && p.length > 0)
  )
    return null;
  return { id, patterns };
}

export function sourceId(file: ScopedRuleFile): string {
  return typeof file === "string" ? file.slice(0, -MDC_EXTENSION.length) : file.id;
}

export function indexedSourceFiles(guide: string): ScopedRuleFile[] | null {
  const lines = guide.split(/\r?\n/);
  if (lines[0] !== MONOLITHIC_GENERATED_BANNER) return null;
  if (lines.findLast((line) => line.trim()) !== FILE_SPECIFIC_RULES_END) return null;
  const start = lines.lastIndexOf(FILE_SPECIFIC_RULES_HEADING);
  if (start < 0) return null;

  const files = new Map<string, ScopedRuleFile>();
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#{1,6}(?:\s|$)/.test(line)) break;
    if (!line.startsWith(LINK) || !line.endsWith("`")) continue;
    const file = parseEntry(line.slice(LINK.length, -1));
    if (file) files.set(sourceId(file), file);
  }
  return files.size
    ? [...files.values()].sort((a, b) => sourceId(a).localeCompare(sourceId(b)))
    : null;
}
