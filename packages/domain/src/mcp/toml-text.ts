/**
 * Just enough TOML reading to edit one entry as TEXT (mt#5163).
 *
 * `Bun.TOML` parses but cannot write, and re-serializing would lose comments and
 * layout. So an edit changes the source text, and the caller compares the parsed
 * result with what it meant to do. This module only locates things; it never
 * decides whether an edit was right.
 */

export type TomlStatement =
  | { kind: "header"; start: number; end: number; path: string[]; array: boolean }
  | { kind: "keyval"; start: number; end: number; path: string[]; valueAt: number };

/** Character span `[start, end)` of one array element. */
export interface Span {
  start: number;
  end: number;
}

/** Index just past the string starting at `at` (basic, literal, or multi-line). */
function skipString(text: string, at: number): number {
  const quote = text.charAt(at);
  const triple = quote.repeat(3);
  const multi = text.startsWith(triple, at);
  let i = at + (multi ? 3 : 1);
  while (i < text.length) {
    if (quote === '"' && text[i] === "\\") {
      i += 2;
      continue;
    }
    if (multi && text.startsWith(triple, i)) {
      // Up to two extra quotes may sit just inside the closing delimiter.
      let end = i + 3;
      while (text[end] === quote) end++;
      return end;
    }
    if (!multi && (text[i] === quote || text[i] === "\n")) return i + 1;
    i++;
  }
  return text.length;
}

function skipComment(text: string, at: number): number {
  const newline = text.indexOf("\n", at);
  return newline < 0 ? text.length : newline;
}

/** A dotted key starting at `at`: its segments and where it stops. */
function readKey(text: string, at: number): { path: string[]; end: number } {
  const path: string[] = [];
  let i = at;
  for (;;) {
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] === '"' || text[i] === "'") {
      const end = skipString(text, i);
      const raw = text.slice(i, end);
      path.push(raw.startsWith('"') ? String(JSON.parse(raw)) : raw.slice(1, -1));
      i = end;
    } else {
      const bare = /[A-Za-z0-9_-]*/y;
      bare.lastIndex = i;
      const found = bare.exec(text)?.[0] ?? "";
      path.push(found);
      i += found.length;
    }
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] !== ".") return { path, end: i };
    i++;
  }
}

/** Index of the newline ending the value that starts at `at` (or end of text). */
function endOfValue(text: string, at: number): number {
  let depth = 0;
  let i = at;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i = skipString(text, i);
      continue;
    }
    if (c === "#") {
      i = skipComment(text, i);
      continue;
    }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "\n" && depth <= 0) return i;
    i++;
  }
  return text.length;
}

/**
 * The table headers and key/value statements of a document that already parsed.
 * A line inside a multi-line string or array is never mistaken for a header.
 */
export function scanToml(text: string): TomlStatement[] {
  const statements: TomlStatement[] = [];
  let i = 0;
  while (i < text.length) {
    const lineStart = i;
    while (text[i] === " " || text[i] === "\t" || text[i] === "\r") i++;
    const c = text[i];
    if (c === "\n" || c === undefined) {
      i++;
    } else if (c === "#") {
      i = skipComment(text, i) + 1;
    } else if (c === "[") {
      const array = text[i + 1] === "[";
      const { path } = readKey(text, i + (array ? 2 : 1));
      const end = skipComment(text, i);
      statements.push({ kind: "header", start: lineStart, end, path, array });
      i = end + 1;
    } else {
      const key = readKey(text, i);
      const valueAt = key.end + 1;
      const end = endOfValue(text, valueAt);
      statements.push({ kind: "keyval", start: lineStart, end, path: key.path, valueAt });
      i = end + 1;
    }
  }
  return statements;
}

/** The elements of the array opening at or after `valueAt`, and its closing bracket. */
export function arraySpans(text: string, valueAt: number): { spans: Span[]; close: number } {
  let i = text.indexOf("[", valueAt) + 1;
  const spans: Span[] = [];
  let depth = 0;
  let start = -1;
  let end = -1;
  const flush = () => {
    if (start >= 0) spans.push({ start, end });
    start = -1;
  };
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "#") {
      i = skipComment(text, i);
      continue;
    }
    if (depth === 0 && (c === "," || c === "]")) {
      flush();
      if (c === "]") return { spans, close: i };
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (start < 0) start = i;
    if (c === '"' || c === "'") {
      i = skipString(text, i);
    } else {
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth--;
      i++;
    }
    end = i;
  }
  return { spans, close: text.length };
}

export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** A value on one line. Objects become inline tables. */
export function tomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const pairs = Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`);
    return `{${pairs.join(", ")}}`;
  }
  return JSON.stringify(value);
}

export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits given in any order. */
export function applyEdits(source: string, edits: TextEdit[]): string {
  return [...edits]
    .sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), source);
}

/** Add `block` at the end of the document, separated by a blank line. */
export function appendBlock(source: string, block: string): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const addition = block.replace(/\n/g, eol);
  if (source === "") return addition;
  const ended = source.endsWith("\n") ? source : source + eol;
  return (/\n\r?\n$/.test(ended) ? ended : ended + eol) + addition;
}
