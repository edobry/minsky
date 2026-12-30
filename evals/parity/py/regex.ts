/**
 * Python's `re` for str patterns: `match`, `search`, `fullmatch`, `findall`, `sub` and `split`.
 *
 *   const RESULT = pyRegex(String.raw`^--- (PASS|FAIL): (.+)$`, { multiline: true });
 *
 * The pattern is written as Python writes it. It is read into a tree and written out again as a
 * JavaScript expression that means the same, because the same text means something else to
 * JavaScript:
 *   - `\d`, `\w`, `\s` and `\b` go by Unicode, with the characters Python 3.13 knows;
 *   - `$` also matches before a last newline;
 *   - a line ends at `\n` alone, for `^` and `$` with `re.M` and for `.`, where JavaScript also
 *     takes `\r`, U+2028 and U+2029;
 *   - `\B` matches nowhere in an empty text;
 *   - `re.I` matches `İ` and `ı` for `i`.
 * The matching itself is JavaScript's. Both engines try the alternatives of a pattern in the same
 * order and go back the same way, so the first match one finds is the one the other finds.
 *
 * Refused with a plain Error instead of a guess, when the pattern is read:
 *   - lookbehind, named groups, backreferences, inline flags, comments, conditional and atomic
 *     groups, possessive quantifiers, a count of 4,294,967,295 or more;
 *   - the escapes `\A`, `\N{...}`, `[\b]` and octal ones;
 *   - a capturing group inside a repeated part or a negative lookahead: the two engines forget
 *     what it took at different moments;
 *   - repeating something that can match nothing: they leave such a loop at different moments;
 *   - with `ignoreCase`, any character that is not ASCII.
 * And when it is used:
 *   - a text of more than 2,000,000 UTF-16 units. JavaScript's engine gives up on one long match
 *     and says that there is none; the shortest text it did so on, in a search for such texts,
 *     had 3,728,272 units;
 *   - `findall`, `sub` and `split` with a pattern that can match nothing and something, where the
 *     two engines go on from an empty match differently;
 *   - `split` with a pattern that has a group, and `sub` with a replacement that holds a backslash.
 */
import {
  canBeEmpty,
  groupCount,
  isAlwaysEmpty,
  type Node,
  readPattern,
  type SetItem,
} from "./regex-syntax";
import { PY_CASE_VARIANTS, PY_DIGIT, PY_ONE_WORD, PY_SPACE, PY_WORD } from "./unicode";
import { PyTuple, type PyValue } from "./values";

export interface PyRegexFlags {
  /** `re.M`. */
  readonly multiline?: boolean;
  /** `re.I`. */
  readonly ignoreCase?: boolean;
}

const LAST_ASCII = 0x7f;
const LONGEST_TEXT = 2_000_000;

function refuseLong(text: string): void {
  if (text.length <= LONGEST_TEXT) return;
  throw new Error(`matching a text of ${text.length} UTF-16 units is not reproduced`);
}

const CLASSES = { d: PY_DIGIT, w: PY_WORD, s: PY_SPACE, D: PY_DIGIT, W: PY_WORD, S: PY_SPACE };

const IS_START = "(?<![^])";
const IS_END = "(?![^])";
const IS_BOUNDARY =
  `(?:(?<=${PY_ONE_WORD})(?!${PY_ONE_WORD})|` + `(?<!${PY_ONE_WORD})(?=${PY_ONE_WORD}))`;
/** `\B` in Python 3.13: no boundary, and a character on at least one side. */
const IS_NO_BOUNDARY = `(?!${IS_BOUNDARY})(?:(?<=[^])|(?=[^]))`;

function character(code: number): string {
  return `\\u{${code.toString(16)}}`;
}

class Writer {
  constructor(
    private readonly pattern: string,
    private readonly flags: PyRegexFlags
  ) {}

  private refuse(what: string): never {
    throw new Error(`${what} is not reproduced: the Python pattern ${this.pattern}`);
  }

  /** The members of a range, with every other character `re.I` lets match one of them. */
  private range(from: number, to: number): string {
    const plain = from === to ? character(from) : `${character(from)}-${character(to)}`;
    if (!this.flags.ignoreCase) return plain;
    if (to > LAST_ASCII) this.refuse("a character outside ASCII with ignoreCase");
    let more = "";
    for (let code = from; code <= to; code += 1) {
      const char = String.fromCodePoint(code);
      const lower = char.toLowerCase();
      if (lower === char.toUpperCase()) continue;
      more += lower + char.toUpperCase();
      more += (PY_CASE_VARIANTS[lower] ?? []).map(character).join("");
    }
    return plain + more;
  }

  private setItem(item: SetItem): string {
    if (!("escape" in item)) return this.range(item.from, item.to);
    const { escape } = item;
    const negative = escape === "D" || escape === "W" || escape === "S";
    return negative ? `[^${CLASSES[escape]}]` : CLASSES[escape];
  }

  private at(where: Extract<Node, { kind: "at" }>["where"]): string {
    switch (where) {
      case "^":
        return this.flags.multiline ? "(?<![^\\n])" : IS_START;
      case "$":
        return this.flags.multiline ? "(?![^\\n])" : `(?=\\n?${IS_END})`;
      case "Z":
        return IS_END;
      case "b":
        return IS_BOUNDARY;
      case "B":
        return IS_NO_BOUNDARY;
    }
  }

  write(node: Node): string {
    switch (node.kind) {
      case "any":
        return "[^\\n]";
      case "at":
        return this.at(node.where);
      case "choice":
        return node.branches.map((branch) => this.write(branch)).join("|");
      case "group":
        return `(${node.captures ? "" : "?:"}${this.write(node.body)})`;
      case "look":
        if (node.negative && groupCount(node.body) > 0) {
          this.refuse("a capturing group in a negative lookahead");
        }
        return `(?${node.negative ? "!" : "="}${this.write(node.body)})`;
      case "repeat": {
        if (groupCount(node.body) > 0) this.refuse("a capturing group in a repeated part");
        if (canBeEmpty(node.body)) this.refuse("repeating something that can match nothing");
        const times = `{${node.min},${node.max ?? ""}}`;
        return `(?:${this.write(node.body)})${times}${node.lazy ? "?" : ""}`;
      }
      case "sequence":
        return node.items
          .map((item) => (item.kind === "choice" ? `(?:${this.write(item)})` : this.write(item)))
          .join("");
      case "set": {
        const items = node.items.map((item) => this.setItem(item));
        // A class that stands alone needs no set around it, which the engine prepares faster.
        if (!node.negated && node.items.length === 1 && items[0]?.startsWith("[")) return items[0];
        return `[${node.negated ? "^" : ""}${items.join("")}]`;
      }
    }
  }
}

/** One match. Group 0 is the whole of it. */
export class PyMatch {
  constructor(private readonly found: RegExpExecArray) {}

  /** `match.group(index)`: the text the group took, or null when it took no part. */
  group(index = 0): string | null {
    if (index < 0 || index >= this.found.length) throw new Error(`there is no group ${index}`);
    return this.found[index] ?? null;
  }

  /** `match.group(index)` of a group that takes part in every match of its pattern. */
  text(index = 0): string {
    const text = this.group(index);
    if (text === null) throw new Error(`group ${index} took no part in this match`);
    return text;
  }

  /** `match.groups()`. */
  groups(): (string | null)[] {
    return Array.from({ length: this.found.length - 1 }, (_, index) => this.group(index + 1));
  }
}

export class PyPattern {
  private readonly anywhere: RegExp;
  private readonly here: RegExp;
  private readonly whole: RegExp;
  private readonly groupsHeld: number;
  private readonly steps: boolean;

  constructor(
    readonly pattern: string,
    readonly flags: PyRegexFlags = {}
  ) {
    const tree = readPattern(pattern);
    const source = new Writer(pattern, flags).write(tree);
    this.anywhere = new RegExp(source, "gv");
    this.here = new RegExp(source, "yv");
    this.whole = new RegExp(`(?:${source})${IS_END}`, "yv");
    this.groupsHeld = groupCount(tree);
    this.steps = !canBeEmpty(tree) || isAlwaysEmpty(tree);
  }

  private first(expression: RegExp, text: string): PyMatch | null {
    refuseLong(text);
    expression.lastIndex = 0;
    const found = expression.exec(text);
    return found === null ? null : new PyMatch(found);
  }

  /** `pattern.match(text)`: a match that starts at the first character. */
  match(text: string): PyMatch | null {
    return this.first(this.here, text);
  }

  /** `pattern.search(text)`: the first match anywhere. */
  search(text: string): PyMatch | null {
    return this.first(this.anywhere, text);
  }

  /** `pattern.fullmatch(text)`: a match that takes the whole text. */
  fullmatch(text: string): PyMatch | null {
    return this.first(this.whole, text);
  }

  private all(text: string): RegExpExecArray[] {
    if (!this.steps) {
      throw new Error(
        `going through the matches of a pattern that can match nothing and something is not ` +
          `reproduced: ${this.pattern}`
      );
    }
    refuseLong(text);
    this.anywhere.lastIndex = 0;
    return [...text.matchAll(this.anywhere)];
  }

  /**
   * `pattern.findall(text)`, in the shape Python gives it: for each match the whole of it, or what
   * its one group took, or a tuple of what its groups took. A group that took no part gives an
   * empty str. The two methods below give the same with the type ported code can go on with.
   */
  findall(text: string): PyValue[] {
    if (this.groupsHeld < 2) return this.findallTexts(text);
    return this.findallGroups(text).map((groups) => new PyTuple(groups));
  }

  /** `findall` for a pattern with one group or none. */
  findallTexts(text: string): string[] {
    if (this.groupsHeld > 1) throw new Error("the pattern has several groups: use findallGroups");
    return this.all(text).map((found) => found[this.groupsHeld] ?? "");
  }

  /** `findall` for a pattern with several groups: what each took, match by match. */
  findallGroups(text: string): string[][] {
    if (this.groupsHeld < 2) throw new Error("the pattern has one group or none: use findallTexts");
    return this.all(text).map((found) =>
      Array.from({ length: this.groupsHeld }, (_, index) => found[index + 1] ?? "")
    );
  }

  /** `pattern.sub(replacement, text)` for a replacement that is plain text. */
  sub(replacement: string, text: string): string {
    if (replacement.includes("\\")) throw new Error("a replacement template is not reproduced");
    return this.between(text).join(replacement);
  }

  /** `pattern.split(text)` for a pattern without a capturing group. */
  split(text: string): string[] {
    if (this.groupsHeld > 0) throw new Error("split by a pattern with a group is not reproduced");
    return this.between(text);
  }

  private between(text: string): string[] {
    const pieces: string[] = [];
    let start = 0;
    for (const found of this.all(text)) {
      pieces.push(text.slice(start, found.index));
      start = found.index + found[0].length;
    }
    pieces.push(text.slice(start));
    return pieces;
  }
}

/** `re.compile(pattern, flags)`. */
export function pyRegex(pattern: string, flags: PyRegexFlags = {}): PyPattern {
  return new PyPattern(pattern, flags);
}
