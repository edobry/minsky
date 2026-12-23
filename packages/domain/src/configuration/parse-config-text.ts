/**
 * Parsing for files that can hold credentials (mt#5928).
 *
 * The YAML and JSON parsers quote the file in their error messages and warnings,
 * and those reach logs and tool results, which are stored in transcripts. These
 * functions report a code and a position only. The parser's error is never kept
 * as a `cause`, because error summaries follow the cause chain.
 */

import { LineCounter, parseDocument, visit } from "yaml";

export class ConfigParseError extends Error {
  constructor(
    readonly format: "JSON" | "YAML",
    readonly code: string,
    readonly line?: number,
    readonly column?: number
  ) {
    const where = line === undefined ? "" : ` at line ${line}, column ${column}`;
    super(`${format} syntax error (${code})${where}`);
    this.name = "ConfigParseError";
  }
}

export interface ParseOptions {
  /** Receives the YAML parser's warnings, reduced to a code and a position. */
  onWarning?: (warning: string) => void;
}

/** `yaml`'s `parse`, with errors and warnings that do not quote the file. */
export function parseYamlText(content: string, options: ParseOptions = {}): unknown {
  const lineCounter = new LineCounter();
  // `logLevel: "error"` stops the parser printing its own warnings.
  const doc = parseDocument(content, { logLevel: "error", prettyErrors: false, lineCounter });
  const at = (offset: number) => lineCounter.linePos(offset);

  for (const warning of doc.warnings) {
    const { line, col } = at(warning.pos[0]);
    options.onWarning?.(`YAML warning (${warning.code}) at line ${line}, column ${col}`);
  }

  const [first] = doc.errors;
  if (first) {
    const { line, col } = at(first.pos[0]);
    throw new ConfigParseError("YAML", first.code, line, col);
  }

  try {
    return doc.toJS();
  } catch {
    // intentional-swallow: this message names the alias, which is file text.
    let offset: number | undefined;
    visit(doc, {
      Alias(_key, alias) {
        if (alias.resolve(doc)) return undefined;
        offset = alias.range?.[0];
        return visit.BREAK;
      },
    });
    if (offset === undefined) throw new ConfigParseError("YAML", "UNREADABLE_DOCUMENT");
    const { line, col } = at(offset);
    throw new ConfigParseError("YAML", "UNRESOLVED_ALIAS", line, col);
  }
}

/** `JSON.parse`, with an error that does not quote the file. */
export function parseJsonText(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    // intentional-swallow: the message can quote the file. It also carries no
    // position in the text, so the position is found by reading it again.
    const found = findJsonError(content);
    if (!found) throw new ConfigParseError("JSON", "SYNTAX_ERROR");
    // eslint-disable-next-line custom/no-unsafe-string-truncation -- counts lines; nothing is shown
    const before = content.slice(0, found.offset).split("\n");
    const column = (before[before.length - 1]?.length ?? 0) + 1;
    throw new ConfigParseError("JSON", found.code, before.length, column);
  }
}

const JSON_SPACE = /[ \t\n\r]*/y;
// eslint-disable-next-line no-control-regex -- JSON forbids raw control characters in strings
const JSON_STRING = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const JSON_SCALAR = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** Where `content` stops being JSON. Only ever run on text `JSON.parse` rejected. */
function findJsonError(content: string): { offset: number; code: string } | null {
  let offset = 0;
  const take = (pattern: RegExp): boolean => {
    pattern.lastIndex = offset;
    if (!pattern.test(content)) return false;
    offset = pattern.lastIndex;
    return true;
  };
  const takeChar = (char: string): boolean => {
    take(JSON_SPACE);
    if (content[offset] !== char) return false;
    offset++;
    return true;
  };
  const fail = (code: string) => ({ offset, code });
  // The closing bracket of each object or array still open.
  const open: ("}" | "]")[] = [];
  let expectKey = false;

  for (;;) {
    take(JSON_SPACE);
    if (expectKey) {
      if (content[offset] !== '"') return fail("EXPECTED_PROPERTY_NAME");
      if (!take(JSON_STRING)) return fail("INVALID_STRING");
      if (!takeChar(":")) return fail("EXPECTED_COLON");
      take(JSON_SPACE);
    }

    if (takeChar("{")) {
      if (!takeChar("}")) {
        open.push("}");
        expectKey = true;
        continue;
      }
    } else if (takeChar("[")) {
      if (!takeChar("]")) {
        open.push("]");
        expectKey = false;
        continue;
      }
    } else if (content[offset] === '"') {
      if (!take(JSON_STRING)) return fail("INVALID_STRING");
    } else if (!take(JSON_SCALAR)) {
      return fail("EXPECTED_VALUE");
    }

    // A value is complete: close what it ends, then expect a comma.
    for (;;) {
      take(JSON_SPACE);
      const closer = open[open.length - 1];
      if (!closer) return offset < content.length ? fail("TEXT_AFTER_VALUE") : null;
      if (takeChar(closer)) {
        open.pop();
        continue;
      }
      if (!takeChar(",")) return fail("EXPECTED_COMMA_OR_CLOSE");
      expectKey = closer === "}";
      break;
    }
  }
}
