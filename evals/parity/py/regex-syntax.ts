/**
 * Reads a pattern in the syntax of Python's `re` module into a tree, for `regex.ts`.
 *
 * It reads the constructs `regex.ts` can translate exactly and throws a plain Error for anything
 * else, a pattern Python itself refuses included.
 */

export type SetEscape = "d" | "D" | "w" | "W" | "s" | "S";

export type SetItem =
  | { readonly from: number; readonly to: number }
  | { readonly escape: SetEscape };

export type Node =
  | { readonly kind: "any" }
  | { readonly kind: "at"; readonly where: "^" | "$" | "b" | "B" | "Z" }
  | { readonly kind: "choice"; readonly branches: readonly Node[] }
  | { readonly kind: "group"; readonly body: Node; readonly captures: boolean }
  | { readonly kind: "look"; readonly body: Node; readonly negative: boolean }
  | {
      readonly kind: "repeat";
      readonly body: Node;
      readonly min: number;
      /** null for no upper limit. */
      readonly max: number | null;
      readonly lazy: boolean;
    }
  | { readonly kind: "sequence"; readonly items: readonly Node[] }
  | { readonly kind: "set"; readonly negated: boolean; readonly items: readonly SetItem[] };

const CONTROL_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};
/** How many hex digits follow each of these. */
const HEX_ESCAPES: Readonly<Record<string, number>> = { x: 2, u: 4, U: 8 };
const LAST_CODE_POINT = 0x10ffff;
/** Python refuses a count this large and larger ones. */
const COUNT_LIMIT = 4_294_967_295;
/** Far more than a pattern written by hand has. Python's own limit is that of its stack. */
const DEEPEST_GROUP = 50;

function isSetEscape(char: string): char is SetEscape {
  return char.length === 1 && "dDwWsS".includes(char);
}

function codeOf(char: string): number {
  return char.codePointAt(0) ?? 0;
}

function literal(code: number): Node {
  return { kind: "set", negated: false, items: [{ from: code, to: code }] };
}

class Reader {
  private readonly chars: readonly string[];
  private at = 0;
  private depth = 0;

  constructor(private readonly pattern: string) {
    this.chars = [...pattern];
  }

  refuse(what: string): never {
    throw new Error(`${what} in the Python pattern ${JSON.stringify(this.pattern)}`);
  }

  private peek(ahead = 0): string {
    return this.chars[this.at + ahead] ?? "";
  }

  private take(): string {
    const char = this.peek();
    if (char === "") this.refuse("an unfinished construct");
    this.at += 1;
    return char;
  }

  private takeIf(char: string): boolean {
    if (this.peek() !== char) return false;
    this.at += 1;
    return true;
  }

  whole(): Node {
    const node = this.choice();
    if (this.at < this.chars.length) this.refuse("an unbalanced ')'");
    return node;
  }

  private choice(): Node {
    const branches = [this.sequence()];
    while (this.takeIf("|")) branches.push(this.sequence());
    const [only] = branches;
    return branches.length === 1 && only ? only : { kind: "choice", branches };
  }

  private sequence(): Node {
    const items: Node[] = [];
    while (this.peek() !== "" && this.peek() !== "|" && this.peek() !== ")") {
      const node = this.single();
      const times = this.quantifier();
      if (times === null) {
        items.push(node);
        continue;
      }
      if (node.kind === "at") this.refuse("nothing to repeat");
      if (this.peek() === "+") this.refuse("an unsupported possessive quantifier");
      const lazy = this.takeIf("?");
      if (this.quantifier() !== null) this.refuse("a repeated quantifier");
      items.push({ kind: "repeat", body: node, ...times, lazy });
    }
    return { kind: "sequence", items };
  }

  /** The quantifier at this place, or null. A `{` that starts none is a plain character. */
  private quantifier(): { min: number; max: number | null } | null {
    if (this.takeIf("*")) return { min: 0, max: null };
    if (this.takeIf("+")) return { min: 1, max: null };
    if (this.takeIf("?")) return { min: 0, max: 1 };
    const rest = this.chars.slice(this.at).join("");
    const counted = /^\{([0-9]*)(,?)([0-9]*)\}/.exec(rest);
    if (counted === null || counted[0] === "{}") return null;
    this.at += counted[0].length;
    const [, low = "", comma = "", high = ""] = counted;
    const min = low === "" ? 0 : Number(low);
    const upper = comma === "" ? low : high;
    const max = upper === "" ? null : Number(upper);
    if (min >= COUNT_LIMIT || (max ?? 0) >= COUNT_LIMIT) this.refuse("a count that is too large");
    if (max !== null && max < min) this.refuse("a quantifier whose limits are swapped");
    return { min, max };
  }

  private single(): Node {
    const char = this.take();
    switch (char) {
      case ".":
        return { kind: "any" };
      case "^":
      case "$":
        return { kind: "at", where: char };
      case "(":
        return this.group();
      case "[":
        return this.set();
      case "\\":
        return this.escape();
      case "*":
      case "+":
      case "?":
        return this.refuse("nothing to repeat");
      case "{":
        this.at -= 1;
        if (this.quantifier() !== null) this.refuse("nothing to repeat");
        this.at += 1;
        return literal(codeOf(char));
      default:
        return literal(codeOf(char));
    }
  }

  private group(): Node {
    let kind = "";
    if (this.takeIf("?")) {
      kind = this.take();
      if (!":=!".includes(kind)) this.refuse(`an unsupported group (?${kind}`);
    }
    this.depth += 1;
    if (this.depth > DEEPEST_GROUP) this.refuse("groups nested too deep");
    const body = this.choice();
    this.depth -= 1;
    if (!this.takeIf(")")) this.refuse("an unfinished group");
    if (kind === "=" || kind === "!") return { kind: "look", body, negative: kind === "!" };
    return { kind: "group", body, captures: kind === "" };
  }

  private escape(): Node {
    const char = this.peek();
    if (char === "b" || char === "B" || char === "Z") {
      this.at += 1;
      return { kind: "at", where: char };
    }
    const item = this.escapedItem();
    return { kind: "set", negated: false, items: [item] };
  }

  /** What follows a backslash and stands for characters, in a set and outside one alike. */
  private escapedItem(): SetItem {
    const char = this.take();
    if (isSetEscape(char)) return { escape: char };
    const control = CONTROL_ESCAPES[char];
    if (control !== undefined) return { from: control, to: control };
    const digits = HEX_ESCAPES[char];
    if (digits !== undefined) {
      const text = this.chars.slice(this.at, this.at + digits).join("");
      const code = /^[0-9a-fA-F]+$/.test(text) ? Number.parseInt(text, 16) : Number.NaN;
      if (text.length !== digits || !(code <= LAST_CODE_POINT)) this.refuse(`a bad \\${char}`);
      this.at += digits;
      return { from: code, to: code };
    }
    if (/^[0-9A-Za-z]$/.test(char)) this.refuse(`an unsupported escape \\${char}`);
    return { from: codeOf(char), to: codeOf(char) };
  }

  private setItem(): SetItem {
    const char = this.take();
    return char === "\\" ? this.escapedItem() : { from: codeOf(char), to: codeOf(char) };
  }

  private set(): Node {
    const negated = this.takeIf("^");
    const items: SetItem[] = [];
    // A `]` that comes first is a member and does not close the set.
    while (items.length === 0 || this.peek() !== "]") {
      const first = this.setItem();
      if (this.peek() !== "-" || this.peek(1) === "]" || this.peek(1) === "") {
        items.push(first);
        continue;
      }
      this.at += 1;
      const last = this.setItem();
      if ("escape" in first || "escape" in last || last.from < first.from) {
        this.refuse("a bad character range");
      }
      items.push({ from: first.from, to: last.from });
    }
    this.at += 1;
    return { kind: "set", negated, items };
  }
}

export function readPattern(pattern: string): Node {
  return new Reader(pattern).whole();
}

/** How many capturing groups the node holds, itself included. */
export function groupCount(node: Node): number {
  const total = (nodes: readonly Node[]) =>
    nodes.reduce((count, item) => count + groupCount(item), 0);
  switch (node.kind) {
    case "group":
      return (node.captures ? 1 : 0) + groupCount(node.body);
    case "look":
    case "repeat":
      return groupCount(node.body);
    case "choice":
      return total(node.branches);
    case "sequence":
      return total(node.items);
    default:
      return 0;
  }
}

/** Whether some text the node matches is empty. */
export function canBeEmpty(node: Node): boolean {
  switch (node.kind) {
    case "at":
    case "look":
      return true;
    case "group":
      return canBeEmpty(node.body);
    case "repeat":
      return node.min === 0 || canBeEmpty(node.body);
    case "choice":
      return node.branches.some(canBeEmpty);
    case "sequence":
      return node.items.every(canBeEmpty);
    default:
      return false;
  }
}

/** Whether every text the node matches is empty. */
export function isAlwaysEmpty(node: Node): boolean {
  switch (node.kind) {
    case "at":
    case "look":
      return true;
    case "group":
      return isAlwaysEmpty(node.body);
    case "repeat":
      return node.max === 0 || isAlwaysEmpty(node.body);
    case "choice":
      return node.branches.every(isAlwaysEmpty);
    case "sequence":
      return node.items.every(isAlwaysEmpty);
    default:
      return false;
  }
}
