/**
 * The character classes of Python 3.13, written for a JavaScript regular expression with the `v`
 * flag.
 *
 * Python 3.13 knows Unicode 15.1 and the running JavaScript engine knows a later version, so a
 * property such as `\p{L}` matches letters here that Python does not know yet. `ADDED` lists the
 * letters, digits, numbers and other printable characters that Unicode added from 16.0 to 17.0,
 * the version of Bun 1.5.0, and each class leaves them out.
 *
 * The check `unicode.classes` compares every class with Python's over all 1,114,112 code points,
 * in CI against a recording. An engine that learns a newer Unicode version fails it, and the
 * difference it prints is what this table then lacks.
 */
const ADDED: readonly (readonly [number, number])[] = [
  [0x088f, 0x088f],
  [0x0897, 0x0897],
  [0x0c5c, 0x0c5c],
  [0x0cdc, 0x0cdc],
  [0x1acf, 0x1add],
  [0x1ae0, 0x1aeb],
  [0x1b4e, 0x1b4f],
  [0x1b7f, 0x1b7f],
  [0x1c89, 0x1c8a],
  [0x20c1, 0x20c1],
  [0x2427, 0x2429],
  [0x2b96, 0x2b96],
  [0x31e4, 0x31e5],
  [0xa7cb, 0xa7cf],
  [0xa7d2, 0xa7d2],
  [0xa7d4, 0xa7d4],
  [0xa7da, 0xa7dc],
  [0xa7f1, 0xa7f1],
  [0xfbc3, 0xfbd2],
  [0xfd90, 0xfd91],
  [0xfdc8, 0xfdce],
  [0x105c0, 0x105f3],
  [0x10940, 0x10959],
  [0x10d40, 0x10d65],
  [0x10d69, 0x10d85],
  [0x10d8e, 0x10d8f],
  [0x10ec2, 0x10ec7],
  [0x10ed0, 0x10ed8],
  [0x10efa, 0x10efc],
  [0x11380, 0x11389],
  [0x1138b, 0x1138b],
  [0x1138e, 0x1138e],
  [0x11390, 0x113b5],
  [0x113b7, 0x113c0],
  [0x113c2, 0x113c2],
  [0x113c5, 0x113c5],
  [0x113c7, 0x113ca],
  [0x113cc, 0x113d5],
  [0x113d7, 0x113d8],
  [0x113e1, 0x113e2],
  [0x116d0, 0x116e3],
  [0x11b60, 0x11b67],
  [0x11bc0, 0x11be1],
  [0x11bf0, 0x11bf9],
  [0x11db0, 0x11ddb],
  [0x11de0, 0x11de9],
  [0x11f5a, 0x11f5a],
  [0x13460, 0x143fa],
  [0x16100, 0x16139],
  [0x16d40, 0x16d79],
  [0x16ea0, 0x16eb8],
  [0x16ebb, 0x16ed3],
  [0x16ff2, 0x16ff6],
  [0x187f8, 0x187ff],
  [0x18cff, 0x18cff],
  [0x18d09, 0x18d1e],
  [0x18d80, 0x18df2],
  [0x1cc00, 0x1ccfc],
  [0x1cd00, 0x1ceb3],
  [0x1ceba, 0x1ced0],
  [0x1cee0, 0x1cef0],
  [0x1e5d0, 0x1e5fa],
  [0x1e5ff, 0x1e5ff],
  [0x1e6c0, 0x1e6de],
  [0x1e6e0, 0x1e6f5],
  [0x1e6fe, 0x1e6ff],
  [0x1f6d8, 0x1f6d8],
  [0x1f777, 0x1f77a],
  [0x1f8b2, 0x1f8bb],
  [0x1f8c0, 0x1f8c1],
  [0x1f8d0, 0x1f8d8],
  [0x1fa54, 0x1fa57],
  [0x1fa89, 0x1fa8a],
  [0x1fa8e, 0x1fa8f],
  [0x1fabe, 0x1fabe],
  [0x1fac6, 0x1fac6],
  [0x1fac8, 0x1fac8],
  [0x1facd, 0x1facd],
  [0x1fadc, 0x1fadc],
  [0x1fadf, 0x1fadf],
  [0x1fae9, 0x1faea],
  [0x1faef, 0x1faef],
  [0x1fbcb, 0x1fbef],
  [0x1fbfa, 0x1fbfa],
  [0x2b73a, 0x2b73f],
  [0x2cea2, 0x2cead],
  [0x323b0, 0x33479],
];

const ADDED_CLASS = `[${ADDED.map(
  ([from, to]) => `\\u{${from.toString(16)}}-\\u{${to.toString(16)}}`
).join("")}]`;

/** `\d` of a str pattern: any decimal digit, not only 0 to 9. */
export const PY_DIGIT = `[\\p{Nd}--${ADDED_CLASS}]`;
/** `\w` of a str pattern: what `str.isalnum` accepts, and the underscore. */
export const PY_WORD = `[[\\p{L}\\p{N}_]--${ADDED_CLASS}]`;
/** The same as an expression for one character. The engine prepares it some 100 times faster. */
export const PY_ONE_WORD = `(?!${ADDED_CLASS})[\\p{L}\\p{N}_]`;
/** `\s` of a str pattern, and the characters `str.strip()` removes: what `str.isspace` accepts. */
export const PY_SPACE = "[\\t-\\r\\x1c-\\x20\\x85\\p{Z}]";
/** What `str.isprintable` accepts: `repr` writes these as they are and escapes the others. */
export const PY_PRINTABLE = `[[[^\\p{C}\\p{Z}]--${ADDED_CLASS}]\\x20]`;

/**
 * The characters a letter matches under `re.I`, for the ASCII letters that match more than their
 * two cases. JavaScript's own `i` flag has the same two for `k` and `s`, and none for `i`.
 */
export const PY_CASE_VARIANTS: Readonly<Record<string, readonly number[]>> = {
  i: [0x130, 0x131],
  k: [0x212a],
  s: [0x17f],
};
