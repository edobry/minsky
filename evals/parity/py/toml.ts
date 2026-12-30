/**
 * `tomllib.loads(text)`: a TOML document as Python 3.13 reads it, with ints and floats apart and
 * the keys of a table in the order of the text.
 *
 * This is Python's own reader (`Lib/tomllib/_parser.py`), carried over function by function, so
 * that it accepts what Python accepts and refuses what Python refuses, with the same messages.
 * Bun's reader gives `1` for `1.0` and refuses an int above 2^53. The package smol-toml was tried
 * and reads some documents to other values: it drops a line that starts with `#` after a line
 * that ends in a backslash inside a `"""` string.
 *
 * Refused with a plain Error instead of a guess:
 *   - a document with a valid date or time, for which the value model has no value;
 *   - values nested more than 300 deep. Python's own limit is that of its stack, and depends on
 *     what called it.
 *
 * SPDX-License-Identifier: MIT
 * SPDX-FileCopyrightText: 2021 Taneli Hukkinen
 */
import { pyInt } from "./int";
import { pyRepr } from "./repr";
import { PyDict, PyError, PyTuple, type PyValue } from "./values";

type Key = readonly string[];

const MAX_DEPTH = 300;
/** Python's recursion limit, which its reader also applies to the parts of a key. */
const MAX_KEY_PARTS = 1000;

const SPACES = " \t";
const SPACES_AND_LINE_END = " \t\n";
const BARE_KEY_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** Whether a comment or a str may not hold the character: a control character but a tab. */
function isIllegal(char: string, multiline: boolean): boolean {
  if (char === "\t" || (multiline && char === "\n")) return false;
  return char < " " || char === "\u007f";
}

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\\b", "\b"],
  ["\\t", "\t"],
  ["\\n", "\n"],
  ["\\f", "\f"],
  ["\\r", "\r"],
  ['\\"', '"'],
  ["\\\\", "\\"],
]);

const TIME = String.raw`([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]{1,6})[0-9]*)?`;
const DATE_TIME = new RegExp(
  String.raw`([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])` +
    String.raw`(?:[Tt ]${TIME}(?:([Zz])|([+-])([01][0-9]|2[0-3]):([0-5][0-9]))?)?`,
  "y"
);
const LOCAL_TIME = new RegExp(TIME, "y");
const NUMBER = new RegExp(
  `0(?:x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|b[01](?:_?[01])*|o[0-7](?:_?[0-7])*)|` +
    `[+-]?(?:0|[1-9](?:_?[0-9])*)${String.raw`((?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?)`}`,
  "y"
);

/** What is known of a key: whether it was declared, and whether it may still be added to. */
interface Marks {
  /** The key was opened with `[key]`, or by a dotted key, and cannot be opened again. */
  explicit: boolean;
  /** The value of the key is an inline array or table: nothing below it may change. */
  frozen: boolean;
  readonly nested: Map<string, Marks>;
}

type Mark = "explicit" | "frozen";

class Flags {
  private readonly root = new Map<string, Marks>();
  private pending: Key[] = [];

  addPending(key: Key): void {
    this.pending.push(key);
  }

  finalizePending(): void {
    for (const key of this.pending) this.set(key, "explicit");
    this.pending = [];
  }

  unsetAll(key: Key): void {
    let level = this.root;
    for (const part of key.slice(0, -1)) {
      const marks = level.get(part);
      if (!marks) return;
      level = marks.nested;
    }
    level.delete(key.at(-1) ?? "");
  }

  set(key: Key, mark: Mark): void {
    let level = this.root;
    let marks: Marks | undefined;
    for (const part of key) {
      marks = level.get(part);
      if (!marks) {
        marks = { explicit: false, frozen: false, nested: new Map() };
        level.set(part, marks);
      }
      level = marks.nested;
    }
    if (marks) marks[mark] = true;
  }

  is(key: Key, mark: Mark): boolean {
    let level = this.root;
    for (const [index, part] of key.entries()) {
      const marks = level.get(part);
      if (!marks) return false;
      if (index === key.length - 1) return marks[mark];
      // A frozen key freezes everything below it. An explicit one says nothing of what is below.
      if (mark === "frozen" && marks.frozen) return true;
      level = marks.nested;
    }
    return false;
  }
}

/** Raised where a key leads through something that is no table. Callers say what that means. */
class NoTable extends Error {}

/** The table at `key` below `root`, made where it is missing. */
function nestAt(root: PyDict, key: Key, accessLists = true): PyDict {
  let table = root;
  for (const part of key) {
    if (!table.has(part)) table.set(part, new PyDict());
    let next = table.get(part);
    if (accessLists && Array.isArray(next)) next = next.at(-1) ?? null;
    if (!(next instanceof PyDict)) throw new NoTable();
    table = next;
  }
  return table;
}

function appendNest(root: PyDict, key: Key): void {
  const table = nestAt(root, key.slice(0, -1));
  const last = key.at(-1) ?? "";
  if (!table.has(last)) {
    table.set(last, [new PyDict()]);
    return;
  }
  const list = table.get(last);
  if (!Array.isArray(list)) throw new NoTable();
  list.push(new PyDict());
}

function isContainer(value: PyValue): boolean {
  return value instanceof PyDict || Array.isArray(value);
}

/** Whether a year, a month and a day that look like a date are one. */
function isDate(year: number, month: number, day: number): boolean {
  if (year < 1) return false;
  // Day 0 of the next month is the last day of this one. The year is set by itself, because
  // JavaScript takes 0 to 99 for years of the twentieth century.
  const last = new Date(0);
  last.setUTCFullYear(year, month, 0);
  return day <= last.getUTCDate();
}

class Reader {
  private readonly data = new PyDict();
  private readonly flags = new Flags();
  private at = 0;

  constructor(private readonly text: string) {}

  /** `TOMLDecodeError` with the place in the text, counted in characters. */
  private error(what: string, at = this.at): PyError {
    let place = "end of document";
    if (at < this.text.length) {
      const before = this.text.slice(0, at);
      const line = before.split("\n").length;
      const column = [...before.slice(before.lastIndexOf("\n") + 1)].length + 1;
      place = `line ${line}, column ${column}`;
    }
    return new PyError("TOMLDecodeError", `${what} (at ${place})`);
  }

  private char(): string {
    return this.text.charAt(this.at);
  }

  private startsWith(expected: string): boolean {
    return this.text.startsWith(expected, this.at);
  }

  private skip(chars: string): void {
    while (this.at < this.text.length && chars.includes(this.char())) this.at += 1;
  }

  /** Goes to `end`, and refuses the first illegal character on the way. */
  private passOver(end: number, multiline: boolean): void {
    for (; this.at < end; this.at += 1) {
      if (isIllegal(this.char(), multiline)) {
        throw this.error(`Found invalid character ${pyRepr(this.char())}`);
      }
    }
  }

  private skipUntil(expected: string, multiline: boolean): void {
    const end = this.text.indexOf(expected, this.at);
    if (end < 0) throw this.error(`Expected ${pyRepr(expected)}`, this.text.length);
    this.passOver(end, multiline);
  }

  private skipComment(): void {
    if (this.char() !== "#") return;
    this.at += 1;
    const end = this.text.indexOf("\n", this.at);
    this.passOver(end < 0 ? this.text.length : end, false);
  }

  private skipCommentsAndSpace(): void {
    for (let before = -1; before !== this.at; ) {
      before = this.at;
      this.skip(SPACES_AND_LINE_END);
      this.skipComment();
    }
  }

  document(): PyDict {
    let header: Key = [];
    for (;;) {
      this.skip(SPACES);
      const char = this.char();
      if (char === "") break;
      if (char === "\n") {
        this.at += 1;
        continue;
      }
      if (BARE_KEY_CHARS.includes(char) || char === '"' || char === "'") {
        this.keyValue(header);
        this.skip(SPACES);
      } else if (char === "[") {
        this.flags.finalizePending();
        header = this.startsWith("[[") ? this.listHeader() : this.tableHeader();
        this.skip(SPACES);
      } else if (char !== "#") {
        throw this.error("Invalid statement");
      }
      this.skipComment();
      if (this.at >= this.text.length) break;
      if (this.char() !== "\n") {
        throw this.error("Expected newline or end of document after a statement");
      }
      this.at += 1;
    }
    return this.data;
  }

  /** Runs `change`, and says that a value is in the way where a key leads through no table. */
  private overwriting<T>(change: () => T): T {
    try {
      return change();
    } catch (error) {
      if (error instanceof NoTable) throw this.error("Cannot overwrite a value");
      throw error;
    }
  }

  private tableHeader(): Key {
    this.at += 1;
    this.skip(SPACES);
    const key = this.key();
    if (this.flags.is(key, "explicit") || this.flags.is(key, "frozen")) {
      throw this.error(`Cannot declare ${keyText(key)} twice`);
    }
    this.flags.set(key, "explicit");
    this.overwriting(() => nestAt(this.data, key));
    if (!this.startsWith("]")) {
      throw this.error("Expected ']' at the end of a table declaration");
    }
    this.at += 1;
    return key;
  }

  private listHeader(): Key {
    this.at += 2;
    this.skip(SPACES);
    const key = this.key();
    if (this.flags.is(key, "frozen")) {
      throw this.error(`Cannot mutate immutable namespace ${keyText(key)}`);
    }
    // The key now leads to another, empty table, and still cannot be opened as a table itself.
    this.flags.unsetAll(key);
    this.flags.set(key, "explicit");
    this.overwriting(() => appendNest(this.data, key));
    if (!this.startsWith("]]")) {
      throw this.error("Expected ']]' at the end of an array declaration");
    }
    this.at += 2;
    return key;
  }

  private keyValue(header: Key): void {
    const { key, value } = this.pair(0);
    const parent = [...header, ...key.slice(0, -1)];
    for (let end = 1; end < key.length; end += 1) {
      const above = [...header, ...key.slice(0, end)];
      if (this.flags.is(above, "explicit")) {
        throw this.error(`Cannot redefine namespace ${keyText(above)}`);
      }
      this.flags.addPending(above);
    }
    if (this.flags.is(parent, "frozen")) {
      throw this.error(`Cannot mutate immutable namespace ${keyText(parent)}`);
    }
    const table = this.overwriting(() => nestAt(this.data, parent));
    const last = key.at(-1) ?? "";
    if (table.has(last)) throw this.error("Cannot overwrite a value");
    if (isContainer(value)) this.flags.set([...header, ...key], "frozen");
    table.set(last, value);
  }

  private pair(depth: number): { key: Key; value: PyValue } {
    const key = this.key();
    if (this.char() !== "=") {
      throw this.error("Expected '=' after a key in a key/value pair");
    }
    this.at += 1;
    this.skip(SPACES);
    return { key, value: this.value(depth) };
  }

  private key(): Key {
    const key = [this.keyPart()];
    this.skip(SPACES);
    while (this.char() === ".") {
      this.at += 1;
      this.skip(SPACES);
      key.push(this.keyPart());
      if (key.length > MAX_KEY_PARTS) {
        throw new PyError(
          "RecursionError",
          `TOML key has more than the allowed ${MAX_KEY_PARTS} parts`
        );
      }
      this.skip(SPACES);
    }
    return key;
  }

  private keyPart(): string {
    const char = this.char();
    if (char !== "" && BARE_KEY_CHARS.includes(char)) {
      const start = this.at;
      this.skip(BARE_KEY_CHARS);
      return this.text.slice(start, this.at);
    }
    if (char === "'") return this.literalText();
    if (char === '"') return this.basicText(false);
    throw this.error("Invalid initial character for a key part");
  }

  private array(depth: number): PyValue[] {
    this.at += 1;
    const items: PyValue[] = [];
    for (;;) {
      this.skipCommentsAndSpace();
      if (this.startsWith("]")) break;
      items.push(this.value(depth));
      this.skipCommentsAndSpace();
      if (this.startsWith("]")) break;
      if (!this.startsWith(",")) throw this.error("Unclosed array");
      this.at += 1;
    }
    this.at += 1;
    return items;
  }

  private inlineTable(depth: number): PyDict {
    this.at += 1;
    const table = new PyDict();
    const flags = new Flags();
    this.skip(SPACES);
    if (this.startsWith("}")) {
      this.at += 1;
      return table;
    }
    for (;;) {
      const { key, value } = this.pair(depth);
      if (flags.is(key, "frozen")) {
        throw this.error(`Cannot mutate immutable namespace ${keyText(key)}`);
      }
      const nest = this.overwriting(() => nestAt(table, key.slice(0, -1), false));
      const last = key.at(-1) ?? "";
      if (nest.has(last)) throw this.error(`Duplicate inline table key ${pyRepr(last)}`);
      nest.set(last, value);
      this.skip(SPACES);
      if (this.startsWith("}")) break;
      if (!this.startsWith(",")) throw this.error("Unclosed inline table");
      if (isContainer(value)) flags.set(key, "frozen");
      this.at += 1;
      this.skip(SPACES);
    }
    this.at += 1;
    return table;
  }

  private literalText(): string {
    this.at += 1;
    const start = this.at;
    this.skipUntil("'", false);
    this.at += 1;
    return this.text.slice(start, this.at - 1);
  }

  private multilineText(quote: string): string {
    this.at += 3;
    if (this.startsWith("\n")) this.at += 1;
    let result: string;
    if (quote === "'") {
      const start = this.at;
      this.skipUntil("'''", true);
      result = this.text.slice(start, this.at);
      this.at += 3;
    } else {
      result = this.basicBody(true);
    }
    // Up to two more quotes before the closing three belong to the text.
    for (let more = 0; more < 2 && this.startsWith(quote); more += 1) {
      this.at += 1;
      result += quote;
    }
    return result;
  }

  private basicText(multiline: boolean): string {
    this.at += 1;
    return this.basicBody(multiline);
  }

  private basicBody(multiline: boolean): string {
    let result = "";
    let start = this.at;
    for (;;) {
      const char = this.char();
      if (char === "") throw this.error("Unterminated string");
      if (char === '"' && (!multiline || this.startsWith('"""'))) {
        result += this.text.slice(start, this.at);
        this.at += multiline ? 3 : 1;
        return result;
      }
      if (char === "\\") {
        result += this.text.slice(start, this.at) + this.escape(multiline);
        start = this.at;
        continue;
      }
      if (isIllegal(char, multiline)) throw this.error(`Illegal character ${pyRepr(char)}`);
      this.at += 1;
    }
  }

  private escape(multiline: boolean): string {
    // A character outside the first Unicode plane counts as one here, as in Python.
    const next = this.text.codePointAt(this.at + 1);
    const escape = `\\${next === undefined ? "" : String.fromCodePoint(next)}`;
    this.at += next === undefined ? 1 : escape.length;
    if (multiline && ["\\ ", "\\\t", "\\\n"].includes(escape)) {
      if (escape !== "\\\n") {
        this.skip(SPACES);
        if (this.at >= this.text.length) return "";
        if (this.char() !== "\n") throw this.error("Unescaped '\\' in a string");
        this.at += 1;
      }
      this.skip(SPACES_AND_LINE_END);
      return "";
    }
    if (escape === "\\u") return this.hexCharacter(4);
    if (escape === "\\U") return this.hexCharacter(8);
    const replaced = ESCAPES.get(escape);
    if (replaced === undefined) throw this.error("Unescaped '\\' in a string");
    return replaced;
  }

  private hexCharacter(length: number): string {
    const digits = this.text.slice(this.at, this.at + length);
    if (digits.length !== length || !/^[0-9a-fA-F]*$/.test(digits)) {
      throw this.error("Invalid hex value");
    }
    this.at += length;
    const code = Number.parseInt(digits, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      throw this.error("Escaped character is not a Unicode scalar value");
    }
    return String.fromCodePoint(code);
  }

  /** The value here. `depth` arrays and inline tables are around it. */
  private value(depth: number): PyValue {
    const char = this.char();
    if (char === '"') {
      return this.startsWith('"""') ? this.multilineText(char) : this.basicText(false);
    }
    if (char === "'") return this.startsWith("'''") ? this.multilineText(char) : this.literalText();
    if (this.startsWith("true")) {
      this.at += 4;
      return true;
    }
    if (this.startsWith("false")) {
      this.at += 5;
      return false;
    }
    if (char === "[" || char === "{") {
      if (depth >= MAX_DEPTH) {
        throw new Error(`TOML nested more than ${MAX_DEPTH} deep is not reproduced`);
      }
      return char === "[" ? this.array(depth + 1) : this.inlineTable(depth + 1);
    }
    this.refuseTime();
    return this.number();
  }

  /** Dates and times are read and refused. One that does not exist is an error in Python too. */
  private refuseTime(): void {
    DATE_TIME.lastIndex = this.at;
    const [, year, month, day] = DATE_TIME.exec(this.text) ?? [];
    if (year !== undefined && !isDate(Number(year), Number(month), Number(day))) {
      throw this.error("Invalid date or datetime");
    }
    LOCAL_TIME.lastIndex = this.at;
    if (year !== undefined || LOCAL_TIME.test(this.text)) {
      throw new Error("a date or time in a TOML document is not reproduced");
    }
  }

  private number(): PyValue {
    NUMBER.lastIndex = this.at;
    const found = NUMBER.exec(this.text);
    if (found) {
      this.at += found[0].length;
      const digits = found[0].replaceAll("_", "");
      if (found[1]) return Number(digits);
      // `0x1F`, `0o17` and `0b11` are written alike in both languages and have no limit.
      return /^0[xob]/.test(digits) ? BigInt(digits) : pyInt(digits);
    }
    const special = /^[+-]?(?:inf|nan)/.exec(this.text.slice(this.at, this.at + 4));
    if (!special) throw this.error("Invalid value");
    this.at += special[0].length;
    if (special[0].endsWith("nan")) return Number.NaN;
    return special[0].startsWith("-") ? -Infinity : Infinity;
  }
}

/** A key as Python writes it in a message: the tuple of its parts. */
function keyText(key: Key): string {
  return pyRepr(new PyTuple([...key]));
}

export function pyTomlLoads(text: string): PyDict {
  return new Reader(text.replaceAll("\r\n", "\n")).document();
}
