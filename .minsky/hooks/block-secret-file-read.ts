#!/usr/bin/env bun
// PreToolUse hook: block shell commands (`SHELL_COMMAND_TOOL_NAMES`) that read a
// known-secret-bearing file with a value-EMITTING reader (mt#3282).
//
// Shell output is persisted to the on-disk transcript AND sent to the model
// provider, so anything a command prints is durable and has already left the
// machine by the time anyone notices. The existing prose rule
// (`terminal-command-best-practices.mdc §Secret handling`) forbids putting a
// secret VARIABLE in an output position — but a file read has no secret
// variable; the secret is inside the command's OUTPUT. That gap is how this
// class kept recurring after its prose fix shipped:
//
//   R1 2026-07-13 (mt#2738) — `${K:-NO}` printed a Pulumi token.
//   R2 2026-07-28 (mt#3282) — a credential-mint success body printed the token.
//   R3 2026-08-01          — `grep <config> | sed 's/postgres:\/\/.*//'` printed
//                            a prod Postgres password: the value uses the
//                            `postgresql://` scheme, so the redaction matched
//                            NOTHING and passed its input through verbatim.
//   R4 2026-08-11 (mt#4017, ask#8065) — `bun ./scripts/drizzle-config-loader.ts`,
//                            run directly to check DB access, printed the same
//                            Supabase pooler password as R3 (second exposure of
//                            that credential in 11 days). No secret-bearing PATH
//                            appears in that command at all — the credential
//                            arrives in the script's OUTPUT, not from reading a
//                            file. See §Script invocations below.
//
// R3 is why this guard denies the READ rather than trying to scrub the output:
// a hand-written redaction that matches nothing is indistinguishable from one
// that worked, so a filter downstream of the read is not a mitigation
// (memory mem#808). The other shipped mechanism — the transcript-ingest
// credential scrubber — is also downstream: it protects the DB copy only, not
// the on-disk transcript or the provider round-trip. This guard is the
// command-side tier neither of those covers.
//
// Deliberately NOT calibration-first. The mt#2263 / ADR-024 detection ladder
// governs `UserPromptSubmit` guidance hooks that match trigger phrases in the
// agent's own prose, where paraphrase-recall is the hard problem. This guard
// matches a structured command string against a fixed path list — no paraphrase
// axis. Its precedent is `check-guessed-session-path` and `block-git-gh-cli`,
// both deny-from-day-one. The cost asymmetry agrees: a false positive costs one
// retry with `grep -c`; a miss costs a credential that cannot be recalled.
//
// ## Script invocations (mt#4017, R4)
//
// R4 is the same matcher CLASS as the file-read check above, not a new guard:
// a fixed list of secret-EMITTING scripts, matched against a structured
// command string, no paraphrase axis — the reasoning two paragraphs up
// transfers without modification. `SECRET_EMITTING_SCRIPT_PATTERNS` /
// `findSecretScriptInvocations` below deny a direct invocation of a script
// whose stdout is a credential BY DESIGN (currently just
// `scripts/drizzle-config-loader.ts`), the same way the check above denies a
// reader+secret-path pair. There is no "sanctioned invocation" carve-out here:
// this guard only ever sees shell tool calls an AGENT issues —
// the one sanctioned caller (`drizzle.pg.config.ts`) invokes the script via a
// Node/Bun subprocess (`execSync`) from INSIDE a drizzle-kit process, never as
// a tool call, so it is structurally invisible here and unaffected by this
// extension.
//
// Fail-open: any error allows the call (exit 0). Override:
// MINSKY_ALLOW_SECRET_FILE_READ=1 (covers both the file-read and
// script-invocation checks — one guard, one override).
//
// Also matches the native `Read` tool, for the protected folder, the key files
// and the explicit list of names (mt#6054), and the native `Grep` tool when it
// prints content from one of them (mt#6270). Minsky's own two file readers and
// two searchers are judged the same way: see §Minsky's own file readers below.
//
// mt#6270 also added `pgrep -l` with `-f`, and the environment dump (`env` and
// `printenv`): see §Environment dumps below.
//
// @see mt#3282 — this guard
// @see mt#4017 — the script-invocation (command-OUTPUT) extension
// @see mt#3850 — the process-listing (argv-column) extension
// @see mt#4570 — the vendor-CLI env-var-dump extension (R5)
// @see mt#2763 — the prose rule + ingest scrubber this is the missing tier of
// @see .minsky/hooks/check-guessed-session-path.ts — PreToolUse deny template
// @see docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md — D1/D2

import { collectStrings, commandStartDirectory, MONITOR_TOOL, readInput } from "./types";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import type { ToolHookInput, HookOutput } from "./types";
import type { DispatchContext, GuardOutcome } from "./registry";
import { stripSurroundingQuotes } from "./command-shape";

/** Override env var: set to "1"/"true"/"yes" to allow reading a secret-bearing file. */
export const OVERRIDE_ENV_VAR = "MINSKY_ALLOW_SECRET_FILE_READ";

/**
 * Paths whose CONTENT is credential material by construction.
 *
 * Deliberately a short, explicit list rather than a heuristic. A wide v1 that
 * over-fires gets overridden into irrelevance, so a match here should be
 * near-certainly a real hit. Widening later is cheap; earning back trust after
 * noise is not.
 *
 * The admission criterion is that reading the file EMITS a credential — NOT that
 * holding secrets is the file's whole purpose (mt#4159). That narrower phrasing
 * stood here for two guard extensions and never described the list: `.npmrc` is
 * a package-registry config that conventionally carries an auth token, `.netrc`
 * is a machine-defaults file that conventionally carries a login, and `.mcp.json`
 * is an MCP server declaration that conventionally carries `headers.Authorization`
 * and `env` blocks. All three are config files first. Read literally, the old
 * criterion rejects every one of them, which is what kept `.mcp.json` off the
 * list until a routine read of it printed a live bearer token into a transcript.
 */
export const EXPLICIT_SECRET_PATH_PATTERNS: readonly RegExp[] = [
  // Minsky's own config — holds `connectionString`, provider apiKeys (mt#2864
  // found all four live API keys leaked into transcripts from this file).
  /(^|\/)\.config\/minsky\/config\.ya?ml\b/,
  // Conventional env files: `.env`, `.env.local`, `.env.production`, ...
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)\.env(\.[\w.-]+)?[\s'"]/,
  // MCP client config — server declarations carry `headers.Authorization`
  // bearer tokens and `env` blocks (mt#4159). Anchored at a path separator so
  // `foo.mcp.json` does not match.
  /(^|\/)\.mcp\.json\b/,
  // Cloud / VCS credential stores.
  /(^|\/)\.aws\/credentials\b/,
  /(^|\/)\.netrc\b/,
  /(^|\/)\.npmrc\b/,
  /(^|\/)\.pgpass\b/,
  // Private keys.
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)\b/,
  /\.pem\b/,
  /\.p12\b/,
];

/**
 * Anything self-describing as a credential/secret store.
 *
 * Split out from the explicit list above (mt#3703) because it is the ONLY entry
 * that matches by NAME RESEMBLANCE rather than by naming a specific known file,
 * and so the only one that can match something that is not a secret at all. The
 * carve-out in {@link isSecretPath} applies to this pattern alone; the explicit
 * patterns keep matching unconditionally.
 */
export const GENERIC_SECRET_NAME_PATTERN =
  /(^|\/)[\w.-]*(credential|secret)[\w.-]*(\.(ya?ml|json|env|txt|conf))?\b/i;

/** Back-compat: the full set, explicit entries first. */
export const SECRET_PATH_PATTERNS: readonly RegExp[] = [
  ...EXPLICIT_SECRET_PATH_PATTERNS,
  GENERIC_SECRET_NAME_PATTERN,
];

/**
 * Extensions that mark a token as PROGRAM SOURCE rather than a credential store.
 *
 * The generic pattern's extension group is optional and `\b` matches at a `/`, so
 * `packages/domain/src/credentials/providers/telegram.ts` matched on the
 * `credentials/` DIRECTORY segment — denying greps over ordinary committed
 * TypeScript (mt#3703). Source files are the highest-traffic read target in this
 * repo, so that false positive sat directly on the hot path.
 *
 * The carve-out is deliberately about the FILE, not the directory: a secret
 * stored under a `secrets/` directory (`secrets/prod.yaml`) still matches,
 * because its own extension is a data extension.
 *
 * Failure mode, stated rather than discovered later: a real credential pasted
 * into a committed `.ts` file is no longer caught by the GENERIC pattern. That
 * is accepted — a secret in committed source has already been distributed to
 * everyone with repository access, which is a larger and different incident than
 * the transcript leak this guard prevents. Every explicit pattern above still
 * applies regardless of extension.
 */
export const SOURCE_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

function hasSourceCodeExtension(token: string): boolean {
  const base = token.slice(token.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return SOURCE_CODE_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

/**
 * Directory names that root this repo's PROGRAM SOURCE.
 *
 * The carve-out above keys on the FILE's extension, and a directory argument has
 * none — so `packages/domain/src/credentials/` fell through to the generic name
 * match and denied, while `packages/domain/src/credentials/lifecycle.ts` did not
 * (mt#4581). The extension test that rescues a source file cannot rescue the
 * directory that holds it.
 */
export const SOURCE_ROOT_SEGMENTS: readonly string[] = ["src", "packages", "scripts", "services"];

/**
 * Extensions that mark a token as a DATA store rather than program source.
 *
 * Mirrors the optional extension group in {@link GENERIC_SECRET_NAME_PATTERN} —
 * these are the extensions that pattern itself treats as credential-store-shaped.
 * A token under a source root is rescued only when it carries NONE of them,
 * which is what keeps `packages/domain/src/secrets/prod.yaml` denying while
 * `packages/domain/src/credentials/` is allowed.
 */
export const DATA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".yaml",
  ".yml",
  ".json",
  ".env",
  ".txt",
  ".conf",
]);

function hasDataExtension(token: string): boolean {
  const base = token.slice(token.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return DATA_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

/**
 * Is this token a REPO-RELATIVE path rooted at one of this repo's source roots?
 *
 * Anchored at the string start, NOT matched at any interior path-segment
 * boundary. The first version of this used `(^|/)<root>/` so that an absolute
 * session-workspace path would qualify; PR #3364 R1 caught that it also matches
 * a source-root name appearing ANYWHERE, so `/var/secrets/services/credentials`
 * and `~/.config/app/src/credentials` would have escaped the generic pattern —
 * real secret paths, carved out by a rule meant for repo source. The carve-out
 * belongs to THIS repo's top-level roots, which is what the spec's "under a
 * source root" says and what anchoring implements literally.
 *
 * The absolute-path case that motivated the interior match was speculative and
 * is not restored: the originating incident's command was repo-relative, run
 * from inside a session, which is how agents address session files. An absolute
 * path bearing a `credentials`/`secrets` directory still denies — an accepted
 * residual alongside `docs/credentials/`, and a narrower one than permitting
 * every interior `/services/`.
 *
 * Leading `./` is tolerated; a directory merely PREFIXED with a root's name
 * (`services-archive/`, `srcfoo/`) is not, because the trailing `/` is required.
 * Note this asks about one path ARGUMENT, never about the command string —
 * SC3's "names a source TREE, not mentions a source root somewhere".
 */
export function isUnderSourceRoot(token: string): boolean {
  const normalized = token.replace(/^(\.\/)+/, "");
  return SOURCE_ROOT_SEGMENTS.some((seg) => normalized.startsWith(`${seg}/`));
}

/**
 * Commands that EMIT file content to stdout. `grep`/`rg` are conditional —
 * see `isEmittingInvocation` — because their count/quiet forms are exactly the
 * safe presence-check this guard steers callers toward.
 */
export const EMITTING_READERS: readonly string[] = [
  "cat",
  "bat",
  "less",
  "more",
  "head",
  "tail",
  "strings",
  "sed",
  "awk",
  "gawk",
  "jq",
  "yq",
  "xxd",
  "od",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "cut",
  "sort",
  "uniq",
  "tr",
  "nl",
  "tac",
];

/** Readers whose emitting-ness depends on flags (count/quiet forms are safe). */
const CONDITIONAL_READERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);

/** Separate-value flags whose argument is a pattern (or a file OF patterns). */
const PATTERN_BEARING_FLAGS = new Set(["-e", "--regexp", "-f", "--file"]);

/** Flags that make a conditional reader non-emitting (no matching LINE printed). */
const NON_EMITTING_FLAGS = new Set([
  "-c",
  "--count",
  "-q",
  "--quiet",
  "-l",
  "--files-with-matches",
]);

/** Commands that can name a secret path without emitting its content. */
export const SAFE_INSPECTORS: readonly string[] = [
  "test",
  "[",
  "ls",
  "stat",
  "wc",
  "file",
  "shasum",
  "sha256sum",
  "md5",
  "md5sum",
  "chmod",
  "chown",
  "rm",
  "mv",
  "cp",
  "touch",
  "mkdir",
];

export interface SecretReadHit {
  /** The pipeline segment that triggered the hit, trimmed. */
  segment: string;
  /** The reader program that would emit the content, or the interpreter for a script invocation. */
  reader: string;
  /** The secret-bearing path token found in that segment, or the invoked script's path. */
  path: string;
  /**
   * Which shape produced this hit (mt#4017, extended mt#3850). `"file-read"`
   * is a reader+secret-path pair (the original R1-R3 shape);
   * `"script-invocation"` is a direct invocation of a script whose stdout is a
   * credential by design (R4) — there is no separate reader/emitting-flag
   * distinction to make, the invocation itself IS the hit;
   * `"process-listing"` is an invocation that prints another process's ARGV,
   * where a secret rides along in a row the caller never asked for;
   * `"cli-env-dump"` is a vendor CLI whose ordinary output is every environment
   * variable WITH its value (R5) — the command names no path and invokes no
   * script, so the three shapes above cannot see it;
   * `"env-dump"` is `env` or `printenv` printing the shell's own environment,
   * whole or one credential-named variable.
   */
  kind: "file-read" | "script-invocation" | "process-listing" | "cli-env-dump" | "env-dump";
}

/**
 * Split a command into pipeline / sequence segments, ignoring separators that
 * appear inside quotes.
 *
 * Quote-awareness is REQUIRED, not a refinement. The originating R3 command was
 *
 *   grep -rn 'connectionString\|postgres://' ~/.config/minsky/config.yaml | sed …
 *
 * whose grep pattern contains an escaped `\|`. A naive split on `|` cuts inside
 * that quoted pattern and lands the secret path in a segment beginning
 * `postgres://'` — a token that is not a reader, so the guard sees no emitting
 * invocation and the leak passes. The first version of this function split
 * naively and failed its own anchor test for exactly that reason.
 *
 * Still not a full shell parse: escapes outside quotes are not interpreted, and
 * unbalanced quotes degrade to "treat the rest as one segment", which errs
 * toward scanning MORE text per segment rather than losing the path.
 */
export function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;

    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push(current);
      current = "";
      i++; // consume the second character
      continue;
    }

    if (ch === "|" || ch === ";" || ch === "\n") {
      segments.push(current);
      current = "";
      continue;
    }

    current += ch;
  }
  segments.push(current);

  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Tokenize a segment on whitespace, stripping surrounding quotes from each token. */
export function tokenize(segment: string): string[] {
  const raw = segment.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [];
  return raw.map((t) => t.replace(/^['"]|['"]$/g, ""));
}

/** Does this token look like a path into a known-secret-bearing file? */
export function isSecretPath(token: string): boolean {
  if (EXPLICIT_SECRET_PATH_PATTERNS.some((re) => re.test(token))) return true;
  // The generic name-resemblance pattern alone must not condemn program source.
  if (hasSourceCodeExtension(token)) return false;
  // ...nor the DIRECTORY that holds it (mt#4581). Conditioned on the extension
  // as well as the root: a prefix-only test would newly permit
  // `packages/domain/src/secrets/prod.yaml`, a real credential store sitting
  // under source. Both checks sit BELOW the explicit list on purpose — the
  // carve-out narrows GENERIC_SECRET_NAME_PATTERN alone, exactly as mt#3703's
  // does, so `src/foo/.env` and `packages/.../key.pem` still deny above.
  if (isUnderSourceRoot(token) && !hasDataExtension(token)) return false;
  return GENERIC_SECRET_NAME_PATTERN.test(token);
}

/**
 * The tokens of a segment that could name a FILE the reader would emit.
 *
 * For grep-family readers the first non-flag argument is the SEARCH PATTERN, not
 * a path — and the guard used to scan every token, so
 * `grep -n 'CredentialRead' <source>.ts` was denied because the PATTERN
 * resembled a credential file (mt#3703). The denial recurred while planning that
 * fix, on a grep whose pattern contained the words this guard matches, over the
 * guard's own source: it blocked work on itself.
 *
 * `-e PATTERN` / `-f FILE` move the pattern OFF the positional slot, but its
 * value is still a separate token in the argument list. PR #2778 R1 caught the
 * first version returning every argument in that case, which let
 * `grep -e 'CredentialRead' <source>.ts` deny on the pattern again — the exact
 * false positive this function exists to remove. The value of each
 * pattern-bearing flag is now skipped by position, and the positional-pattern
 * skip is suppressed only when such a flag was actually seen.
 *
 * Why skipping cannot lose coverage: only ONE token is dropped and all others are
 * still checked, so the sole way a secret path could escape is by BEING the first
 * non-flag argument — which for grep makes it the pattern, leaving grep to read
 * stdin and emit nothing from that file. A flag taking a separate value
 * (`grep -m 5 …`) shifts which token is dropped, and the same argument covers it.
 */
export function filePathCandidates(program: string, tokens: string[]): string[] {
  const args = tokens.slice(1);
  if (!CONDITIONAL_READERS.has(program)) return args;

  const out: string[] = [];
  let sawPatternFlag = false;
  let skipNext = false;

  for (const t of args) {
    if (skipNext) {
      // The VALUE of -e/-f: a pattern, or a file OF patterns. grep reads a
      // pattern file but never prints it, so neither is an emitted path.
      skipNext = false;
      continue;
    }
    if (PATTERN_BEARING_FLAGS.has(t)) {
      sawPatternFlag = true;
      skipNext = true;
      continue;
    }
    if (/^--(regexp|file)=/.test(t)) {
      sawPatternFlag = true;
      continue;
    }
    // Every other token is kept, INCLUDING other flags. `--include=config.yaml`
    // makes grep read matching files, so it must stay a path candidate — this is
    // why flags are not dropped wholesale.
    out.push(t);
  }

  if (sawPatternFlag) return out;

  const patternIdx = out.findIndex((t) => !t.startsWith("-"));
  if (patternIdx === -1) return out;
  return [...out.slice(0, patternIdx), ...out.slice(patternIdx + 1)];
}

// ── sed and awk script arguments (mt#6403) ─────────────────────────────────
//
// The script is program text, not a file, so an address or a substitution that
// says "credential" is not a read of one. It CAN open a file (`r /x/.env`,
// `getline < ".env"`), so it is left out of path matching only when it is
// provably unable to. Anything not understood is matched as before.
//
// A command that cannot print (`sed -i` without `p`) gets NO allowance of its
// own: on a real secret file it stays refused. Telling that a command prints
// nothing means telling GNU `-i` from BSD `-i SUFFIX` and trusting that no
// error message echoes a line, and an edit of a secret file is not what this
// guard would gain by allowing.

/** Index past the closing `delimiter`, or -1. A regex may not hold it inside `[…]`. */
function endOfSection(script: string, from: number, delimiter: string, isRegex: boolean): number {
  let inBracket = false;
  for (let i = from; i < script.length; i++) {
    const ch = script.charAt(i);
    if (ch === "\\") i++;
    else if (ch === "\n" && isRegex) return -1;
    else if (ch === delimiter) return inBracket ? -1 : i + 1;
    else if (isRegex && inBracket) inBracket = ch !== "]";
    else if (isRegex && ch === "[") {
      inBracket = true;
      // A `]` first in a bracket is a member of it, not its end.
      if (script.charAt(i + 1) === "^") i++;
      if (script.charAt(i + 1) === "]") i++;
    }
  }
  return -1;
}

/** Index past a sed address at `from`; `from` when there is none, -1 when unreadable. */
function endOfSedAddress(script: string, from: number): number {
  const ch = script.charAt(from);
  if (ch === "/" || ch === "\\") {
    const start = ch === "/" ? from + 1 : from + 2;
    const end = endOfSection(script, start, ch === "/" ? "/" : script.charAt(from + 1), true);
    if (end === -1) return -1;
    return end + (/^[IM]*/.exec(script.slice(end))?.[0].length ?? 0);
  }
  return from + (/^(\$|\d+(~\d+)?|[+~]\d+)?/.exec(script.slice(from))?.[0].length ?? 0);
}

/**
 * The shell can close the quote and go on (`'1a x'$'\n''r f'`), or expand a
 * variable that holds a newline (`"1a x${NL}r f"`), which would put a command
 * inside text that is passed over unread. Such text is not passed over.
 */
const isLiteralText = (text: string): boolean => !/'|"[$"]|\$[\w{@*#?!$-]/.test(text);

/**
 * Does every command of this sed script read no file and run nothing? `r`, `R`,
 * `w`, `W`, `e` and the `w`/`e` flags of `s` are not in the list, and neither is
 * anything else this does not know. The text of `a`, `i`, `c`, a label and a
 * comment is passed over.
 */
function isFileFreeSedScript(script: string): boolean {
  if (/\$\(|`/.test(script)) return false;
  const skip = (from: number, pattern: RegExp): number =>
    from + (pattern.exec(script.slice(from))?.[0].length ?? 0);
  let i = 0;
  const passOver = (pattern: RegExp): boolean => {
    const from = i;
    i = skip(i, pattern);
    return isLiteralText(script.slice(from, i));
  };
  while ((i = skip(i, /^[\s;}]*/)) < script.length) {
    if (script.charAt(i) === "#") {
      if (!passOver(/^[^\n]*/)) return false;
      continue;
    }
    i = endOfSedAddress(script, i);
    if (i !== -1 && script.charAt(i) === ",") i = endOfSedAddress(script, i + 1);
    if (i === -1) return false;
    i = skip(i, /^[ \t!]*/);
    const command = script.charAt(i++);
    if (command === "{") continue;
    if (/^[aic]$/.test(command)) {
      // The text runs to the first newline that no backslash precedes.
      if (!passOver(/^(\\[\s\S]|[^\\\n])*/)) return false;
      continue;
    }
    if (/^[btT:]$/.test(command)) {
      if (!passOver(/^[ \t]*[^ \t;\n}]*/)) return false;
    } else if (command === "s" || command === "y") {
      const delimiter = script.charAt(i);
      if (/^[\s\\]?$/.test(delimiter)) return false;
      i = endOfSection(script, i + 1, delimiter, command === "s");
      if (i !== -1) i = endOfSection(script, i, delimiter, false);
      if (i === -1) return false;
      if (command === "s") i = skip(i, /^[gpiImM0-9]*/);
    } else if (/^[lqQ]$/.test(command)) i = skip(i, /^[ \t]*\d*/);
    else if (!/^[pPdDgGhHnNxz=]$/.test(command)) return false;
    i = skip(i, /^[ \t]*/);
    if (!/^[;\n}#]?$/.test(script.charAt(i))) return false;
  }
  return true;
}

/**
 * Can this awk program neither read a file it names nor run a command?
 *
 * `||`, `<=`, `<` before a bare number and the field `$(NF)` / `$(NF-1)` are
 * ordinary awk and are set aside first. A program that begins as a redirect
 * (`<f`, `0<f`) is no program.
 */
function isFileFreeAwkProgram(program: string): boolean {
  if (/^\d*</.test(program) || isShellBraceList(program)) return false;
  const rest = program.replace(/\|\||<=|<(?=\s*\d+(?![\w./-]))|\$\((?=NF(-\d+)?\))/g, " ");
  return !/getline|system|ARGV|ARGC|[<|@`]|\$\(/.test(rest);
}

/**
 * Might the shell make file names of this word? A brace list without a space is
 * taken for one unless it reads as awk: it holds `(` or `;`, and no item of it
 * is a bare path.
 */
function isShellBraceList(word: string): boolean {
  if (!/^\{\S*,\S*\}$/.test(word)) return false;
  return (
    !/[(;]/.test(word) || word.split(/[{},]/).some((item) => /^[\w~-]*[./][\w.~/-]*$/.test(item))
  );
}

/**
 * The options of `sed` and `awk` that decide which argument is the script. An
 * option in none of these lists may take a value, so after one no positional
 * argument is taken to be the script.
 */
interface ScriptOptions {
  /** Carries the script, attached (group 1) or in the next argument. */
  readonly script: RegExp;
  /** Names a script FILE, which stays a file candidate. */
  readonly scriptFile: RegExp;
  /** Takes the next argument as a value. */
  readonly value: RegExp;
  /** Takes nothing from the next argument. */
  readonly plain: RegExp;
  readonly isFileFree: (script: string) => boolean;
}

const SED_OPTIONS: ScriptOptions = {
  script: /^(?:-[nrEsuz]*e|--expression(?:=|$))([\s\S]*)$/,
  scriptFile: /^(?:-[nrEsuz]*f|--file(?:=|$))([\s\S]*)$/,
  value: /^-l$/,
  plain:
    /^(-[nrEsuz]+|-[nrEsuz]*[iI].*|--(quiet|silent|in-place(=.*)?|regexp-extended|separate|posix|unbuffered|null-data|debug|sandbox|line-length=\d+))$/,
  isFileFree: isFileFreeSedScript,
};

const AWK_OPTIONS: ScriptOptions = {
  script: /^(?:-e|--source(?:=|$))([\s\S]*)$/,
  scriptFile: /^(?:-[fE]|--(?:file|exec)(?:=|$))([\s\S]*)$/,
  value: /^(-[vF]|--assign|--field-separator)$/,
  plain: /^(-[vF].+|--(assign|field-separator)=.*|--(posix|traditional|re-interval|sandbox))$/,
  isFileFree: isFileFreeAwkProgram,
};

const SCRIPT_OPTIONS: Readonly<Record<string, ScriptOptions>> = {
  sed: SED_OPTIONS,
  awk: AWK_OPTIONS,
  gawk: AWK_OPTIONS,
};

/** A value attached to its option keeps a quote: `--file='x` -> `x`. */
const unquoted = (value: string): string => value.replace(/^['"]|['"]$/g, "");

/**
 * The arguments without the sed or awk script text that can open no file. A
 * script FILE attached to its option (`--file=x`) is added as an argument of
 * its own, so that it is matched like any path.
 */
export function withoutScriptText(program: string, args: string[]): string[] {
  const options = SCRIPT_OPTIONS[program];
  if (!options) return args;

  const scripts = new Set<number>();
  const scriptFiles: string[] = [];
  let fromOption = false;
  let unknownOption = false;
  let positional: number | null = null;
  const take = (index: number, text: string | undefined): void => {
    if (text !== undefined && options.isFileFree(text)) scripts.add(index);
  };

  for (let i = 0; i < args.length; i++) {
    const t = args[i] ?? "";
    if (t === "--") {
      positional ??= i + 1;
      break;
    }
    const script = options.script.exec(t);
    const file = options.scriptFile.exec(t);
    if (script) {
      fromOption = true;
      if (script[1]) take(i, unquoted(script[1]));
      else {
        take(i + 1, args[i + 1]);
        i++;
      }
    } else if (file) {
      fromOption = true;
      if (file[1]) scriptFiles.push(unquoted(file[1]));
      else i++;
    } else if (program !== "sed" && t === "-i" && args[i + 1] === "inplace") i++;
    else if (options.value.test(t)) i++;
    else if (options.plain.test(t)) {
      // BSD `-i SUFFIX`: `.bak` is no script.
      if (program === "sed" && /[iI]$/.test(t) && /^\.[\w~-]+$/.test(args[i + 1] ?? "")) i++;
    } else if (t.startsWith("-") && t !== "-") unknownOption = true;
    // `-i ''` leaves an empty argument.
    else if (t !== "") positional ??= i;
  }

  if (!fromOption && !unknownOption && positional !== null) take(positional, args[positional]);
  return [...args.filter((_, i) => !scripts.has(i)), ...scriptFiles];
}

/** `env` options whose NEXT token is their value. */
const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-P",
  "-S",
  "--split-string",
]);

/**
 * Wrapper words that run the program named after them, each with those of its
 * own options that take the NEXT token as a value. A wrapper's options are
 * skipped on the way to the program: `sudo -u root env`, `timeout -s KILL 5 env`.
 */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t"]),
  command: new Set(),
  exec: new Set(["-a"]),
  time: new Set(["-o", "-f"]),
  nohup: new Set(),
  nice: new Set(["-n"]),
  env: ENV_VALUE_FLAGS,
  timeout: new Set(["-s", "-k"]),
  xargs: new Set(["-n", "-I", "-L", "-P", "-s", "-E", "-d", "-a", "-J", "-R", "-S"]),
};

/** Words that stand before a program without being one: wrappers and shell syntax. */
const PROGRAM_PREFIXES: ReadonlySet<string> = new Set([
  ...Object.keys(WRAPPER_VALUE_FLAGS),
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
  "(",
]);

const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** A word that may be a wrapper, by its name: `/usr/bin/time` is `time`. */
function wrapperName(token: string): string {
  return token.startsWith("/") ? token.slice(token.lastIndexOf("/") + 1) : token;
}

/**
 * Where the program stands, past env assignments, wrappers with their options,
 * keywords and braces. `stopAt` names wrapper words the caller judges as the
 * program itself (the environment check stops at `env`).
 */
export function programIndex(tokens: string[], stopAt?: ReadonlySet<string>): number {
  let wrapper = "";
  let wrapperAt = -1;
  let owesDuration = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (SHELL_ASSIGNMENT.test(t)) continue;
    const word = wrapperName(t);
    if (stopAt?.has(word)) return i;
    if (PROGRAM_PREFIXES.has(word)) {
      wrapper = word;
      wrapperAt = i;
      owesDuration = word === "timeout";
      continue;
    }
    const valueFlags = WRAPPER_VALUE_FLAGS[wrapper];
    if (valueFlags && t.startsWith("-")) {
      // `command -v name` looks a name up and runs nothing.
      if (wrapper === "command" && /^-p?[vV]p?$/.test(t)) return wrapperAt;
      if (valueFlags.has(t)) i++;
      continue;
    }
    if (owesDuration && /^\d+(\.\d+)?[smhd]?$/.test(t)) {
      owesDuration = false;
      continue;
    }
    return i;
  }
  return -1;
}

/** The program a segment invokes, without a directory prefix: /usr/bin/cat -> cat */
export function programOf(tokens: string[]): string | null {
  const raw = rawProgramToken(tokens);
  return raw === null ? null : raw.slice(raw.lastIndexOf("/") + 1);
}

/**
 * The first program token with any directory prefix kept: a direct shebang run
 * of a secret-emitting script is matched on its `scripts/` path.
 */
function rawProgramToken(tokens: string[]): string | null {
  return tokens[programIndex(tokens)]?.replace(/^[({]+/, "") ?? null;
}

/**
 * Would this invocation EMIT the file's content? Conditional readers are
 * non-emitting when given a count/quiet/list flag.
 */
export function isEmittingInvocation(program: string, tokens: string[]): boolean {
  if (!EMITTING_READERS.includes(program)) return false;
  if (!CONDITIONAL_READERS.has(program)) return true;
  // Bundled short flags (`-rc`) count too, so check per-character for short forms.
  for (const t of tokens.slice(1)) {
    if (NON_EMITTING_FLAGS.has(t)) return false;
    if (/^-[a-zA-Z]+$/.test(t) && /[cql]/.test(t.slice(1))) return false;
  }
  return true;
}

// ── The protected folder (mt#6054) ──────────────────────────────────────────
//
// A web server configuration under `~/.config/minsky/` carried two access keys,
// matched no name on the list above, and was printed with them in it. So this
// part decides by the FOLDER: whatever a file there is called, printing it is
// refused. It also follows a `cd` into the folder, expands `$HOME`, braces and
// globs, and backs the native `Read` tool.

/** Files outside the folder that are a key and nothing else, or carry one. */
const KEY_FILE_SUFFIXES: readonly (readonly string[])[] = [
  [".htpasswd"],
  [".local", "state", "minsky", "cockpit-token"],
];

/** Readers that print content but were never on {@link EMITTING_READERS}. */
const FOLDER_ONLY_READERS: ReadonlySet<string> = new Set([
  "base64",
  "column",
  "comm",
  "diff",
  "fold",
  "hexdump",
  "paste",
  "rev",
  "sdiff",
]);

/** Readers whose first positional argument is a program text, not a file. */
const SCRIPT_FIRST_READERS: ReadonlySet<string> = new Set(["sed", "awk", "gawk", "jq", "yq"]);

/** Flags that carry the program text, so that no positional argument is it. */
const SCRIPT_FLAGS: Readonly<Record<string, RegExp>> = {
  sed: /^(-[nrEsuz]*[ef]|--(expression|file)(=|$))/,
  awk: /^(-[fe]|--(file|source)(=|$))/,
  gawk: /^(-[fe]|--(file|source)(=|$))/,
  jq: /^(-f|--from-file)/,
  yq: /^--from-file/,
};

/** Flags whose NEXT token is a value, per reader. */
const READER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  awk: new Set(["-v", "-F"]),
  gawk: new Set(["-v", "-F"]),
  cut: new Set(["-d", "-f", "-c", "-b"]),
  head: new Set(["-n", "-c"]),
  tail: new Set(["-n", "-c"]),
  sed: new Set(["--expression"]),
  sort: new Set(["-k", "-t", "-o", "-S", "-T"]),
  uniq: new Set(["-f", "-s", "-w"]),
};

/** Expand `{a,b}` the way the shell would, so each alternative is checked. */
export function expandBraces(path: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(path);
  if (!group) return [path];
  const before = path.slice(0, group.index);
  const after = path.slice(group.index + group[0].length);
  return (group[1] ?? "").split(",").flatMap((alt) => expandBraces(`${before}${alt}${after}`));
}

/** Could this path segment, possibly a glob, name `name`? */
function segmentCanName(segment: string, name: string): boolean {
  const lower = segment.toLowerCase();
  if (lower === name) return true;
  if (!/[*?[]/.test(lower)) return false;
  // A shell glob does not match a leading dot unless it writes one.
  if (name.startsWith(".") && !lower.startsWith(".")) return false;
  const source = lower
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  try {
    return new RegExp(`^${source}$`).test(name);
  } catch {
    return true; // intentional-swallow: an unreadable bracket glob errs toward refusing
  }
}

/** A path as segments: quotes dropped, `$HOME` spelled `~`, `.`/`..` resolved. */
function pathSegments(path: string): string[] {
  const spelled = path
    .replace(/["'\\]/g, "")
    .replace(/\$\{XDG_CONFIG_HOME\}|\$XDG_CONFIG_HOME\b/g, "~/.config")
    .replace(/\$\{HOME\}|\$HOME\b/g, "~");
  const out: string[] = [];
  for (const segment of spelled.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else out.push(segment);
  }
  return out;
}

/**
 * Is this a path into `~/.config/minsky/`, or one of the key files outside it?
 *
 * The folder is matched as the adjacent segments `.config/minsky` wherever they
 * stand, so `~`, `$HOME`, `/Users/<name>` and a path relative to home all count.
 */
export function isProtectedKeyPath(path: string): boolean {
  return expandBraces(path.replace(/\$\{(\w+)\}/g, "$$$1")).some((alternative) => {
    const segments = pathSegments(alternative);
    const inFolder = segments.some(
      (segment, i) =>
        segmentCanName(segment, ".config") && segmentCanName(segments[i + 1] ?? "", "minsky")
    );
    if (inFolder) return true;
    return KEY_FILE_SUFFIXES.some((suffix) => {
      const tail = segments.slice(-suffix.length);
      return (
        tail.length === suffix.length &&
        suffix.every((name, i) => segmentCanName(tail[i] ?? "", name))
      );
    });
  });
}

/** `relative` as seen from `directory` (`""` when the directory is unknown). */
function resolveFrom(directory: string, path: string): string {
  if (!directory || /^["']?[/~$]/.test(path)) return path;
  return `${directory}/${path}`;
}

/** Put spaces around unquoted redirect operators, so `cat<file` tokenizes. */
export function spaceRedirects(stage: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < stage.length; i++) {
    const ch = stage.charAt(i);
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch !== "<" && ch !== ">") {
      out += ch;
      continue;
    }
    let operator = ch;
    while ("<>&|".includes(stage.charAt(i + 1) || " ")) operator += stage.charAt(++i);
    // `2>` and `&>` keep their prefix.
    if (!/(^|\s)(\d+|&)$/.test(out)) out += " ";
    out += `${operator} `;
  }
  return out;
}

/** Split a stage's tokens into arguments and the files fed to stdin. */
export function separateRedirects(tokens: string[]): { args: string[]; inputs: string[] } {
  const args: string[] = [];
  const inputs: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (t === "<") inputs.push(tokens[++i] ?? "");
    // Output target, heredoc delimiter or here-string: nothing is read from it.
    else if (/^(\d*|&)(>[>&|]*|<<[<-]*)$/.test(t)) i++;
    else args.push(t);
  }
  return { args, inputs };
}

/** The arguments a reader would open as files. */
function fileOperands(program: string, tokens: string[]): string[] {
  if (program === "tr") return []; // reads stdin only
  const valueFlags = READER_VALUE_FLAGS[program];
  const scriptFlag = SCRIPT_FLAGS[program];
  const args = filePathCandidates(program, tokens);
  let scriptPending =
    SCRIPT_FIRST_READERS.has(program) && !args.some((t) => scriptFlag?.test(t) === true);
  // `yq FILE` prints the whole document: a lone argument is a file.
  if (program === "yq" && args.filter((t) => !t.startsWith("-")).length === 1) {
    scriptPending = false;
  }
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i] ?? "";
    // A script FILE is opened by the program: `-f FILE`, `-fFILE`, `--file=FILE`.
    const attached = SCRIPT_OPTIONS[program]?.scriptFile.exec(t)?.[1];
    if (valueFlags?.has(t) || (program === "sed" && /^-[nrEsuz]*e$/.test(t))) i++;
    else if (attached) out.push(unquoted(attached));
    else if (t.startsWith("-")) {
      if (t.includes("=") && scriptFlag?.test(t) !== true) out.push(t.slice(t.indexOf("=") + 1));
    } else if (scriptPending) scriptPending = false;
    else if (!/^\d+$/.test(t)) out.push(t);
  }
  return out;
}

/**
 * The two forms that look at a protected file without printing it, beyond the
 * count and quiet forms: listing a JSON file's keys, and the credential check.
 */
function isSafeProtectedRead(program: string, tokens: string[]): boolean {
  if (program === "minsky" || program === "bun") {
    return tokens.includes("security") && tokens.includes("check-credentials");
  }
  if (program !== "jq") return false;
  const args = tokens.slice(1);
  const flags = args.filter((t) => t.startsWith("-"));
  const filter = args.find((t) => !t.startsWith("-"));
  return (
    filter !== undefined &&
    flags.every((f) => /^(-[rceMS]+|--raw-output|--compact-output)$/.test(f)) &&
    isKeyOnlyJqStage(program, [program, filter])
  );
}

/** The directory a `cd` or `pushd` leaves the rest of the command in. */
function changedDirectory(tokens: string[], from: string): string {
  const target = tokens.slice(1).find((t) => !t.startsWith("-"));
  if (target === undefined) return tokens.includes("-") ? "" : "~";
  return resolveFrom(from, target.replace(/\)+$/, ""));
}

/** Searchers that walk the current directory when given no path, without a flag. */
const IMPLICITLY_RECURSIVE: ReadonlySet<string> = new Set(["rg", "ag", "ack"]);

/** Would this command, run on a file, print it? */
function printsContent(program: string, tokens: string[]): boolean {
  return FOLDER_ONLY_READERS.has(program) || isEmittingInvocation(program, tokens);
}

/** Does this `find` hand what it finds to a command that prints it? */
function findExecutesReader(tokens: string[]): boolean {
  return tokens.some((t, i) => {
    if (!/^-(exec|execdir|ok|okdir)$/.test(t)) return false;
    const rest = tokens.slice(i + 1);
    const end = rest.findIndex((r) => r === "+" || r === ";" || r === "\\");
    const run = end === -1 ? rest : rest.slice(0, end);
    const program = programOf(run);
    return program !== null && printsContent(program, run.slice(programIndex(run)));
  });
}

/** `git [-C dir] grep …` searches like a recursive grep; `null` for any other git call. */
function asGitGrep(tokens: string[]): { tokens: string[]; directory: string } | null {
  let directory = "";
  let i = 1;
  while (tokens[i]?.startsWith("-")) {
    if (tokens[i] === "-C") directory = tokens[i + 1] ?? "";
    i += tokens[i] === "-C" || tokens[i] === "-c" ? 2 : 1;
  }
  return tokens[i] === "grep" ? { tokens: ["grep", ...tokens.slice(i + 1)], directory } : null;
}

/** Unquoted `(` and `)` in a stage: the subshells it opens and closes. */
function subshellParens(stage: string): { opens: number; closes: number } {
  const bare = stage.replace(/'[^']*'|"[^"]*"|\\./g, "");
  return { opens: bare.split("(").length - 1, closes: bare.split(")").length - 1 };
}

/** Reads that would print a file from the protected folder or a key file. */
function findProtectedReads(command: string, startDirectory: string): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  let directory = startDirectory;
  const subshells: string[] = [];
  const pushed: string[] = [];
  let closing = 0;

  for (const stages of splitPipelines(command)) {
    for (const [index, stage] of stages.entries()) {
      for (; closing > 0; closing--) directory = subshells.pop() ?? directory;
      const parens = subshellParens(stage);
      for (let i = 0; i < parens.opens; i++) subshells.push(directory);
      closing = parens.closes;

      const { args, inputs } = separateRedirects(tokenize(spaceRedirects(stage)));
      const start = programIndex(args);
      let tokens = start === -1 ? [] : args.slice(start);
      let program = programOf(tokens) ?? "";
      let from = directory;

      if (program === "cd" || program === "pushd") {
        if (stages.length === 1) {
          if (program === "pushd") pushed.push(directory);
          directory = changedDirectory(tokens, directory);
        }
        continue;
      }
      if (program === "popd") {
        directory = pushed.pop() ?? "";
        continue;
      }
      if (SHELL_DASH_C_PROGRAMS.has(program)) {
        const flag = tokens.findIndex((t) => isDashCFlag(t));
        const payload = flag === -1 ? undefined : tokens[flag + 1];
        if (payload) hits.push(...findProtectedReads(payload, directory));
      }
      const gitGrep = program === "git" ? asGitGrep(tokens) : null;
      if (gitGrep) {
        ({ tokens } = gitGrep);
        program = "grep";
        if (gitGrep.directory) from = resolveFrom(directory, gitGrep.directory);
      }
      if (SAFE_INSPECTORS.includes(program) || isSafeProtectedRead(program, tokens)) continue;

      const candidates: string[] = [];
      if (printsContent(program, tokens) && !tokens.includes("--files")) {
        const operands = fileOperands(program, tokens);
        candidates.push(...operands);
        // With no path, a recursive search reads the current directory. A
        // searcher later in a pipeline reads stdin instead.
        const recursive =
          gitGrep !== null ||
          (IMPLICITLY_RECURSIVE.has(program) && index === 0) ||
          tokens.some((t) => /^(-[a-zA-Z]*[rR]|--(dereference-)?recursive$)/.test(t));
        if (CONDITIONAL_READERS.has(program) && recursive && operands.length === 0) {
          candidates.push(".");
        }
      }
      if (program === "find" && findExecutesReader(tokens)) candidates.push(...tokens.slice(1));

      // Input redirection feeds the file to whatever runs, unless the output is
      // captured into a variable or the program only counts it.
      const captured = /^[A-Za-z_]\w*=["']?\$\(/.test(args[0] ?? "");
      const counts = CONDITIONAL_READERS.has(program) && !isEmittingInvocation(program, tokens);
      if (!captured && !counts && program !== "read") candidates.push(...inputs);

      const path = candidates
        .map((c) => c.replace(/\)+$/, ""))
        .find((c) => isProtectedKeyPath(resolveFrom(from, c)));
      if (path !== undefined) {
        hits.push({ segment: stage, reader: program, path, kind: "file-read" });
      }
    }
  }
  return hits;
}

/**
 * Find segments that read a secret-bearing path with an emitting reader.
 *
 * A hit requires BOTH conditions in the SAME segment. That conjunction is what
 * keeps precision high: naming the path is fine (`ls ~/.config/minsky/config.yaml`),
 * and `cat` is fine (`cat README.md`) — only their combination leaks.
 */
export function findSecretReads(command: string, startDirectory = ""): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  if (!command) return hits;

  for (const segment of splitSegments(command)) {
    const words = tokenize(segment);
    const start = programIndex(words);
    if (start === -1) continue;
    // From the program on: a wrapper's own words are not the reader's arguments.
    const tokens = words.slice(start);

    const program = programOf(tokens);
    if (!program) continue;
    if (SAFE_INSPECTORS.includes(program) || isSafeProtectedRead(program, tokens)) continue;

    const secretToken = withoutScriptText(program, filePathCandidates(program, tokens)).find((t) =>
      isSecretPath(t)
    );
    if (!secretToken) continue;

    // `< secretfile` feeds content to stdin; treat as emitting regardless of
    // the program, since the program is then free to print it.
    const hasInputRedirect = /<\s*[^\s<>|]*$/.test(segment.slice(0, segment.indexOf(secretToken)));

    if (isEmittingInvocation(program, tokens) || hasInputRedirect) {
      hits.push({ segment, reader: program, path: secretToken, kind: "file-read" });
    }
  }
  const named = new Set(hits.map((h) => h.segment));
  return [
    ...hits,
    ...findProtectedReads(command, startDirectory).filter((h) => !named.has(h.segment)),
  ];
}

/**
 * Scripts whose stdout carries a live credential BY DESIGN — running them
 * directly (rather than as a subprocess of their sanctioned, gated caller)
 * always prints the value, with no reader/emitting-flag distinction to make
 * (mt#4017 criterion 2 enumerated every in-repo script whose stdout carries a
 * credential; this is the entry with no other available mitigation —
 * `scripts/drizzle-config-loader.ts` gates itself against its OWN sanctioned
 * caller, but that gate cannot stop an agent from invoking it directly).
 */
export const SECRET_EMITTING_SCRIPT_PATTERNS: readonly RegExp[] = [
  /(^|\/)scripts\/drizzle-config-loader\.ts$/,
];

/** Interpreters that execute a `.ts` script file given its path as an argument. */
const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set(["bun", "bunx", "node", "ts-node", "tsx"]);

/**
 * Shells whose `-c`-style flag takes a nested command STRING as its argument
 * (mt#4017 PR #2898 review, non-blocking). `bash -lc 'bun ./scripts/x.ts'`
 * tokenizes to `program=bash`, and the invocation the outer tokenizer never
 * looks inside is the quoted payload — {@link findSecretScriptInvocations}
 * recurses into it once found, rather than adding a shell-syntax parser.
 */
const SHELL_DASH_C_PROGRAMS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/**
 * True for `-c`, `-lc`, `-ic`, `-lic` (any bundled short-flag run ending in
 * `c`) or the long form `--command` — the shell flags whose value is a
 * command string to execute, as opposed to a script FILE path.
 */
function isDashCFlag(token: string): boolean {
  if (token === "--command") return true;
  // `*` not `+`: bare `-c` has zero characters before the trailing `c`, and
  // must still match alongside bundled forms like `-lc`/`-ic`.
  return /^-[a-z]*c$/.test(token);
}

/**
 * Does this segment directly invoke a known secret-emitting script? Matches
 * both interpreter-prefixed invocation (`bun ./scripts/x.ts`) and direct
 * execution via the script's own shebang (`./scripts/x.ts`, `scripts/x.ts`).
 */
export function findSecretScriptInvocation(program: string, tokens: string[]): string | null {
  // Interpreter-prefixed: the script path is one of the ARGUMENTS (raw
  // tokens — programOf's basename-stripping never touched these).
  if (SCRIPT_INTERPRETERS.has(program)) {
    for (const c of tokens.slice(1)) {
      if (SECRET_EMITTING_SCRIPT_PATTERNS.some((re) => re.test(c))) return c;
    }
    return null;
  }
  // Direct execution via the script's own shebang: `program` here is
  // ALREADY the basename `programOf` reduced it to, which has lost the
  // `scripts/` prefix the pattern matches on — use the raw token instead.
  const raw = rawProgramToken(tokens);
  if (raw && SECRET_EMITTING_SCRIPT_PATTERNS.some((re) => re.test(raw))) return raw;
  return null;
}

/**
 * Find segments that directly invoke a known secret-emitting script — the
 * command-OUTPUT sibling of {@link findSecretReads} (mt#4017 criterion 3). A
 * file-read hit requires a reader+path pair in the same segment; here the
 * invocation itself IS the hit, so there is nothing else to check per
 * segment once the script is named.
 */
export function findSecretScriptInvocations(command: string): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  if (!command) return hits;

  for (const segment of splitSegments(command)) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;

    const program = programOf(tokens);
    if (!program) continue;

    const script = findSecretScriptInvocation(program, tokens);
    if (script) {
      hits.push({ segment, reader: program, path: script, kind: "script-invocation" });
      continue;
    }

    // A shell -c/-lc/-ic payload embeds a NESTED command string the outer
    // tokenizer never inspects (mt#4017 PR #2898 review, non-blocking) —
    // recurse into it rather than teaching this function shell grammar.
    if (SHELL_DASH_C_PROGRAMS.has(program)) {
      const args = tokens.slice(1);
      const flagIdx = args.findIndex((t) => isDashCFlag(t));
      const payload = flagIdx !== -1 ? args[flagIdx + 1] : undefined;
      if (payload) {
        for (const nested of findSecretScriptInvocations(payload)) {
          hits.push({ ...nested, segment: `${segment} [nested: ${nested.segment}]` });
        }
      }
    }
  }
  return hits;
}

// ── Process listings (mt#3850) ──────────────────────────────────────────────
//
// The third channel, alongside secret VARIABLES and secret-bearing FILES. It
// has the file channel's defining property — the command's purpose is innocent
// and the secret arrives in output the caller did not know it was requesting —
// with one difference that makes it harder to notice: nothing in the command
// names a secret OR a path. The originating incident (2026-08-08) was an agent
// grepping a process list for a stuck `git` process; a `docker run -e
// GITHUB_PERSONAL_ACCESS_TOKEN=<value>` row rode along and put a live token in
// the transcript.
//
// Keyed on the COLUMN, because the column is what carries values: argv is
// world-readable on every process, the process NAME is not sensitive, and the
// difference between the two is a flag.

/** Programs that can print another process's argv. */
const PROCESS_LISTING_PROGRAMS: ReadonlySet<string> = new Set(["ps", "top", "pgrep"]);

/**
 * `ps` format fields that render the full command line. `comm`/`ucomm` are the
 * executable NAME only and are deliberately absent — they are the safe form
 * this guard steers callers toward.
 */
const ARGV_COLUMN_FIELDS: ReadonlySet<string> = new Set(["command", "args", "cmd"]);

/** What a refused `pgrep` is said to print, in the denial's list of hits. */
const PGREP_ARGV_DETAIL = "-l with -f, or -a: the full argument list";

/** Final-stage programs that reduce their input to a count or an exit status. */
const COUNTING_SINKS: ReadonlySet<string> = new Set(["wc"]);

/**
 * Split a command into pipelines, each a list of stages.
 *
 * `splitSegments` above flattens `|` and `;`/`&&` into one list, which cannot
 * answer the question this check needs: does this process listing's output
 * reach the transcript, or is it consumed by a counting sink? `ps -eo command`
 * and `ps -eo command | grep -c gho_` differ only in pipeline structure, and
 * the second is the safe recipe `terminal-command-best-practices.mdc` teaches —
 * a guard that denied it would be blocking its own documented remedy.
 */
export function splitPipelines(command: string): string[][] {
  const pipelines: string[][] = [];
  let stages: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  const pushStage = (): void => {
    const s = current.trim();
    if (s.length > 0) stages.push(s);
    current = "";
  };
  const pushPipeline = (): void => {
    pushStage();
    if (stages.length > 0) pipelines.push(stages);
    stages = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;

    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    // `||` must be tested before the single-char `|`.
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      pushPipeline();
      i++;
      continue;
    }
    if (ch === "|") {
      pushStage();
      continue;
    }
    if (ch === ";" || ch === "\n") {
      pushPipeline();
      continue;
    }
    current += ch;
  }
  pushPipeline();

  return pipelines;
}

/** The `-o` / `--format` field specs given to a `ps` invocation, if any. */
export function psFormatSpecs(tokens: string[]): string[] {
  const specs: string[] = [];
  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === undefined) continue;
    if (t === "-o" || t === "--format") {
      const v = args[i + 1];
      if (v !== undefined) {
        specs.push(v);
        i++;
      }
      continue;
    }
    if (t.startsWith("--format=")) {
      specs.push(t.slice("--format=".length));
      continue;
    }
    // Attached or bundled short form: `-opid,comm`, `-eopid,comm`.
    const attached = /^-[a-zA-Z]*o(.+)$/.exec(t);
    if (attached?.[1]) {
      specs.push(attached[1]);
      continue;
    }
    // Bundled with the spec in the NEXT token: `-eo pid,comm`.
    if (/^-[a-zA-Z]*o$/.test(t)) {
      const v = args[i + 1];
      if (v !== undefined) {
        specs.push(v);
        i++;
      }
    }
  }
  return specs;
}

/**
 * Does this `ps` invocation request the argv column?
 *
 * Fail-closed on the no-format case: `ps aux`, `ps -ef` and a bare `ps` all
 * print the full command line by default, so ABSENCE of an explicit format is
 * argv-bearing. Only an explicit field list that omits `command`/`args`/`cmd`
 * is safe.
 */
export function psRequestsArgv(tokens: string[]): boolean {
  const specs = psFormatSpecs(tokens);
  if (specs.length === 0) return true;
  return specs.some((spec) => spec.split(/[,\s]+/).some((f) => ARGV_COLUMN_FIELDS.has(psField(f))));
}

/**
 * Reduce one `ps -o` entry to its bare field name.
 *
 * `ps` lets a field carry a WIDTH (`command:80`) and/or a custom HEADER
 * (`command=CMD`), and both suffixes are still the argv column. Stripping only
 * `=` — as the first version of this did — let `ps -eo command:80` through as
 * an unrecognised field name, a false negative in the exact check this exists
 * to make (PR #2996 R1).
 */
function psField(entry: string): string {
  return entry
    .replace(/[:=].*$/, "")
    .trim()
    .toLowerCase();
}

/** Would this invocation print another process's argv? */
export function isArgvBearingProcessListing(program: string, tokens: string[]): boolean {
  if (!PROCESS_LISTING_PROGRAMS.has(program)) return false;
  if (program === "ps") return psRequestsArgv(tokens);
  // `top -c` (Linux) switches the command column to the full command line.
  if (program === "top") return tokens.slice(1).includes("-c");
  // `pgrep -a` / `--list-full` prints the full command line beside each pid.
  if (program === "pgrep") {
    const args = tokens.slice(1);
    return (
      args.some(
        (t) => t === "--list-full" || (/^-[a-zA-Z]+$/.test(t) && t.slice(1).includes("a"))
      ) || pgrepListsFullArguments(args)
    );
  }
  return false;
}

/**
 * `pgrep` short options that take a value (BSD and procps together). The rest
 * of a bundle after one is that value, not more options: `-ufelix` is `-u felix`.
 */
const PGREP_VALUE_FLAGS = "cdFGgjMNPrstUu";

/**
 * Does this `pgrep` carry both `-f` and `-l`, in any order, bundled or apart?
 *
 * The macOS manual: `-l` is "Long output ... If used in conjunction with -f,
 * print the process ID and the full argument list for each matching process."
 * There `-a` only includes ancestors, so `-fl` is the argv-printing form on the
 * machine this guard runs on. Either flag alone prints ids, or ids and names.
 * `-q` prints nothing at all.
 */
function pgrepListsFullArguments(args: string[]): boolean {
  let full = false;
  let list = false;
  for (const t of args) {
    if (t === "--") break;
    if (t === "--full") full = true;
    else if (t === "--list-name") list = true;
    else if (/^-[a-zA-Z]+$/.test(t)) {
      for (const flag of t.slice(1)) {
        if (PGREP_VALUE_FLAGS.includes(flag)) break;
        if (flag === "q") return false;
        if (flag === "f") full = true;
        if (flag === "l") list = true;
      }
    }
  }
  return full && list;
}

/**
 * Does this stage hand its input to its program as ARGUMENTS? Behind `xargs` a
 * counting program takes each word for a file name and names it in its errors.
 */
function takesInputAsArguments(tokens: string[]): boolean {
  const end = programIndex(tokens);
  const before = end === -1 ? tokens : tokens.slice(0, end);
  return before.some((t) => wrapperName(t) === "xargs");
}

/** Does this final stage reduce its input to a count or an exit status? */
export function isNonEmittingSink(program: string, tokens: string[]): boolean {
  if (takesInputAsArguments(tokens)) return false;
  if (COUNTING_SINKS.has(program)) return true;
  if (CONDITIONAL_READERS.has(program)) return !isEmittingInvocation(program, tokens);
  return false;
}

/**
 * Find process listings whose argv output would reach the transcript.
 *
 * Pipeline-scoped, not segment-scoped: a listing whose output reaches a
 * counting sink (`| grep -c`, `| wc -l`, `| grep -q`) never renders a row, and
 * is the form the rule recommends for exactly this situation.
 *
 * The sink is looked for ANYWHERE downstream of the listing, not only in the
 * final stage. Once a stage has reduced its input to a count, no later stage
 * can resurrect the argv — so `ps aux | grep -c docker | tee out` is as safe
 * as `ps aux | grep -c docker`, and requiring the sink to be LAST over-blocked
 * it (PR #2996 R1, non-blocking).
 */
export function findProcessListingReads(command: string): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  if (!command) return hits;

  // Without comments: a sink written after `#` is never run.
  for (const stages of splitPipelines(withoutComments(command))) {
    for (const [index, stage] of stages.entries()) {
      const words = tokenize(stage);
      const start = programIndex(words);
      if (start === -1) continue;
      const tokens = words.slice(start);
      const program = programOf(tokens);
      if (!program) continue;
      const payload = shellPayloadOf(program, tokens);
      if (payload === null && !isArgvBearingProcessListing(program, tokens)) continue;
      // `pgrep -fl name >/dev/null` asks whether a process runs; its rows are thrown away.
      if (stdoutIsDiscarded(stageWords(stage))) continue;

      const reducedDownstream = stages.slice(index + 1).some((later) => {
        const laterTokens = tokenize(later);
        const laterProgram = programOf(laterTokens);
        return laterProgram !== null && isNonEmittingSink(laterProgram, laterTokens);
      });
      if (reducedDownstream) continue;

      // A listing inside `bash -c '…'` prints the same rows.
      if (payload !== null) {
        hits.push(...findProcessListingReads(payload));
        continue;
      }

      const detail =
        program === "ps"
          ? (psFormatSpecs(tokens)[0] ?? "default command column")
          : program === "pgrep"
            ? PGREP_ARGV_DETAIL
            : program;
      hits.push({ segment: stage, reader: program, path: detail, kind: "process-listing" });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Vendor CLI env-var dumps (mt#4570, R5)
// ---------------------------------------------------------------------------
//
// A deployment CLI's variable-listing command prints every environment variable
// WITH its value. None of the three checks above can see it: the command names
// no secret-bearing PATH, invokes no script on the fixed list, and requests no
// argv column. It is a fourth channel, and the same matcher CLASS — a
// structured command string against a fixed list, no paraphrase axis — so it
// ships denying rather than calibration-first, like its three siblings.
//
// Keyed on the value-dumping SUBCOMMAND, not on the binary: `railway status`,
// `railway whoami` and `railway logs` are ordinary diagnostics and stay allowed.
//
// The vendor agrees this is hazardous. `railway variable --help` carries an
// "Automation notes" section (read 2026-08-25) stating verbatim: "JSON and KV
// output include raw variable values. Avoid sharing command output from
// secret-bearing variable commands." There is NO keys-only flag — `--json` and
// `-k`/`--kv` both document that they render raw values — so the safe form is a
// key-projecting `jq` stage, carved out below.
//
// Originating incident (2026-08-25): `railway variables --json` printed the
// minsky-reviewer production BRAINTRUST_API_KEY into a persisted, ingested
// transcript. The agent's FIRST attempt was the safe keys-only form; it failed
// on a wrong `--service` name with stderr discarded, and the diagnostic re-run
// dropped the `jq` filter along with the `2>/dev/null`. Both read as one act of
// unmuting the probe; only one of them was intended.

/**
 * A vendor CLI subcommand that renders environment variables with their values.
 *
 * `nouns` are the subcommand spellings that name the variable collection —
 * vendors alias singular and plural freely (`railway variable` /
 * `railway variables` are the same command).
 *
 * `safeVerbs` is an ALLOW-list, so an absent or unrecognised verb is treated as
 * value-dumping. That is deliberate: a bare `railway variables` lists, and a
 * verb this table has never heard of is more likely a new read than a new
 * write.
 */
interface SecretDumpingCliSpec {
  readonly program: string;
  readonly nouns: ReadonlySet<string>;
  readonly safeVerbs: ReadonlySet<string>;
  /** Human-readable name for the denial message. */
  readonly label: string;
  /**
   * Flags that consume the NEXT token as their value.
   *
   * Without these, a flag's value is misread as a positional and shifts the
   * noun out of position — `railway -s api variable list` parses as
   * noun=`api`, which matches nothing and silently ALLOWS the dump. Enumerate
   * from the CLI's own `--help`; a flag missing here is a bypass, not a
   * cosmetic gap. (PR #3336 R1, BLOCKING.)
   */
  readonly valueFlags: ReadonlySet<string>;
  /** Vendor-specific lines for the denial message, so it is not Railway-hardcoded. */
  readonly denialNotes: readonly string[];
  /** The safe, value-suppressing form to recommend for this CLI. */
  readonly safeForms: readonly string[];
}

/**
 * Sibling CLIs evaluated for this list (2026-08-25). Adding one is a one-line
 * entry above; each exclusion below carries its reason so the next reader does
 * not re-derive it.
 *
 * VERIFIED against the installed CLI's own `--help`, and EXCLUDED:
 *
 * - `fly secrets list` — does NOT render values. Its help states: "It shows
 *   each secret's name, a digest of its value ... The actual value of the
 *   secret is only available to the application." Including it would deny a
 *   command that cannot leak. (This one reversed an assumption — it was on the
 *   candidate list precisely because it looks like it dumps.)
 * - `gh secret list` — names only. Its `--json` field set is
 *   `name, numSelectedRepos, selectedReposURL, updatedAt, visibility`; there is
 *   no `value` field, because GitHub secrets are write-only through the API.
 * - `gh variable list` — the closest call, and still excluded. Its `--json`
 *   field set DOES include `value`, so it renders values. But GitHub enforces a
 *   split: a secret cannot be stored as a variable, and `gh secret` is the
 *   surface that holds them. Denying this would block a command whose entire
 *   purpose is non-secret Actions config. Residual risk is a user storing a
 *   credential in a variable, which the platform already treats as misuse.
 *
 * NOT VERIFIED — CLI not installed here, so their behaviour is unknown rather
 * than known-safe. Do NOT add one on recollection; run its `--help` first:
 *
 * - `vercel env pull` / `vercel env ls`, `heroku config`, `doppler secrets`,
 *   `wrangler secret list`.
 *
 * Note `vercel env pull` writes a `.env` FILE rather than stdout, so a later
 * read of that file is already caught by the file-read check (`.env*` is on
 * EXPLICIT_SECRET_PATH_PATTERNS) — worth confirming before adding it here,
 * since it may need no entry at all.
 */
export const SECRET_DUMPING_CLI_SPECS: readonly SecretDumpingCliSpec[] = [
  {
    program: "railway",
    nouns: new Set(["variable", "variables"]),
    safeVerbs: new Set(["set", "delete", "rm", "remove", "help"]),
    label: "Railway service variables",
    // Enumerated from `railway variable --help`, 2026-08-25.
    valueFlags: new Set([
      "-s",
      "--service",
      "-e",
      "--environment",
      "-p",
      "--project",
      "--set",
      "--set-from-stdin",
    ]),
    denialNotes: [
      "The vendor says so itself. `railway variable --help` carries an Automation",
      'notes section: "JSON and KV output include raw variable values. Avoid',
      'sharing command output from secret-bearing variable commands." There is no',
      "keys-only flag — `--json` and `-k`/`--kv` both render raw values.",
    ],
    safeForms: [
      "railway variable list --json | jq -r 'keys[]'",
      "railway variable list --json | jq -r 'keys | length'",
    ],
  },
];

/**
 * `jq` tokens that are PERMITTED inside a key-projecting filter.
 *
 * Whitelist of whole tokens rather than a shape regex: an unrecognised token
 * (`.[]`, `to_entries`, a field name) means the filter may render a value, so
 * it is NOT a carve-out and the command denies. Fail-closed by construction.
 *
 * Permitted is NOT sufficient on its own — see {@link VALUE_REDUCING_JQ_TOKENS}.
 */
const KEY_ONLY_JQ_TOKENS: ReadonlySet<string> = new Set([
  ".",
  "|",
  "keys",
  "keys[]",
  "keys_unsorted",
  "keys_unsorted[]",
  "length",
  "sort",
  "[]",
]);

/**
 * The tokens that actually DISCARD values. At least one must be present.
 *
 * The allow-list alone is not enough, and the gap is not hypothetical: this
 * check's own test caught it. `.` is legitimately permitted as a pass-through
 * inside `. | keys`, but `jq '.'` — every token permitted — renders the entire
 * object, values and all. A filter made only of pass-through tokens reduces
 * nothing, so a positive requirement is needed alongside the negative one.
 */
const VALUE_REDUCING_JQ_TOKENS: ReadonlySet<string> = new Set([
  "keys",
  "keys[]",
  "keys_unsorted",
  "keys_unsorted[]",
  "length",
]);

/**
 * Does this `jq` stage render only key NAMES?
 *
 * `railway variable list --json | jq -r 'keys[]'` is the safe recipe this
 * guard steers callers toward, so it must not be denied — the same reasoning
 * that carves counting sinks out of the process-listing check.
 */
export function isKeyOnlyJqStage(program: string, tokens: string[]): boolean {
  if (program !== "jq") return false;
  const filters = tokens
    .slice(1)
    .filter((t) => !t.startsWith("-"))
    .map(stripSurroundingQuotes);
  if (filters.length === 0) return false;
  return filters.every((filter) => {
    const parts = filter
      .replace(/\|/g, " | ")
      .split(/\s+/)
      .filter((p) => p.length > 0);
    if (parts.length === 0) return false;
    if (!parts.every((p) => KEY_ONLY_JQ_TOKENS.has(p))) return false;
    // Every token permitted is not enough — the filter must actually reduce.
    return parts.some((p) => VALUE_REDUCING_JQ_TOKENS.has(p));
  });
}

/** Does this stage consume its input without rendering any variable VALUE? */
export function isValueSuppressingStage(program: string, tokens: string[]): boolean {
  if (takesInputAsArguments(tokens)) return false;
  return isNonEmittingSink(program, tokens) || isKeyOnlyJqStage(program, tokens);
}

/**
 * The POSITIONAL arguments of a command, skipping flags AND their values.
 *
 * A naive `filter(t => !t.startsWith("-"))` treats a flag's value as a
 * positional, which shifts every later positional left by one. That is a
 * silent BYPASS rather than a parsing nicety: `railway -s api variable list`
 * yields noun=`api`, matches no spec, and the dump is allowed.
 *
 * `--flag=value` needs no skip — the value rides on the flag token. A bare
 * `--` terminator ends flag parsing entirely.
 */
export function positionalArgs(tokens: string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const args = tokens.slice(1);
  let flagsDone = false;

  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === undefined) continue;
    if (!flagsDone && t === "--") {
      flagsDone = true;
      continue;
    }
    if (!flagsDone && t.startsWith("-") && t !== "-") {
      if (t.includes("=")) continue; // `--service=api` carries its own value
      if (valueFlags.has(t)) i++; // consume the flag's VALUE
      continue;
    }
    out.push(t);
  }
  return out;
}

/** Would this invocation print environment-variable values? */
export function isSecretDumpingCliInvocation(
  program: string,
  tokens: string[]
): SecretDumpingCliSpec | null {
  const spec = SECRET_DUMPING_CLI_SPECS.find((s) => s.program === program);
  if (!spec) return null;

  const positionals = positionalArgs(tokens, spec.valueFlags);
  const noun = positionals[0];
  if (noun === undefined || !spec.nouns.has(noun)) return null;

  const verb = positionals[1];
  if (verb !== undefined && spec.safeVerbs.has(verb)) return null;

  return spec;
}

/**
 * Find vendor-CLI invocations whose env-var VALUES would reach the transcript.
 *
 * Pipeline-scoped for the same reason {@link findProcessListingReads} is: the
 * documented safe form is a key-projecting `jq` stage, and a guard that denied
 * its own recommended remedy would push callers back to the unsafe form. The
 * suppressing stage is looked for ANYWHERE downstream — once keys have been
 * projected, no later stage can resurrect the values.
 */
export function findSecretDumpingCliReads(command: string): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  if (!command) return hits;

  for (const stages of splitPipelines(command)) {
    for (const [index, stage] of stages.entries()) {
      const tokens = tokenize(stage);
      if (tokens.length === 0) continue;
      const program = programOf(tokens);
      if (!program) continue;

      const spec = isSecretDumpingCliInvocation(program, tokens);
      if (!spec) continue;

      const suppressedDownstream = stages.slice(index + 1).some((later) => {
        const laterTokens = tokenize(later);
        const laterProgram = programOf(laterTokens);
        return laterProgram !== null && isValueSuppressingStage(laterProgram, laterTokens);
      });
      if (suppressedDownstream) continue;

      hits.push({ segment: stage, reader: program, path: spec.label, kind: "cli-env-dump" });
    }
  }
  return hits;
}

// ── Environment dumps ───────────────────────────────────────────────────────
//
// A fifth channel. `env` and `printenv` with no program to run and no variable
// named print every variable with its value, and an agent shell's environment
// carries API keys and connection strings. The command names no path, no script
// and no argv column, so the four checks above cannot see it. `env` is also a
// wrapper (`env NAME=value program`), which is why {@link PROGRAM_PREFIXES}
// skips it; this check is the one place that looks at what `env` itself does.

/** Programs whose own job is to print the environment. */
const ENV_DUMP_PROGRAMS: ReadonlySet<string> = new Set(["env", "printenv"]);

/** `env` options after which nothing of the inherited environment is printed. */
const ENV_PRINTS_NOTHING = /^(-[0v]*i[0v]*|-|--ignore-environment|--help|--version)$/;

/**
 * A part of a variable name, between underscores, that marks a credential.
 * `TOKENS` is left out on purpose: `MAX_OUTPUT_TOKENS` is a count.
 */
const CREDENTIAL_NAME_PART =
  /^(.*(PASSWORD|PASSWD|SECRET|APIKEY|CREDENTIAL)S?|.*TOKEN|KEYS?|PAT|DSN|BEARER|AUTHORIZATION)$/;

/** Parts that mark a password only beside another part: `MYSQL_PWD`, not the shell's own `PWD`. */
const PASSWORD_ABBREVIATION = /^(PWD|PASS)$/;

/** Variable names that hold a connection string, which embeds a password. */
const CONNECTION_STRING_NAME =
  /DATABASE_UR[LI]|(POSTGRES|PG|DB|REDIS|MONGO|MONGODB|AMQP)_(URL|URI)$|CONNECTION_?STRING/;

/** Flags of a later stage that reads a secret from its input and prints none of it. */
const SECRET_FROM_INPUT_FLAGS: ReadonlySet<string> = new Set(["--password-stdin", "--with-token"]);

/** Is this the name of a variable that would hold a credential? */
export function isCredentialVariableName(name: string): boolean {
  const upper = name.toUpperCase();
  const parts = upper.split("_");
  return (
    CONNECTION_STRING_NAME.test(upper) ||
    parts.some((part) => CREDENTIAL_NAME_PART.test(part)) ||
    (parts.length > 1 && parts.some((part) => PASSWORD_ABBREVIATION.test(part)))
  );
}

/** The command string given to `env -S` / `--split-string`, when `option` is that option. */
function splitStringOf(option: string, following: string | undefined): string | null {
  if (option === "-S" || option === "--split-string") return following ?? "";
  const attached = /^(?:--split-string=|-S)(.+)$/.exec(option);
  return attached ? (attached[1] ?? "").replace(/^['"]|['"]$/g, "") : null;
}

/**
 * What an `env` or `printenv` stage would print of the environment, or `null`
 * when it prints no inherited value: `env` wrapping a program, `env -i`, or
 * `printenv` of variables whose names are not a credential's.
 */
export function environmentDumpOf(tokens: string[]): string | null {
  const at = programIndex(tokens, ENV_DUMP_PROGRAMS);
  if (at === -1) return null;
  const word = (tokens[at] ?? "").replace(/^[({]+/, "").replace(/\)+$/, "");
  const program = word.slice(word.lastIndexOf("/") + 1);
  const rest = tokens.slice(at + 1);
  if (program === "printenv") {
    if (rest.includes("--help") || rest.includes("--version")) return null;
    const names = rest.filter((t) => !t.startsWith("-"));
    if (names.length === 0) return "printenv (every variable)";
    const named = names.find(isCredentialVariableName);
    return named === undefined ? null : `printenv ${named} (a credential-named variable)`;
  }
  if (program !== "env") return null;

  let next = 0;
  for (; next < rest.length; next++) {
    const t = rest[next] ?? "";
    if (t === "--") {
      next++;
      break;
    }
    // After `-i` nothing inherited is left to print, whatever runs next.
    if (ENV_PRINTS_NOTHING.test(t)) return null;
    const split = splitStringOf(t, rest[next + 1]);
    if (split !== null) {
      // The value of `-S` is the command line `env` goes on to run.
      const apart = t === "-S" || t === "--split-string";
      const after = rest.slice(next + (apart ? 2 : 1));
      return environmentDumpOf(["env", ...tokenize(split), ...after]);
    }
    if (ENV_VALUE_FLAGS.has(t)) next++;
    else if (!t.startsWith("-") && !SHELL_ASSIGNMENT.test(t)) break;
  }
  if (next >= rest.length) return "env (every variable)";
  // `env` wraps a program: look at that program, and its own wrappers, in turn.
  return environmentDumpOf(rest.slice(next));
}

/** Targets that are the terminal, so a redirect to one still prints. */
const TERMINAL_TARGETS: ReadonlySet<string> = new Set(["/dev/stdout", "/dev/stderr", "/dev/tty"]);

/** Does this stage send its stdout to a file, so that it prints nothing? */
function stdoutGoesToFile(tokens: string[]): boolean {
  return tokens.some(
    (t, i) => /^(1|&)?>{1,2}\|?$/.test(t) && !TERMINAL_TARGETS.has(tokens[i + 1] ?? "")
  );
}

/** Does this stage throw its stdout away? Only `/dev/null` counts; a file is judged as before. */
function stdoutIsDiscarded(tokens: string[]): boolean {
  // The LAST redirect of stdout decides: `>/dev/null 1>&2` prints after all.
  const last = tokens.findLastIndex((t) => /^(1|&)?>/.test(t));
  return (
    last !== -1 && /^(1|&)?>{1,2}\|?$/.test(tokens[last] ?? "") && tokens[last + 1] === "/dev/null"
  );
}

/** A stage's words with redirect operators as words of their own, and no trailing `&`. */
function stageWords(stage: string): string[] {
  return tokenize(spaceRedirects(stage)).filter((t) => t !== "&");
}

/**
 * Can what stage `index` prints reach the transcript? Not when it, or a later
 * stage, sends stdout to a file; nor when a later stage only counts, or is a
 * login that reads the secret from its input (`docker login --password-stdin`).
 *
 * A later stage that keeps names by a filter (`| cut -d= -f1`) is NOT taken as
 * safe: a line of a multi-line value that holds no `=` is printed whole.
 */
function dumpReachesTranscript(stages: string[], index: number): boolean {
  return !stages.slice(index).some((stage, offset) => {
    const words = stageWords(stage);
    if (stdoutGoesToFile(words)) return true;
    if (offset === 0) return false;
    const program = programOf(words);
    if (program === null || takesInputAsArguments(words)) return false;
    const loginReadsItsInput =
      words.includes("login") && words.some((t) => SECRET_FROM_INPUT_FLAGS.has(t));
    return isNonEmittingSink(program, words) || loginReadsItsInput;
  });
}

/** The command string a `bash -c '…'` stage hands to its shell, or `null`. */
export function shellPayloadOf(program: string, tokens: string[]): string | null {
  if (!SHELL_DASH_C_PROGRAMS.has(program)) return null;
  const flag = tokens.findIndex((t) => isDashCFlag(t));
  return (flag === -1 ? undefined : tokens[flag + 1]) ?? null;
}

/**
 * A command without its `#` comments: an unquoted `#` at the start of a word,
 * to the end of the line. `env # show all` is `env`.
 */
export function withoutComments(command: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === "#" && (i === 0 || /[\s;&|(]/.test(command.charAt(i - 1)))) {
      while (i + 1 < command.length && command.charAt(i + 1) !== "\n") i++;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * A command without its here-document bodies. A body is text for a file or for
 * a program's stdin, not a command, unless the program it is fed to is a shell.
 */
export function withoutHeredocBodies(command: string): string {
  const kept: string[] = [];
  let until: string | null = null;
  for (const line of command.split("\n")) {
    if (until !== null) {
      if (line.trim() === until) until = null;
      continue;
    }
    kept.push(line);
    const opened = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line);
    const fedToShell = /(^|[\s;&|(/])(bash|sh|zsh|dash|ksh)\b[^|;&]*<</.test(line);
    if (opened && !fedToShell) until = opened[2] ?? null;
  }
  return kept.join("\n");
}

/**
 * Find `env` / `printenv` invocations whose values would reach the transcript.
 *
 * Pipeline-scoped like {@link findProcessListingReads}: a dump that reaches a
 * counting sink (`| wc -l`, `| grep -c`, `| grep -q`) or a file renders no
 * value. The same holds for a dump inside a `bash -c '…'` payload, whose sink
 * or redirect stands outside the payload.
 */
export function findEnvironmentDumps(command: string): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  if (!command) return hits;

  for (const stages of splitPipelines(withoutComments(withoutHeredocBodies(command)))) {
    for (const [index, stage] of stages.entries()) {
      const { args } = separateRedirects(stageWords(stage));
      const start = programIndex(args);
      const payload =
        start === -1 ? null : shellPayloadOf(programOf(args) ?? "", args.slice(start));
      const dump = payload === null ? environmentDumpOf(args) : null;
      if (payload === null && dump === null) continue;
      if (!dumpReachesTranscript(stages, index)) continue;

      if (payload !== null) {
        hits.push(...findEnvironmentDumps(payload));
      } else if (dump !== null) {
        const reader = dump.slice(0, dump.indexOf(" "));
        hits.push({ segment: stage, reader, path: dump, kind: "env-dump" });
      }
    }
  }
  return hits;
}

/** Scan a tool_input for all distinct secret-read AND secret-script-invocation hits. */
export function findInToolInput(
  toolInput: Record<string, unknown>,
  startDirectory = ""
): SecretReadHit[] {
  const hits: SecretReadHit[] = [];
  const seen = new Set<string>();
  for (const s of collectStrings(toolInput)) {
    for (const hit of [
      ...findSecretReads(s, s === toolInput.command ? startDirectory : ""),
      ...findSecretScriptInvocations(s),
      ...findProcessListingReads(s),
      ...findSecretDumpingCliReads(s),
      ...findEnvironmentDumps(s),
    ]) {
      const key = `${hit.kind}::${hit.reader}::${hit.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(hit);
    }
  }
  return hits;
}

/**
 * The folder, the key files and the explicit list of names. The name-resemblance
 * pattern is left out (it would refuse documents about secrets), and so are
 * examples, templates and public keys.
 */
function isRefusedForRead(path: string): boolean {
  if (isProtectedKeyPath(path)) return true;
  if (/\.(example|sample|template|pub)$/i.test(path)) return false;
  return EXPLICIT_SECRET_PATH_PATTERNS.some((re) => re.test(path));
}

/** The reader named in a hit from Claude Code's Grep tool. */
const GREP_TOOL = "Grep";

/**
 * A content search of a protected file through Claude Code's Grep tool.
 *
 * Only `output_mode: "content"` prints matching lines; the default
 * (`files_with_matches`) and `count` print names and numbers. The file is named
 * by `path`, by `glob`, or by the two together; `pattern` is never a path. A
 * search with no path walks the call's working directory.
 */
export function findGrepToolReads(toolInput: Record<string, unknown>, cwd = ""): SecretReadHit[] {
  if (toolInput.output_mode !== "content") return [];
  const path = typeof toolInput.path === "string" ? toolInput.path : "";
  const glob = typeof toolInput.glob === "string" ? toolInput.glob : "";
  // A glob that starts with `!` EXCLUDES what it names; a brace list names each alternative.
  const globs = glob === "" || glob.startsWith("!") ? [] : expandBraces(glob);
  const named = [path, ...globs, ...(path ? globs.map((g) => `${path}/${g}`) : [])];
  const searchRoot = resolveFrom(cwd, path || ".");
  const hit =
    named.filter((c) => c !== "").find(isRefusedForRead) ??
    (isProtectedKeyPath(searchRoot) ? searchRoot : null);
  return hit ? [{ segment: hit, reader: GREP_TOOL, path: hit, kind: "file-read" }] : [];
}

// ── Minsky's own file readers and searchers ─────────────────────────────────
//
// `session.read_file`, `session.grep_search`, `repo.read_file` and `repo.search`
// return file content the way `Read` and `Grep` do. Each is judged by the fields
// its own parameter definition has (`packages/domain/src/schemas/file-schemas.ts`,
// `src/adapters/shared/commands/repo.ts`); no other field is read, and none is
// ever read as a command: a `query` of `env` is a search for that word.

const SESSION_READ_TOOL = "session_read_file";
const SESSION_SEARCH_TOOL = "session_grep_search";
const REPO_READ_TOOL = "repo_read_file";
const REPO_SEARCH_TOOL = "repo_search";

/** The name the hooks know a Minsky tool by, whatever its server is called (`readInput`). */
const MINSKY_TOOL_PREFIX = "mcp__minsky__";

/**
 * Where a workspace stands, as far as a path needs it. The tool looks the
 * directory up in its records; the conventional place is enough here, because
 * it only decides what a `..` in a relative path leaves.
 */
const workspaceRootOf = (sessionId: unknown): string =>
  `~/.local/state/minsky/sessions/${typeof sessionId === "string" ? sessionId : ""}`;

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * A file read: `Read`'s rule set on the path as given, and the folder and key
 * files also on the path as the tool resolves it (an absolute path as it is, any
 * other from `root`).
 */
function fileReadHits(reader: string, path: string, root: string): SecretReadHit[] {
  if (path === "") return [];
  const refused = isRefusedForRead(path) || isProtectedKeyPath(resolveFrom(root, path));
  return refused ? [{ segment: path, reader, path, kind: "file-read" }] : [];
}

/** A git pathspec that EXCLUDES what it names: `:!path`, `:^path`, `:(exclude)path`. */
const EXCLUDING_PATHSPEC = /^:(!|\^|\(exclude\))/;

/** One entry per tool: the hits for that tool's input. `cwd` is the caller's directory. */
const MINSKY_READERS: Readonly<
  Record<string, (toolInput: Record<string, unknown>, cwd: string) => SecretReadHit[]>
> = {
  // `path` is relative to the workspace root, or absolute inside it.
  [SESSION_READ_TOOL]: (toolInput) =>
    fileReadHits(SESSION_READ_TOOL, textOf(toolInput.path), workspaceRootOf(toolInput.sessionId)),

  // `path` is relative to the server's working directory; the caller's stands in for it.
  [REPO_READ_TOOL]: (toolInput, cwd) => fileReadHits(REPO_READ_TOOL, textOf(toolInput.path), cwd),

  // Searches the whole workspace. Lines are returned unless `files_only` is set;
  // `include_pattern` is the one field that can name a file, and a pattern that
  // starts with `!` excludes. `exclude_pattern` names what is left out.
  [SESSION_SEARCH_TOOL]: (toolInput) => {
    const include = textOf(toolInput.include_pattern);
    if (toolInput.files_only === true || include === "" || include.startsWith("!")) return [];
    const named = expandBraces(include).find(isRefusedForRead);
    return named === undefined
      ? []
      : [{ segment: named, reader: SESSION_SEARCH_TOOL, path: named, kind: "file-read" }];
  },

  // `git grep -n`: always returns the matching lines. `path` is a pathspec.
  [REPO_SEARCH_TOOL]: (toolInput, cwd) => {
    const path = textOf(toolInput.path);
    if (EXCLUDING_PATHSPEC.test(path)) return [];
    const searchRoot = resolveFrom(cwd, path || ".");
    const named =
      path !== "" && isRefusedForRead(path)
        ? path
        : isProtectedKeyPath(searchRoot)
          ? searchRoot
          : null;
    return named === null
      ? []
      : [{ segment: named, reader: REPO_SEARCH_TOOL, path: named, kind: "file-read" }];
  },
};

/** Readers whose refusal names the file-read forms; searchers whose refusal names the passing search. */
const MINSKY_FILE_READERS: ReadonlySet<string> = new Set([SESSION_READ_TOOL, REPO_READ_TOOL]);
const MINSKY_SEARCHERS: ReadonlySet<string> = new Set([SESSION_SEARCH_TOOL, REPO_SEARCH_TOOL]);

/**
 * The hits for one tool call. The native `Read` tool names a file and runs no
 * command (mt#6054), and so do `Grep` and Minsky's four readers; every other
 * matched tool carries command text.
 */
export function findForCall(input: ToolHookInput): SecretReadHit[] {
  const toolInput = input.tool_input ?? {};
  const minskyReader = input.tool_name.startsWith(MINSKY_TOOL_PREFIX)
    ? MINSKY_READERS[input.tool_name.slice(MINSKY_TOOL_PREFIX.length)]
    : undefined;
  if (minskyReader) return minskyReader(toolInput, input.cwd ?? "");
  if (input.tool_name === GREP_TOOL) return findGrepToolReads(toolInput, input.cwd ?? "");
  if (input.tool_name === "Read") {
    const path = toolInput.file_path;
    return typeof path === "string" && isRefusedForRead(path)
      ? [{ segment: path, reader: "Read", path, kind: "file-read" }]
      : [];
  }
  // The harness's folder can only add a refusal here, so `Monitor` keeps it.
  const harness = input.tool_name === MONITOR_TOOL ? input.cwd : undefined;
  return findInToolInput(toolInput, commandStartDirectory(input) ?? harness ?? "");
}

/**
 * Build the denial message.
 *
 * States WHY rather than only refusing, and names the safe forms — the guard
 * should teach the presence-check shape, since "how do I check this without
 * printing it" is the question the caller actually has. The redaction warning
 * is load-bearing: R3 happened to an agent who DID redact.
 */
export function buildDenialReason(hits: SecretReadHit[]): string {
  // Match each kind EXACTLY. This was `!== "script-invocation"` while there
  // were only two kinds; left that way, a third kind would silently render
  // under the file-read heading and offer file-read remedies.
  const fileHits = hits.filter((h) => h.kind === "file-read");
  const scriptHits = hits.filter((h) => h.kind === "script-invocation");
  const processHits = hits.filter((h) => h.kind === "process-listing");
  const cliDumpHits = hits.filter((h) => h.kind === "cli-env-dump");
  const envDumpHits = hits.filter((h) => h.kind === "env-dump");

  const lines: string[] = [
    "This command would print credentials into the persisted, ingested transcript.",
    "Shell output goes into the persisted transcript AND to the model provider,",
    "so the value is durable and off-machine before anyone can react.",
    "",
  ];

  if (fileHits.length > 0) {
    lines.push(
      "Blocked read(s):",
      fileHits.map((h) => `  - ${h.reader} … ${h.path}`).join("\n"),
      "",
      "Do NOT pipe the output through a redaction filter instead. A sed/awk pattern",
      "that fails to match emits its input UNCHANGED, and nothing in the output",
      "distinguishes that from a redaction that worked — this is exactly how a",
      "production DB password leaked on 2026-08-01 (mt#3282, mem#808).",
      "",
      "Use a form that cannot emit the value:",
      "  grep -c connectionString <file>     # count, not the line",
      "  grep -q connectionString <file>     # exit status only",
      "  test -f <file> && echo present",
      "  jq -r 'keys[]' <file.json>          # key names only",
      "  minsky security check-credentials --quiet --file <file>   # exit 0 clean, 1 found",
      "Every file under ~/.config/minsky/ is refused, whatever its name.",
      ""
    );
    if (fileHits.some((h) => h.reader === GREP_TOOL)) {
      lines.push(
        'With the Grep tool, output_mode "count" or "files_with_matches" prints no line',
        "and passes; only a content search of such a file is refused.",
        ""
      );
    }
    if (fileHits.some((h) => MINSKY_FILE_READERS.has(h.reader))) {
      lines.push(
        "Minsky's file readers return the file's lines, so this file is refused as for Read.",
        "To check it without printing a value, run one of the forms above in a shell",
        "(Bash or session_exec). Examples, templates and public keys (.example, .sample,",
        ".template, .pub) stay readable.",
        ""
      );
    }
    if (fileHits.some((h) => MINSKY_SEARCHERS.has(h.reader))) {
      lines.push(
        "session_grep_search passes with files_only: true (names, no lines), and with an",
        "include_pattern that does not name such a file. repo_search always prints the",
        "matching lines: point its path elsewhere, or count in a shell with grep -c.",
        ""
      );
    }
  }

  if (scriptHits.length > 0) {
    lines.push(
      "Blocked invocation(s) — this script's stdout IS a credential by design:",
      scriptHits.map((h) => `  - ${h.reader} ${h.path}`).join("\n"),
      "",
      "It runs unattended only as a subprocess of its sanctioned, gated caller;",
      "there is no safe way to invoke it directly, with or without extra flags.",
      "",
      "To check whether the DB is configured without printing the credential, use:",
      "  bun run src/cli.ts persistence check      # or the persistence_check MCP tool",
      ""
    );
  }

  if (processHits.length > 0) {
    lines.push(
      "Blocked process listing(s) — these print other processes' ARGV:",
      processHits.map((h) => `  - ${h.reader} (${h.path})`).join("\n"),
      "",
      "argv is world-readable, and a secret passed as a command-line argument by",
      "ANY process on this machine lands in that output. Nothing in your command",
      "names a secret — that is what makes this one easy to miss: on 2026-08-08 a",
      "`ps` looking for a stuck git process printed a live GitHub token that a",
      "`docker run -e TOKEN=<value>` row happened to carry (mt#3850).",
      "",
      "Select columns that cannot carry a value:",
      "  ps -eo pid,etime,comm               # comm is the executable NAME only",
      "",
      "Or keep the argv column and end the pipeline in a counting sink, which",
      "renders no row (these are ALLOWED and are the recommended diagnostic form):",
      "  ps -eo command | grep -c <pattern>",
      "  ps -eo command | grep -q <pattern>",
      ""
    );
    if (processHits.some((h) => h.reader === "pgrep")) {
      lines.push(
        "For pgrep, either flag alone passes, and so does a counting sink:",
        "  pgrep -f <pattern>                  # matches on argv, prints ids only",
        "  pgrep -l <pattern>                  # id and process NAME",
        "  pgrep -fl <pattern> | grep -c <pattern>",
        ""
      );
    }
  }

  if (envDumpHits.length > 0) {
    lines.push(
      "Blocked environment dump(s) — these print variables WITH their values:",
      envDumpHits.map((h) => `  - ${h.path}`).join("\n"),
      "",
      "A shell's environment carries API keys and connection strings, and a filter",
      "after the dump (`| grep`, `| sort`, `| head`) still prints the lines it keeps.",
      "",
      "Look without printing a value (these pass):",
      '  [ -n "$NAME" ] && echo present      # set or not, never the value',
      "  env | grep -c '^NAME='              # count, not the line",
      "  awk 'BEGIN { for (k in ENVIRON) print k }'   # names only",
      "  env NAME=value <program>            # running a program is not a dump",
      "`printenv NAME` passes for a variable whose name is not a credential's.",
      ""
    );
  }

  if (cliDumpHits.length > 0) {
    lines.push(
      "Blocked command(s) — this CLI prints every variable WITH its value:",
      cliDumpHits.map((h) => `  - ${h.reader} (${h.path})`).join("\n"),
      "",
      // Vendor-specific lines come from the matched spec(s), so adding a CLI
      // does not leave the denial talking about Railway (PR #3336 R1).
      ...cliDumpSpecsFor(cliDumpHits).flatMap((s) => [...s.denialNotes, ""]),
      "Project the keys, which is ALLOWED and is the recommended form:",
      ...cliDumpSpecsFor(cliDumpHits).flatMap((s) => s.safeForms.map((f) => `  ${f}`)),
      "",
      "If a keys-only run came back empty, do NOT re-run it without the filter to",
      "see the error — that is how this channel leaked on 2026-08-25. Show stderr",
      "and KEEP the filter, then read the error above the key list.",
      "",
      "To read ONE value without rendering it, assign it instead of printing:",
      "  V=$(<list-cmd> --json | jq -r '.SOME_KEY'); [ -n \"$V\" ] && echo present",
      ""
    );
  }

  lines.push(
    "If you need the value itself, read it into a variable without printing it,",
    "or get it through a masked surface (`credentials.request`, the cockpit",
    "credentials widget, or the platform's env-var UI).",
    "If a safe probe fails, fix it and repeat it in its safe form, never in one that prints.",
    "",
    `Override (only when the file provably holds no secret): set ${OVERRIDE_ENV_VAR}=1.`
  );

  return lines.join("\n");
}

/**
 * The distinct specs behind a set of cli-env-dump hits, in list order.
 *
 * Lets the denial render each matched vendor's own guidance instead of
 * hardcoding Railway's (PR #3336 R1, non-blocking).
 */
function cliDumpSpecsFor(hits: SecretReadHit[]): SecretDumpingCliSpec[] {
  const programs = new Set(hits.map((h) => h.reader));
  return SECRET_DUMPING_CLI_SPECS.filter((s) => programs.has(s.program));
}

/** True when the override env var is set to an affirmative value. */
export function isOverrideSet(value: string | undefined): boolean {
  return isTruthyEnvValue(value);
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible pure function (ADR-028 D1/D2)
// ---------------------------------------------------------------------------

export function run(input: ToolHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const overrideVal = process.env[OVERRIDE_ENV_VAR];
  if (isOverrideSet(overrideVal)) {
    return {
      auditLines: [
        `[block-secret-file-read] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`,
      ],
    };
  }

  const hits = findForCall(input);
  if (hits.length > 0) {
    return { deny: { reason: buildDenialReason(hits) } };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Entry point (fail-open: any error allows the call)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  try {
    const overrideVal = process.env[OVERRIDE_ENV_VAR];
    const input = await readInput<ToolHookInput>();

    if (isOverrideSet(overrideVal)) {
      process.stdout.write(
        `[block-secret-file-read] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`
      );
      process.exit(0);
    }

    const hits = findForCall(input);
    if (hits.length > 0) {
      const output: HookOutput = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: buildDenialReason(hits),
        },
      };
      process.stdout.write(`${JSON.stringify(output)}\n`);
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `[block-secret-file-read] fail-open: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(0);
  }
}
