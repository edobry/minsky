/**
 * A test server that asks the kernel for a port must name the loopback address.
 *
 * `server.listen(0)` and `Bun.serve({ port: 0 })` with no host bind the wildcard
 * address. On macOS the kernel can hand such a listener a port number that
 * another program already holds on 127.0.0.1. A request to `127.0.0.1:<port>`
 * then reaches that program, because its socket is the more specific one, and
 * the test reads a stranger's answer. Bound to 127.0.0.1 itself, the listener
 * never gets a held port. `scripts/verify-loopback-port-collision.ts` shows both.
 *
 * This reads every tracked test file and `*.test-helpers.ts` file and fails on a
 * wildcard listener written as `listen(0, ...)`, `listen({ port: 0 })` or
 * `Bun.serve({ port: 0 })`. It does not see a port held in a variable, a
 * `listen()` with no arguments, or a listener in any other kind of helper file.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is the tracked tree itself */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");

/** Test files, and the `*.test-helpers.ts` files that hold listeners several of them share. */
const TEST_FILE = /\.(?:test|spec)\.tsx?$|\.test-helpers\.ts$/;

/** Files that may hold the pattern, each with its reason. */
const EXEMPT: Record<string, string> = {
  "tests/architecture/loopback-test-servers.test.ts": "this check, whose cases quote the pattern",
};

/** The text of a bracketed span that opens at `open`, brackets included. */
function span(text: string, open: number): string {
  const pairs: Record<string, string> = { "(": ")", "{": "}" };
  const opener = text[open] ?? "";
  const closer = pairs[opener] ?? "";
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === opener) depth++;
    else if (text[i] === closer && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** Top-level arguments of a call whose text is `(a, b, ...)`. */
function topLevelArguments(call: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of call.slice(1, -1)) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") out.push(current.trim());
  return out;
}

/**
 * What is written at the bracketed text's own level: everything inside a nested
 * bracket is dropped, so a word in a callback body is not read as a property.
 */
function ownLevel(bracketed: string): string {
  let depth = 0;
  let out = "";
  for (const ch of bracketed.slice(1, -1)) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth === 0) out += ch;
  }
  return out;
}

/**
 * A whole argument that is a host: a string literal, or a plain name (dots
 * allowed) that says it is a host or an address. A callback is neither, whatever
 * its body mentions.
 */
const IS_A_HOST = /^(?:["'`][^]*["'`]|[\w$.]*(?:host|addr|loopback)[\w$.]*)$/i;

const PORT_ZERO = /\bport\s*:\s*0\b/;

export function findWildcardListeners(path: string, text: string): string[] {
  if (path in EXEMPT) return [];
  const found: string[] = [];
  const lineOf = (index: number) => {
    let line = 1;
    for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
    return line;
  };

  for (const match of text.matchAll(/\.listen\(\s*0\s*[,)]/g)) {
    const open = match.index + ".listen".length;
    const second = topLevelArguments(span(text, open))[1];
    if (second === undefined || !IS_A_HOST.test(second)) {
      found.push(`${path}:${lineOf(match.index)}: listen(0) with no host`);
    }
  }

  for (const match of text.matchAll(/\.listen\(\s*\{/g)) {
    const options = ownLevel(span(text, match.index + match[0].length - 1));
    if (PORT_ZERO.test(options) && !/\bhost(?:name)?\b/.test(options)) {
      found.push(`${path}:${lineOf(match.index)}: listen({ port: 0 }) with no host`);
    }
  }

  for (const match of text.matchAll(/Bun\.serve(?:<[^>(]*>)?\(\s*\{/g)) {
    const options = ownLevel(span(text, match.index + match[0].length - 1));
    if (PORT_ZERO.test(options) && !/\bhostname\b/.test(options)) {
      found.push(`${path}:${lineOf(match.index)}: Bun.serve({ port: 0 }) with no hostname`);
    }
  }
  return found;
}

function trackedTestFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (!listed.success) throw new Error(`git ls-files failed: ${listed.stderr?.toString()}`);
  return listed.stdout
    .toString()
    .split("\0")
    .filter((path) => TEST_FILE.test(path));
}

describe("test servers on a kernel-chosen port", () => {
  test("every one names the loopback address", () => {
    const files = trackedTestFiles();
    expect(files.length).toBeGreaterThan(500);
    const found = files.flatMap((path) => {
      const full = join(REPO, path);
      // Tracked but deleted in the working tree.
      if (!existsSync(full)) return [];
      return findWildcardListeners(path, readFileSync(full, "utf8") as string);
    });
    expect(found).toEqual([]);
  });

  test.each([
    ["const s = app.listen(0, () => resolve(s));"],
    ["server.listen(0);"],
    ["server.listen(0, resolve);"],
    ["server.listen(\n  0,\n  async () => {\n    done();\n  }\n);"],
    ['const s = Bun.serve({ port: 0, fetch: () => new Response("ok") });'],
    ["Bun.serve({\n  port: 0,\n  fetch() {\n    return new Response();\n  },\n});"],
    // A callback that only mentions an address or a host names no host.
    ["server.listen(0, () => {\n  const addr = server.address();\n  resolve(addr);\n});"],
    ["server.listen(0, () => resolve(hostOf(server)));"],
    ["Bun.serve({ port: 0, fetch: (req) => new Response(new URL(req.url).hostname) });"],
    [
      "Bun.serve({\n  port: 0,\n  fetch(req) {\n    const { hostname } = new URL(req.url);\n    return new Response(hostname);\n  },\n});",
    ],
    ["server.listen({ port: 0 }, resolve);"],
  ])("flags %s", (source) => {
    expect(findWildcardListeners("x.test.ts", source)).toHaveLength(1);
  });

  test.each([
    ['server.listen(0, "127.0.0.1", () => resolve());'],
    ["server.listen(0, LOOPBACK, () => resolve(s));"],
    ["server.listen(0, host, resolve);"],
    ['server.listen(0, "::1", resolve);'],
    ["server.listen(port, () => resolve());"],
    ['Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });'],
    ["Bun.serve({ port, fetch });"],
    ["Bun.listen({ hostname: LOOPBACK, port: 0, socket: {} });"],
    ["Bun.serve({ hostname, port: 0, fetch });"],
    ["server.listen(0, options.host, resolve);"],
    ['server.listen({ port: 0, host: "127.0.0.1" }, resolve);'],
    [
      "Bun.serve({ port: 0, unix: socketPath, fetch: () => inner({ port: 0 }) });".replace(
        "unix: socketPath",
        "hostname: LOOPBACK"
      ),
    ],
  ])("allows %s", (source) => {
    expect(findWildcardListeners("x.test.ts", source)).toEqual([]);
  });

  test("reads shared test helpers as well as test files", () => {
    expect(TEST_FILE.test("a/b.test-helpers.ts")).toBe(true);
    expect(TEST_FILE.test("a/b.test.tsx")).toBe(true);
    expect(TEST_FILE.test("a/b.ts")).toBe(false);
  });

  test("reports the line of each listener", () => {
    const source = "\n\nserver.listen(0);\nBun.serve({ port: 0, fetch });\n";
    expect(findWildcardListeners("a/b.test.ts", source)).toEqual([
      "a/b.test.ts:3: listen(0) with no host",
      "a/b.test.ts:4: Bun.serve({ port: 0 }) with no hostname",
    ]);
  });
});
