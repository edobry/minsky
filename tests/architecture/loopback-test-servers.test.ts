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
 * This reads every tracked test file and fails on a wildcard listener.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is the tracked tree itself */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");

const TEST_FILE = /\.(?:test|spec)\.tsx?$/;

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

/** A string literal, or a name that says it is a host or an address. */
const NAMES_A_HOST = /^["'`]|host|addr|loopback/i;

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
    const args = topLevelArguments(span(text, open));
    const second = args[1];
    if (second === undefined || !NAMES_A_HOST.test(second)) {
      found.push(`${path}:${lineOf(match.index)}: listen(0) with no host`);
    }
  }

  for (const match of text.matchAll(/Bun\.serve(?:<[^>(]*>)?\(\s*\{/g)) {
    const options = span(text, match.index + match[0].length - 1);
    if (/\bport:\s*0\b/.test(options) && !/\bhostname\b/.test(options)) {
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
  ])("allows %s", (source) => {
    expect(findWildcardListeners("x.test.ts", source)).toEqual([]);
  });

  test("reports the line of each listener", () => {
    const source = "\n\nserver.listen(0);\nBun.serve({ port: 0, fetch });\n";
    expect(findWildcardListeners("a/b.test.ts", source)).toEqual([
      "a/b.test.ts:3: listen(0) with no host",
      "a/b.test.ts:4: Bun.serve({ port: 0 }) with no hostname",
    ]);
  });
});
