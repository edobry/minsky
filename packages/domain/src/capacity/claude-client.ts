/**
 * Which Claude Code program the local usage check runs, and what is kept when that program
 * changes. Pure: every value is passed in. Nothing here reads a file, starts a program or reads
 * a clock.
 *
 * The check follows one path. When the file behind it changes, the check reads the program's
 * version and goes on if `isSupportedClaudeVersion` accepts it. The sampler never starts the
 * program, so after a change it relies on what the check recorded.
 */
import { z } from "zod";
import { isSupportedClaudeVersion, SUPPORTED_CLAUDE_RANGE } from "./claude-source";

/** The private file, beside the Ops setting, that holds the last change of the program. */
export const CLAUDE_CLIENT_FILE = "claude-client.json";
/** The halt and skip code for a program whose version is outside the accepted range. */
export const UNSUPPORTED_VERSION = "unsupported-version";
/**
 * Passes in a row that found a changed program and could not settle its version, before the
 * checker stops itself. An update can leave a pass unsettled without anything being wrong: the
 * first start of a new file can be slow, and the install can change the file once more while its
 * version is read. Such a pass ends and the next one reads again. The third in a row is more than
 * one update explains, and stops the checker. The same count as `SILENT_TIMEOUT_HALT`, which
 * answers the same question for a usage command that gave no answer in time.
 */
export const UNSETTLED_CLIENT_HALT = 3;

const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
/** The start of `--version` output: three numbers, then an optional suffix such as `-beta`. */
const REPORTED_VERSION = /^(\d{1,6}\.\d{1,6}\.\d{1,6})([A-Za-z0-9.+_-]{0,40})(?:\s|$)/;

/**
 * The version a program printed for `--version`, and whether it is three plain numbers. Null when
 * the output does not start with a version. A suffixed version is kept as text so that it can be
 * named when it is refused; only a plain one can be accepted.
 */
export function readClientVersion(output: string): { text: string; plain: boolean } | null {
  const match = REPORTED_VERSION.exec(output.trim());
  if (!match) return null;
  return { text: `${match[1]}${match[2]}`, plain: match[2] === "" };
}

export type FollowDecision =
  | { kind: "record"; version: string }
  | { kind: "unsupported"; version: string }
  | { kind: "retry"; unsettled: number }
  | { kind: "stop" };

/**
 * What a pass does after it read the version of a changed program.
 *
 * - `record`: an accepted version from a file that is still the one that answered.
 * - `unsupported`: a version outside the range, suffixed ones included. Stops the checks by name.
 * - `retry`: nothing was settled, for a cause an update can produce: no answer in time, an
 *   abnormal end, or a file that changed again meanwhile. Counted, and tried again next pass.
 * - `stop`: what stays wrong (a file that is gone or unsafe, a clean answer without a version,
 *   output past the limit), or the `UNSETTLED_CLIENT_HALT`th unsettled pass in a row.
 */
export function decideFollow(input: {
  /** How the program ended; `exit-0` is the only clean end. */
  termination: string;
  /** Its output as text, or null when it was not text. */
  output: string | null;
  /** The file behind the path now, against the one whose version was read. */
  file: "same" | "changed" | "unsafe";
  /** Unsettled passes in a row before this one. */
  unsettled: number;
}): FollowDecision {
  if (input.file === "unsafe" || input.termination === "output-limit") return { kind: "stop" };
  if (input.file === "changed" || input.termination !== "exit-0") {
    const unsettled = input.unsettled + 1;
    return unsettled >= UNSETTLED_CLIENT_HALT ? { kind: "stop" } : { kind: "retry", unsettled };
  }
  const read = input.output === null ? null : readClientVersion(input.output);
  if (read === null) return { kind: "stop" };
  return read.plain && isSupportedClaudeVersion(read.text)
    ? { kind: "record", version: read.text }
    : { kind: "unsupported", version: read.text };
}

/** Written by the check that saw the change, or by `--rebind`. Never read to decide a launch. */
export const clientRecordSchema = z
  .strictObject({
    path: z.string().startsWith("/"),
    fingerprint: z.string().regex(/^\d+-\d+-\d+-\d+$/),
    /** What the program reported for itself; only an unaccepted one may carry a suffix. */
    version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}[A-Za-z0-9.+_-]{0,40}$/),
    /** False when that version is outside the accepted range. */
    supported: z.boolean(),
    changedAt: z.int().nonnegative(),
    previousVersion: version.optional(),
  })
  .refine((record) => !record.supported || version.safeParse(record.version).success);
export type ClientRecord = z.infer<typeof clientRecordSchema>;

/** A missing, unreadable or malformed record reads as no record. */
export function parseClientRecord(raw: string | null): ClientRecord | null {
  if (raw === null) return null;
  try {
    return clientRecordSchema.parse(JSON.parse(raw));
  } catch {
    // intentional-swallow: the record only describes a change; without it nothing is described.
    return null;
  }
}

/** A program as the Ops setting and the refresh ledger name it. */
export type ClientPin = readonly [path: string, fingerprint: string, version: string];

/** Device, inode, size and whole-second modification time of a program file. */
export function clientFingerprint(stat: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}): string {
  return [stat.dev, stat.ino, stat.size, Math.floor(stat.mtimeMs / 1000)].join("-");
}

/**
 * The version the sampler reads the usage cache under, or why it skips.
 *
 * `started` is what Ops passed when it started, which it does not read again. If the file is
 * still that one, nothing changed. Otherwise the current Ops setting counts only when it names
 * the same path and the file that is there now; a record of an unaccepted version for this very
 * file is reported as such; everything else is a changed program nobody has looked at yet.
 */
export function samplerClientVersion(input: {
  started: ClientPin;
  fingerprint: string;
  enrolled: ClientPin | null;
  record: ClientRecord | null;
}): { version: string } | { skip: "client-changed" | typeof UNSUPPORTED_VERSION } {
  const { started, fingerprint, enrolled, record } = input;
  if (started[1] === fingerprint) return { version: started[2] };
  if (enrolled !== null && enrolled[0] === started[0] && enrolled[1] === fingerprint)
    return { version: enrolled[2] };
  const refused =
    record !== null &&
    !record.supported &&
    record.path === started[0] &&
    record.fingerprint === fingerprint;
  return { skip: refused ? UNSUPPORTED_VERSION : "client-changed" };
}

const REBIND = "bun scripts/refresh-claude-usage.ts --rebind /absolute/path/to/claude --execute";
const REARM = "bun scripts/refresh-claude-usage.ts --rearm";
/** What to do about a program outside the accepted range. Fixed text, no local value. */
export const UNSUPPORTED_GUIDANCE =
  `Usage checks are stopped: this Claude Code version is outside the accepted versions ` +
  `(${SUPPORTED_CLAUDE_RANGE}). After a Minsky release accepts it, or with the path of an ` +
  `accepted Claude Code, run: ${REBIND} and then: ${REARM}`;

/**
 * What `--status` adds about the program: the version the ledger runs, when it last changed and
 * from which version, and for an unaccepted version its number and what to do.
 *
 * The time of a change is shown only when the record describes the ledger's own program, so a
 * record left by an earlier program never dates the current one.
 */
export function clientStatus(
  pin: ClientPin,
  halted: string | null,
  record: ClientRecord | null,
  /** Passes in a row that could not settle a changed program's version; shown while there are any. */
  unsettled = 0
) {
  const own =
    record !== null &&
    record.supported &&
    record.path === pin[0] &&
    record.fingerprint === pin[1] &&
    record.version === pin[2];
  const client = {
    version: pin[2],
    ...(unsettled > 0 ? { unsettledReads: unsettled } : {}),
    ...(own ? { changedAt: record.changedAt } : {}),
    ...(own && record.previousVersion !== undefined
      ? { previousVersion: record.previousVersion }
      : {}),
  };
  if (halted !== UNSUPPORTED_VERSION) return { client };
  const seen = record !== null && !record.supported && record.path === pin[0] ? record : null;
  return {
    client,
    unsupported: {
      ...(seen === null ? {} : { version: seen.version, seenAt: seen.changedAt }),
      accepted: SUPPORTED_CLAUDE_RANGE,
      guidance: UNSUPPORTED_GUIDANCE,
    },
  };
}
