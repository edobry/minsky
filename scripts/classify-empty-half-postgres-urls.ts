#!/usr/bin/env bun
/**
 * mt#4965 — classify stored transcript content that carries a Postgres URL with an
 * unredacted userinfo, WITHOUT emitting any of it, then re-scrub only what is real.
 *
 * It started with URLs that have an empty username or password, hence the file
 * name. Since mt#5918 it also reads the ordinary `user:password@` form, and counts
 * separately the URLs with a password on a local host.
 *
 * ## Why this exists
 *
 * `CREDENTIAL_SHAPES`'s `postgres-url-credentials` required a non-empty username
 * AND password until mt#4963, so a URL with either half empty matched nothing and
 * the ingest scrubber passed it through verbatim. `postgresql://:<pw>@host/db` // gitleaks:allow
 * exposes a real password with only the username empty. mt#4963 closed the
 * forward direction; rows already ingested were never redacted, and this is that
 * remainder.
 *
 * ## The output contract, which is the whole point
 *
 * **This script never prints matched text, on any path, including its error
 * paths.** Everything it emits is a count, a verdict, or a non-reversible
 * `sha256` prefix used only to correlate a row across runs. That is not a
 * courtesy: the content under examination may be a live credential, and stdout
 * here is persisted to disk AND ingested into the transcripts DB — printing it
 * would recreate, in this script's own output, the exact leak it exists to
 * remediate. mem#634's sweep did the same thing for the same reason, and calls
 * this "print-guard discipline".
 *
 * ## A shape match is NOT a credential
 *
 * Per mem#972, a shape match you have not inspected is `unknown`, not a finding —
 * and here you deliberately cannot inspect it. So the script CLASSIFIES rather
 * than concluding, and its three verdicts are honest about that:
 *
 *   - `synthetic`   — matches a documentation/placeholder shape. Safe.
 *   - `real-shaped` — does NOT look like a placeholder. NOT proven real; it is
 *                     the population that warrants scrubbing and, if any exist,
 *                     an operator escalation about rotation.
 *   - `undecidable` — the discriminators disagree or the sample is too short.
 *
 * The strongest discriminator mem#634 used — `sha256` hash-match against the live
 * config values — is deliberately NOT implemented here, because it requires
 * reading the credential store, which `block-secret-file-read` blocks and which
 * this script has no business doing. It is the documented ESCALATION if the
 * `real-shaped` count is non-zero, run by someone who can supply those values.
 *
 * ## A local host is not an example
 *
 * The live Minsky database runs on this Mac, so `127.0.0.1` or `localhost` can
 * carry a real password. A local URL is judged by its password alone. Only hosts
 * that no database can answer on (`example.com`, `.invalid`, the word `host`)
 * make a URL an example whatever its password is.
 *
 * ## Which places
 *
 * `stored-chat-places.ts` lists every table and column that holds words of a chat.
 * The script compares that list with the database it runs on and names everything
 * it does not cover, with the reason.
 *
 * ## Usage
 *
 *   bun scripts/classify-empty-half-postgres-urls.ts
 *   bun scripts/classify-empty-half-postgres-urls.ts --exclude-after 2026-09-04
 *   bun scripts/classify-empty-half-postgres-urls.ts --execute
 *   bun scripts/classify-empty-half-postgres-urls.ts --execute --live-database <host:port/name>
 *
 * Without `--execute` nothing is changed. With it, every address that the script
 * counts is replaced by the marker that `scrubText` puts into new chat lines, the
 * examples included, because a `synthetic` verdict can be wrong. Rows that
 * `--exclude-after` leaves out are neither counted nor cleaned.
 *
 * A database counts as live unless its server is marked as a throwaway
 * (`persistence/live-database.ts`). There `--execute` alone is refused: a second
 * flag has to name the database.
 *
 * It reads one table after the other, at most 8 MB of chat text at a time, or one
 * row where a single row is larger. Each portion is cleaned in its own transaction
 * with its rows locked, so a chat that grows meanwhile loses nothing. After a
 * failure the finished portions stay clean, and a new run does the rest.
 *
 * Reads `MINSKY_PERSISTENCE_POSTGRES_URL` (the canonical override — mt#4789
 * established that `DATABASE_URL` is read nowhere in the config-resolution path)
 * or `DATABASE_URL` for parity with the sibling smoke scripts. With neither set it
 * uses Minsky's configured database, which on this Mac is the LIVE one, so a test
 * must set the first. Skips with exit 0 when no address is found at all.
 */

import "reflect-metadata";
import { createHash } from "crypto";
import { parseArgs } from "node:util";
import type postgres from "postgres";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import {
  auditPlaces,
  CHAT_TABLES,
  OTHER_TABLES,
  STORED_COLUMNS_QUERY,
  type CleanedTable,
  type PlaceAudit,
  type StoredColumn,
} from "./stored-chat-places";

/**
 * Resolved INSIDE `main()`, never at module scope.
 *
 * A top-level `process.exit(0)` on a missing env var is a landmine for any
 * importer: the first version of this file had one, and importing the module
 * from its test killed the test process before a single case ran — `bun test`
 * exited 0 having executed NOTHING. A green signal backed by zero coverage is
 * the same shape as the defect this whole task is about, so it is worth naming:
 * module scope is for declarations, and anything that can END THE PROCESS
 * belongs behind the `import.meta.main` guard.
 */
async function resolveConnectionString(): Promise<string | undefined> {
  const override = process.env["MINSKY_PERSISTENCE_POSTGRES_URL"] || process.env["DATABASE_URL"];
  if (override) return override;

  // Fall back to Minsky's own configuration resolution rather than requiring the
  // operator to put a connection string on the command line.
  //
  // That is a SECURITY property, not a convenience: passing it through the shell
  // means the value transits an env assignment or a command substitution, and
  // argv is world-readable to any process listing (see
  // `terminal-command-best-practices.mdc §A process listing is the third
  // channel`). Reading it in-process keeps it off every channel this script is
  // otherwise careful about.
  try {
    const { getConfiguration, initializeConfiguration, CustomConfigFactory } = await import(
      "@minsky/domain/configuration"
    );
    const { getEffectivePersistenceConfig } = await import(
      "@minsky/domain/configuration/persistence-config"
    );
    // `getConfiguration()` throws until the factory has run — the same
    // initialization the sibling scripts (`verify-memory-worklists.ts`,
    // `smoke-transcript-sweep.ts`, `export-gource-log.ts`) perform.
    await initializeConfiguration(new CustomConfigFactory(), {
      workingDirectory: process.cwd(),
    });
    return getEffectivePersistenceConfig(getConfiguration()).connectionString;
  } catch (err) {
    console.error(`config resolution failed: ${describeFailure(err)}`);
    return undefined;
  }
}

/**
 * The kind of an error and its code, such as `PostgresError 23505`. Never the
 * message: a driver quotes the row there, and a config error the connection string.
 */
export function describeFailure(error: unknown): string {
  const { name, code } = Object(error) as { name?: unknown; code?: unknown };
  const parts = [name, code].filter((part) => /^\w{1,40}$/.test(String(part ?? "")));
  return parts.join(" ") || "unknown error";
}

export interface Options {
  execute: boolean;
  /** An ISO date. Rows from then on are left out. */
  excludeAfter?: string;
  /** The live database that `--execute` may write to, as `host:port/name`. */
  liveDatabase?: string;
}

/** Throws on an unknown flag, a missing value and a date that is none. */
export function readOptions(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      execute: { type: "boolean", default: false },
      "exclude-after": { type: "string" },
      "live-database": { type: "string" },
    },
  });
  const day = values["exclude-after"];
  if (day !== undefined && Number.isNaN(Date.parse(day))) {
    throw new Error("--exclude-after needs a date, such as 2026-09-04");
  }
  return {
    execute: values.execute,
    excludeAfter: day === undefined ? undefined : new Date(day).toISOString(),
    liveDatabase: values["live-database"],
  };
}

/** Why `--execute` may not write to this database, or null when it may. */
export function whyRefused(
  /** From `whyDatabaseIsLive`: null for a throwaway. */
  liveReason: string | null,
  target: string,
  named: string | undefined
): string | null {
  if (named !== undefined && named !== target) return "--live-database names another database";
  if (liveReason !== null && named === undefined) {
    return `this database counts as live, because ${liveReason}`;
  }
  return null;
}

/**
 * Match a Postgres URL with a non-empty userinfo. `secret` is the password, or the
 * username when the password is empty. `host` starts at the host and runs to the
 * end of the URL. Neither is ever printed.
 *
 * The trailing `HOST` is NOT decoration — it captures the HOST, and
 * without it the placeholder-host check is dead code (PR #3621 R1, BLOCKING).
 * It stops where the next address begins, so each address of a list without spaces
 * is judged by itself (mt#5945).
 *
 * The first version stopped the match at the `@`, so `m[0]` was
 * `postgresql://:secret@` — a fragment with no host in it. `classifySecret` // gitleaks:allow
 * then received that fragment as its `surroundingContext`, and `PLACEHOLDER_HOSTS`
 * (which requires `@host…`) could never match. Every host-based `synthetic`
 * verdict was unreachable in the real scan.
 *
 * The unit tests did not catch it because they pass `classifySecret` a FULL URL
 * while the caller passed a fragment — **the tests and the call site disagreed
 * about the argument**, so both were internally consistent and jointly wrong.
 * That is why `scanText` is now exported and tested on the caller's own path.
 */
const HOST = /(?<host>(?:(?!postgres(?:ql)?:\/\/|\[REDACTED:)[^\s'"\\])*)/;
const beforeHost = (start: RegExp): RegExp => new RegExp(start.source + HOST.source, "g");

const EMPTY_USERNAME = beforeHost(/postgres(?:ql)?:\/\/:(?<secret>[^@\s]+)@/);
const EMPTY_PASSWORD = beforeHost(/postgres(?:ql)?:\/\/(?<secret>[^:/@\s]+):@/);
/**
 * The ordinary form. The password stops at `/`, which is not valid there unescaped,
 * and at a quote or backslash. Otherwise `localhost:5432/db", "to": "a@b.com` in
 * stored JSON would read as a username, a password and a host.
 */
const BOTH_HALVES = beforeHost(/postgres(?:ql)?:\/\/[^:/@\s'"\\]+:(?<secret>[^/@\s'"\\]+)@/);
/** What `scrubText` writes in place of a Postgres address. */
const MARKER = "[REDACTED:postgres-url-credentials:postgres…]";
/**
 * What `scrubText`, until mt#5981, left of a second address that followed the first
 * without a space or a path between them: `//user:password@host` right after the
 * marker. It took `h1","b":"postgresql:` for the first one's host. Since mt#5981 it
 * no longer does, but chats stored before then still hold this text.
 */
const LEFTOVER = beforeHost(
  /\[REDACTED:postgres-url-credentials:postgres…\]\/\/[^:/@\s'"\\]*:(?<secret>[^@\s'"\\]+)@/
);
const ADDRESSES = [EMPTY_USERNAME, EMPTY_PASSWORD, BOTH_HALVES, LEFTOVER];
/** Stands in every address, so text without it need not be searched. */
const SCHEME = "postgres";

export type Verdict = "synthetic" | "real-shaped" | "undecidable";

/**
 * sha256 hashes of known-live credential values — mem#634's decisive
 * discriminator, which had 0 misclassifications on the full corpus of that
 * sweep (PR #3621 R1, BLOCKING: the spec names it and the first version omitted
 * it entirely).
 *
 * Supplied as HASHES, never as values, via
 * `MINSKY_CLASSIFY_KNOWN_SECRET_HASHES` (comma-separated hex). That is what
 * lets this script have the discriminator without reading the credential store:
 * the operator computes the hashes out-of-band — `printf %s "$V" | sha256sum` —
 * and the script never holds, logs or compares a plaintext credential of its
 * own. A hash is one-way, so the variable is not itself sensitive.
 *
 * Empty by default; when empty, the shape heuristics run alone and the verdict
 * is correspondingly weaker, which is why `undecidable` exists as a class.
 */
const KNOWN_SECRET_HASHES = new Set(
  (process.env["MINSKY_CLASSIFY_KNOWN_SECRET_HASHES"] ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[0-9a-f]{64}$/.test(h))
);

/**
 * Documentation/placeholder vocabulary. A secret half drawn from this set is
 * something a human typed into an example, not a credential.
 *
 * Deliberately NOT a `.gitleaks.toml` allowlist copy: that file's placeholder
 * regexes require a non-empty username, so they cannot match this population at
 * all. Keeping a separate list here is the honest option — sharing one that
 * structurally cannot fire would read as coverage and provide none.
 */
const PLACEHOLDER_WORDS = new Set([
  "password",
  "pass",
  "secret",
  "hunter2",
  "changeme",
  "test",
  "mock",
  "fake",
  "fakepassword",
  "xxx",
  "redacted",
  "example",
  "placeholder",
  "dummy",
  "foo",
  "bar",
  "yourpassword",
  "mypassword",
  "pw",
  "pwd",
  "123456",
  "admin",
  "postgres",
  // The generated-looking value in this script's own tests. Chats about those
  // tests hold it next to a local host.
  "ab3xk9mq7pl2",
]);

/**
 * Hosts that make the whole URL an example regardless of how the secret scores:
 * the reserved example names, and the literal word `host`. A name that a real
 * database can answer on does not belong here, and that includes every local one.
 *
 * The lookahead `(?=[:/?]|$)` is load-bearing and replaced a `\b` that was too
 * loose: `\b` let the bare `db` alternative match the PREFIX of a real hostname,
 * so `@db.internal:5432` and `@db.production.company.com` both classified as
 * `synthetic` — a false-safe on exactly the population this script exists to
 * find. Caught by the test below rather than by reading, which is why the pure
 * classifier is exported and tested on values.
 */
const PLACEHOLDER_HOSTS =
  /@(?:host|(?:[^@\s:/]+\.)?(?:example\.(?:com|org|net)|invalid|test))(?=[:/?]|$)/i;

/**
 * Hosts on this machine: loopback, a `.local` name, Docker's name for the host, and
 * any name without a dot (`localhost`, a container or service name), which only
 * resolves on the machine or inside its container networks.
 */
const LOCAL_HOST =
  /^(?:127(?:\.\d{1,3}){3}|\[::1\]|host\.docker\.internal|[\w.-]+\.local|[\w-]+)(?![\w-]|\.\w)/i;

/**
 * Shannon entropy in bits/char — high for a generated secret, low for a word.
 *
 * Exported, with `classifySecret` and `caseMix`, so the classification can be
 * tested directly on values rather than through a database. That is the
 * functional core / imperative shell split `testing-standards.mdc §Testable
 * Design` asks for: the decision is a pure function of a string, so observing it
 * needs no `spyOn` and no live connection.
 */
export function entropy(s: string): number {
  if (s.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** True when the string mixes lower, upper and digit — a generated-secret tell. */
export function caseMix(s: string): boolean {
  return /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);
}

/**
 * Classify a secret half WITHOUT returning or logging it.
 *
 * Ordering is deliberate: the placeholder checks run FIRST and win, because a
 * false `synthetic` on a real credential is the expensive error and the
 * placeholder vocabulary is a closed set we control. Everything that is not
 * demonstrably a placeholder falls through toward `real-shaped`, so the default
 * direction of an uncertain call is "treat it as sensitive".
 */
export function classifySecret(secret: string, surroundingContext: string): Verdict {
  const lower = secret.toLowerCase();

  // The hash-match runs FIRST and is decisive in the positive direction: a
  // value whose sha256 equals a known live credential is real, whatever it
  // looks like. mem#634 measured 0 misclassifications with this discriminator.
  if (KNOWN_SECRET_HASHES.size > 0) {
    const full = createHash("sha256").update(secret).digest("hex");
    if (KNOWN_SECRET_HASHES.has(full)) return "real-shaped";
  }

  if (PLACEHOLDER_WORDS.has(lower)) return "synthetic";
  // A placeholder host makes the whole URL an example regardless of the secret.
  if (PLACEHOLDER_HOSTS.test(surroundingContext)) return "synthetic";
  // A template is a WHOLE delimited form — `<pw>`, `${PASSWORD}`, `{password}`,
  // `***`, `[x]` — or a whole upper-case shell variable, `$PGPASSWORD`.
  // Anchoring both ends is deliberate (PR #3621 R1, NON-BLOCKING): the first
  // version tested only the FIRST character, so a real secret beginning with
  // `$`, `*`, `<` or `[` — all legal password characters — classified as a
  // template. That is the false-safe direction, so the check must be exact.
  if (/^<.+>$/.test(secret)) return "synthetic";
  if (/^\$?\{.+\}$/.test(secret)) return "synthetic";
  if (/^\$[A-Z_][A-Z0-9_]*$/.test(secret)) return "synthetic";
  if (/^\*+$/.test(secret)) return "synthetic";
  if (/^\[.+\]$/.test(secret)) return "synthetic";

  if (secret.length < 8) return "undecidable";

  const h = entropy(secret);
  if (h >= 3.5 || caseMix(secret)) return "real-shaped";
  if (h < 2.5 && /^[a-z]+$/.test(secret)) return "synthetic";
  return "undecidable";
}

/** Non-reversible row correlator. Never the value, never a prefix of it. */
function correlator(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 12);
}

export type Outcome = "clean" | "inconclusive" | "escalate";

/**
 * The script's overall verdict, as a pure function of the tallies.
 *
 * Extracted and exported so the load-bearing decision — when this script is
 * ALLOWED to say "clean" — is testable on values. It is the one piece of logic
 * here that can be wrong in a way nobody notices: `escalate` is loud and
 * `inconclusive` is loud, but a wrong `clean` is silence, and silence on a
 * credential question reads as safety.
 *
 * `undecidable` is deliberately NOT folded into `clean`. Per mem#972, an
 * uninspected shape match is `unknown` — reporting it as nothing-to-do would be
 * that same error pointed the other way. A place that the script does not know and
 * did not read is unknown in the same way.
 */
export function decideOutcome(
  realShaped: number,
  undecidable: number,
  unknownPlaces: number = 0
): Outcome {
  if (realShaped > 0) return "escalate";
  if (undecidable > 0 || unknownPlaces > 0) return "inconclusive";
  return "clean";
}

interface Tally {
  synthetic: number;
  "real-shaped": number;
  undecidable: number;
}
const emptyTally = (): Tally => ({ synthetic: 0, "real-shaped": 0, undecidable: 0 });

/** What the script found and did in one table. */
interface TableReport {
  table: string;
  rowsRead: number;
  rowsExcluded: number;
  rowsCleaned: number;
  /** The matches in each covered column. */
  columns: Map<string, SessionMatch[]>;
}

/** One classified match. `correlator` is a sha256 prefix, never the value. */
export interface ScanMatch {
  verdict: Verdict;
  correlator: string;
  /** True when the URL has a password and names a host on this machine. */
  localPassword: boolean;
}

/** A match and the conversation that holds it. */
export interface SessionMatch extends ScanMatch {
  sessionId: string;
}

const VERDICT_RANK: Record<Verdict, number> = { synthetic: 0, undecidable: 1, "real-shaped": 2 };

/**
 * Count each secret once per conversation, however many surfaces repeat it. When
 * its matches disagree the most serious verdict wins: the same password can stand
 * next to an example host in one place and a local one in another.
 */
export function tallyDistinct(matches: readonly SessionMatch[]): Tally {
  const verdicts = new Map<string, Verdict>();
  for (const { sessionId, correlator, verdict } of matches) {
    const key = `${sessionId}|${correlator}`;
    const prior = verdicts.get(key);
    if (prior === undefined || VERDICT_RANK[verdict] > VERDICT_RANK[prior]) {
      verdicts.set(key, verdict);
    }
  }
  const tally = emptyTally();
  for (const verdict of verdicts.values()) tally[verdict] += 1;
  return tally;
}

/**
 * Scan one string and classify every match in it.
 *
 * Exported and returning a VALUE rather than mutating a tally, so a test can
 * exercise the exact path the sweep uses. That is the structural fix for
 * PR #3621 R1's third finding: previously this was reachable only through
 * `main()`, so the only thing tests could reach was `classifySecret` — which
 * they called with a different argument than this function passed it. A pure
 * function returning its result closes the gap, because the test and the sweep
 * now call the same thing the same way.
 */
export function scanText(text: string): ScanMatch[] {
  const out: ScanMatch[] = [];
  if (!text.includes(SCHEME)) return out;
  for (const re of ADDRESSES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const { secret, host = "" } = m.groups ?? {};
      if (!secret) continue;
      out.push({
        // `m[0]` now spans scheme THROUGH HOST, so the host-based rule can fire.
        verdict: classifySecret(secret, m[0]),
        correlator: correlator(secret),
        localPassword: re !== EMPTY_PASSWORD && LOCAL_HOST.test(host),
      });
    }
  }
  return out;
}

/** The path, which may stay. With an `@` in it, it can be a part of a password with a slash. */
function pathAfter(host: string): string {
  const path = host.includes("/") ? host.slice(host.indexOf("/")) : "";
  return path.includes("@") ? "" : path;
}

/**
 * Replace every address that `scanText` counts, and nothing else. Not through
 * `scrubText`, which does not clean what it left of a second address before mt#5981
 * (see `LEFTOVER`) and misses an address without a host.
 */
export function cleanText(text: string): string {
  let clean = text;
  // Each round removes at least one address and adds none, so this ends.
  while (scanText(clean).length > 0) {
    for (const address of ADDRESSES) {
      clean = clean.replace(address, (_url, ...rest) => {
        const { host = "" } = rest[rest.length - 1] as { host?: string };
        return MARKER + pathAfter(host);
      });
    }
  }
  return clean;
}

/** True when an odd number of backslashes stands before this position. */
function isEscaped(json: string, position: number): boolean {
  let first = position;
  while (json[first - 1] === "\\") first -= 1;
  return (position - first) % 2 === 1;
}

/**
 * Scan and clean the text of one stored column.
 *
 * JSON is cleaned string by string, keys included, and everything between the
 * strings is copied. Cleaning it as one text took the closing quote for a part of
 * the host, and then the row was skipped as invalid JSON. Parsing all of it would
 * need several times the memory and would round long numbers.
 */
export function cleanStored(
  stored: string,
  type: "text" | "json"
): { matches: ScanMatch[]; clean: string } {
  if (type === "text") return { matches: scanText(stored), clean: cleanText(stored) };

  const matches: ScanMatch[] = [];
  let clean = "";
  let copied = 0;
  let cleanedKeys = 0;
  let start = stored.indexOf('"');
  while (start !== -1) {
    let end = stored.indexOf('"', start + 1);
    while (end !== -1 && isEscaped(stored, end)) end = stored.indexOf('"', end + 1);
    if (end === -1) break;
    const token = stored.slice(start, end + 1);
    const text = token.includes(SCHEME) ? String(JSON.parse(token)) : "";
    const found = scanText(text);
    if (found.length > 0) {
      for (const match of found) matches.push(match);
      let replacement = cleanText(text);
      // Two keys of one object can become equal, and then Postgres drops one of them.
      if (stored[end + 1] === ":") replacement += ` (${++cleanedKeys})`;
      clean += stored.slice(copied, start) + JSON.stringify(replacement);
      copied = end + 1;
    }
    start = stored.indexOf('"', end + 1);
  }
  return { matches, clean: clean + stored.slice(copied) };
}

type Key = (string | number)[];

const PORTION_BYTES = 8 * 1024 * 1024;
const ROWS_PER_PAGE = 2_000;

/** Split rows so that no portion exceeds the limit, except where a single row does. */
export function splitIntoPortions(
  rows: readonly { key: Key; bytes: number }[],
  limit: number = PORTION_BYTES
): Key[][] {
  const portions: Key[][] = [];
  let room = 0;
  for (const { key, bytes } of rows) {
    if (portions.length === 0 || bytes > room) {
      portions.push([]);
      room = limit;
    }
    portions[portions.length - 1]?.push(key);
    room -= bytes;
  }
  return portions;
}

type Database = Pick<postgres.Sql, "unsafe">;

/** `$from, $from+1, ...` */
const placeholders = (count: number, from: number = 1): string =>
  Array.from({ length: count }, (_, i) => `$${from + i}`).join(", ");

/** Go through one table by its primary key. Loads only rows that can hold an address. */
async function sweepTable(
  sql: postgres.Sql,
  source: CleanedTable,
  { execute, excludeAfter }: Options,
  report: TableReport
): Promise<void> {
  const { table } = report;
  const { rowsPerPage = ROWS_PER_PAGE } = source;
  const keys = Object.keys(source.key);
  const keyList = keys.map((name) => `t.${name}`).join(", ");
  const texts = Object.keys(source.columns).map((name) => `t.${name}::text`);
  const canHoldAddress = texts.map((text) => `${text} LIKE '%${SCHEME}%//%:%@%'`).join(" OR ");
  const bytes = texts.map((text) => `coalesce(octet_length(${text}), 0)::float8`).join(" + ");
  const excluded = excludeAfter
    ? `coalesce(${source.date} >= '${excludeAfter}'::timestamptz, false)`
    : "false";

  let after: Key = [];
  for (;;) {
    const page = await sql.unsafe(
      `SELECT ${keyList}, ${excluded} AS excluded, CASE WHEN ${canHoldAddress} THEN ${bytes} END AS bytes
       FROM ${table} t
       ${after.length > 0 ? `WHERE (${keyList}) > (${placeholders(after.length)})` : ""}
       ORDER BY ${keyList} LIMIT ${rowsPerPage}`,
      after
    );
    const rows = page.map((row) => ({
      key: keys.map((name) => row[name]) as Key,
      bytes: row["bytes"] as number | null,
      excluded: Boolean(row["excluded"]),
    }));
    const kept = rows.filter((row) => !row.excluded);
    report.rowsRead += kept.length;
    report.rowsExcluded += rows.length - kept.length;

    const candidates = kept.flatMap(({ key, bytes: size }) =>
      size === null ? [] : [{ key, bytes: size }]
    );
    for (const portion of splitIntoPortions(candidates)) {
      // Counted only once the transaction is through.
      report.rowsCleaned += execute
        ? await sql.begin((tx) => sweepPortion(tx, source, portion, true, report))
        : await sweepPortion(sql, source, portion, false, report);
    }

    const last = rows[rows.length - 1];
    if (!last || rows.length < rowsPerPage) return;
    after = last.key;
  }
}

/**
 * Records the matches of one portion and returns how many rows it changed. The matches
 * stay recorded when the transaction fails afterwards, so a failed run prints no counts.
 */
async function sweepPortion(
  db: Database,
  source: CleanedTable,
  portion: Key[],
  execute: boolean,
  report: TableReport
): Promise<number> {
  const { table } = report;
  const keys = Object.entries(source.key);
  const columns = Object.entries(source.columns);
  const keyList = keys.map(([name]) => `t.${name}`).join(", ");
  const wanted = portion.map((_, i) => `(${placeholders(keys.length, i * keys.length + 1)})`);
  const rows = await db.unsafe(
    `SELECT ${keyList}, ${source.chat} AS chat, ${columns.map(([name]) => `t.${name}::text AS ${name}`).join(", ")}
     FROM ${table} t WHERE (${keyList}) IN (${wanted.join(", ")})
     ORDER BY ${keyList} ${execute ? "FOR UPDATE OF t" : ""}`,
    portion.flat()
  );

  /** One list per key and column, as the update below takes them. Null leaves a column as it is. */
  const changes: (string | number | null)[][] = [...keys, ...columns].map(() => []);
  for (const row of rows) {
    const cells = columns.map(([name, type]) => {
      const stored = row[name] as string | null;
      if (stored === null) return null;
      const { matches, clean } = cleanStored(stored, type);
      const found = report.columns.get(name);
      for (const match of matches) found?.push({ ...match, sessionId: String(row["chat"]) });
      return matches.length > 0 ? clean : null;
    });
    if (cells.every((cell) => cell === null)) continue;
    [...keys.map(([name]) => row[name]), ...cells].forEach((value, i) => changes[i]?.push(value));
  }
  if (!execute || changes[0]?.length === 0) return 0;

  const arrays = [...keys.map(([, type]) => type), ...columns.map(() => "text")];
  const updated = await db.unsafe(
    `UPDATE ${table} t
     SET ${columns
       .map(
         ([name, type]) =>
           `${name} = coalesce(v.${name}::${type === "json" ? "jsonb" : type}, t.${name})`
       )
       .join(", ")}
     FROM unnest(${arrays.map((type, i) => `$${i + 1}::${type}[]`).join(", ")})
       AS v(${[...keys, ...columns].map(([name]) => name).join(", ")})
     WHERE ${keys.map(([name]) => `t.${name} = v.${name}`).join(" AND ")}`,
    changes as postgres.ParameterOrJSON<never>[]
  );
  return updated.count;
}

const describeTally = (t: Tally): string =>
  `${t.synthetic + t["real-shaped"] + t.undecidable} ` +
  `(${t.synthetic} synthetic, ${t["real-shaped"]} real-shaped, ${t.undecidable} undecidable)`;

const PLACE_WIDTH = 48;

function printCounts(reports: readonly TableReport[]): void {
  console.log(
    `${"Place".padEnd(PLACE_WIDTH)} rows read  addresses  synthetic  real-shaped  undecidable`
  );
  console.log("-".repeat(PLACE_WIDTH + 57));
  for (const { table, rowsRead, rowsExcluded, columns } of reports) {
    for (const [column, matches] of columns) {
      const tally = emptyTally();
      for (const { verdict } of matches) tally[verdict] += 1;
      console.log(
        `${`${table}.${column}`.padEnd(PLACE_WIDTH)} ${String(rowsRead).padStart(9)}` +
          `  ${String(matches.length).padStart(9)}  ${String(tally.synthetic).padStart(9)}` +
          `  ${String(tally["real-shaped"]).padStart(11)}  ${String(tally.undecidable).padStart(11)}`
      );
    }
    if (rowsExcluded > 0) console.log(`  (${rowsExcluded} row(s) excluded by --exclude-after)`);
  }
  console.log("");
  console.log("The places OVERLAP: turns are derived from lines, and many others quote them.");
  console.log("These are counts per place, NOT a total to sum.");
  console.log("");

  // Cross-place DEDUPLICATION (PR #3621 R1, BLOCKING). The same secret in the same
  // conversation is one finding no matter how many places carry it. The correlator is
  // a sha256 prefix, so this compares content WITHOUT holding it.
  const all = reports.flatMap(({ columns }) => [...columns.values()].flat());
  console.log(`DISTINCT after dedup by session+content: ${describeTally(tallyDistinct(all))}`);
  console.log(
    `  on a local host with a password:       ${describeTally(tallyDistinct(all.filter((m) => m.localPassword)))}`
  );
  console.log(`  vs ${all.length} raw matches in all places — the difference is the overlap.`);
}

/** Short groups first, because the long ones hold nothing but ids and labels. */
function printByReason(reasons: Iterable<[place: string, reason: string]>): void {
  const groups = [...Map.groupBy(reasons, ([, reason]) => reason)];
  for (const [reason, group] of groups.sort(([, a], [, b]) => a.length - b.length)) {
    console.log(`  - ${reason}:`);
    console.log(`      ${group.map(([place]) => place).join(", ")}`);
  }
}

function printNotCovered({ unknown, absent }: PlaceAudit): void {
  console.log("");
  console.log("NOT COVERED in the chat tables, neither counted nor cleaned:");
  printByReason(
    Object.entries(CHAT_TABLES).flatMap(([table, { leave }]) =>
      [...Map.groupBy(Object.entries(leave), ([, reason]) => reason)].map(
        ([reason, columns]): [string, string] => [
          `${table} (${columns.map(([column]) => column).join(", ")})`,
          reason,
        ]
      )
    )
  );
  console.log("NOT COVERED because these tables are not chats:");
  printByReason(Object.entries(OTHER_TABLES));
  console.log("NOT COVERED because it is outside the database's tables:");
  console.log(
    "  - the chat files on disk, backups of the database, and the old versions of cleaned"
  );
  console.log("    rows until Postgres vacuums the table.");
  if (absent.length > 0) {
    console.log(`Listed, but not in this database: ${absent.join(", ")}`);
  }
  if (unknown.length > 0) {
    console.log(`UNKNOWN to this script and NOT READ: ${unknown.join(", ")}`);
    console.log("  Add them to scripts/stored-chat-places.ts.");
  }
}

function printVerdict(reports: readonly TableReport[], unknownPlaces: number): void {
  const all = reports.flatMap(({ columns }) => [...columns.values()].flat());
  const realShaped = all.filter(({ verdict }) => verdict === "real-shaped");
  const undecidable = all.filter(({ verdict }) => verdict === "undecidable").length;
  const outcome = decideOutcome(realShaped.length, undecidable, unknownPlaces);

  if (outcome === "clean") {
    console.log("VERDICT: CLEAN — no address, or only addresses classified `synthetic`.");
    console.log(
      "  `synthetic` means that the password is placeholder vocabulary or the host is an example"
    );
    console.log("  host: documentation, not a credential.");
    return;
  }

  // A zero here is NOT by itself a clean bill of health (mem#972): `undecidable` means
  // that the discriminators did not settle it. Those matches are not cleared.
  if (outcome === "inconclusive") {
    console.log(
      `VERDICT: INCONCLUSIVE — 0 real-shaped, but ${undecidable} match(es) UNDECIDABLE and ` +
        `${unknownPlaces} place(s) not read.`
    );
    console.log(
      "  Treat both as unknown, not as safe. A match is typically undecidable because its"
    );
    console.log("  password has under 8 characters, or its entropy and case-mix disagree.");
    if (KNOWN_SECRET_HASHES.size === 0) {
      console.log(
        "  To settle matches, set MINSKY_CLASSIFY_KNOWN_SECRET_HASHES to the sha256 digests"
      );
      console.log("  of the live credential values (mem#634). Compute them out-of-band, with");
      console.log('  `printf %s "$VALUE" | sha256sum`, so that no plaintext reaches this output.');
    } else {
      console.log(
        `  ${KNOWN_SECRET_HASHES.size} known-secret hash(es) were supplied and none matched.`
      );
    }
    return;
  }

  const correlators = new Set(realShaped.map((match) => match.correlator));
  console.log(
    `VERDICT: ${realShaped.length} real-shaped match(es) across ${correlators.size} distinct secret(s).`
  );
  console.log("  Correlators (sha256 prefixes, NOT the values, NOT reversible):");
  for (const correlator of correlators) console.log(`    ${correlator}`);
  console.log("  `real-shaped` is NOT `proven real`: the placeholder discriminators did not fire.");
  console.log("  The decisive check is a hash-match against the live values (mem#634), through");
  console.log("  MINSKY_CLASSIFY_KNOWN_SECRET_HASHES. ROTATION is the real remedy. Cleaning only");
  console.log("  closes the searchable places.");
}

/** Returns the exit code: 0 done, 1 failed, 2 refused or called with wrong flags. */
async function main(): Promise<number> {
  let options: Options;
  try {
    options = readOptions(process.argv.slice(2));
  } catch (err) {
    // The message of a wrong flag names only the flag.
    console.error(err instanceof Error ? err.message : "invalid arguments");
    return 2;
  }
  const { execute, excludeAfter, liveDatabase } = options;
  const connectionString = await resolveConnectionString();
  if (!connectionString) {
    console.log("SKIP: no Postgres connection resolved from env or Minsky config.");
    return 0;
  }

  console.log("classify-empty-half-postgres-urls (mt#4965)");
  console.log(
    `  mode: ${execute ? "EXECUTE (replaces every address it counts)" : "classify-only"}`
  );
  if (excludeAfter) {
    console.log(`  excluding rows dated on/after ${excludeAfter}`);
  } else {
    console.log("  NOTE: a chat about database addresses writes its examples into these places.");
    console.log("  Pass --exclude-after <date> to leave out the rows from then on.");
  }
  console.log("");

  const reports: TableReport[] = [];
  let sql: postgres.Sql | undefined;
  let doing = "connecting";
  try {
    const connect = (await import("postgres")).default;
    // A notice is dropped, because it can quote a row.
    sql = connect(connectionString, { prepare: false, max: 2, onnotice: () => {} });

    if (execute) {
      doing = "checking whether the database is live";
      const target = `${sql.options.host[0]}:${sql.options.port[0]}/${sql.options.database}`;
      const refusal = whyRefused(await whyDatabaseIsLive(sql), target, liveDatabase);
      if (refusal) {
        console.error(`REFUSED: ${refusal}. Nothing was changed.`);
        console.error(
          "  Cleaning live rows needs the operator's approval, with the counts from a run"
        );
        console.error(`  without --execute. After that, add: --live-database ${target}`);
        return 2;
      }
    }

    doing = "reading the list of tables";
    const stored = [...(await sql.unsafe<StoredColumn[]>(STORED_COLUMNS_QUERY))];
    const audit = auditPlaces(stored);
    const present = new Set(stored.map(({ table, column }) => `${table}.${column}`));
    for (const [table, { clean }] of Object.entries(CHAT_TABLES)) {
      if (!clean) continue;
      const columns = Object.entries(clean.columns).filter(([c]) => present.has(`${table}.${c}`));
      if (columns.length === 0) continue;
      const report: TableReport = {
        table,
        rowsRead: 0,
        rowsExcluded: 0,
        rowsCleaned: 0,
        columns: new Map(columns.map(([column]) => [column, []])),
      };
      reports.push(report);
      doing = `${execute ? "cleaning" : "reading"} ${table}`;
      await sweepTable(sql, { ...clean, columns: Object.fromEntries(columns) }, options, report);
    }

    printCounts(reports);
    printNotCovered(audit);
    console.log("");
    if (!execute) {
      printVerdict(reports, audit.unknown.length);
      console.log("");
      console.log(
        "Nothing was changed. --execute replaces every address counted above, examples too."
      );
      return 0;
    }
    console.log("EXECUTE: every address counted above was replaced, examples too. Rows changed:");
    for (const { table, rowsCleaned } of reports) console.log(`  ${table}: ${rowsCleaned}`);
    console.log("Run it again without --execute to confirm that nothing is left.");
    return 0;
  } catch (err) {
    console.error(`FAIL while ${doing}: ${describeFailure(err)}`);
    if (execute) {
      const cleaned = reports.reduce((sum, { rowsCleaned }) => sum + rowsCleaned, 0);
      console.error(`  ${cleaned} row(s) were cleaned before that. A new run does the rest.`);
    }
    return 1;
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => {
      // intentional-swallow: a teardown failure must not mask the result above.
    });
  }
}

// Guarded so the pure exports above can be imported by a test without opening a
// database connection or running the sweep.
if (import.meta.main) void main().then((code) => process.exit(code));
