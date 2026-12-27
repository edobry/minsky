/**
 * peer-message-origin — read a peer delivery from a user line or queued command.
 *
 * Sibling of {@link ./user-line-origin}, which answers WHO authored a line. This
 * answers WHAT a `peer`-kind line carries: sender, transport, correlation key,
 * and the message body.
 *
 * ## Read `origin`, never parse the envelope text
 *
 * The harness hands us a fully structured object, so parsing the rendered
 * envelope out of `message.content` would be re-deriving what we were already
 * given — and it does not even cover the corpus uniformly. Measured over all 11
 * peer lines in the local corpus (2026-09-01): 7 render as
 * `<cross-session-message …>` and 4 as `<agent-message …>`. `origin` is the only
 * shape present on all of them.
 *
 * | field              | present | what it is |
 * | ------------------ | ------- | ---------- |
 * | `kind`             | 11/11   | always `"peer"` for this class |
 * | `from`             | 11/11   | socket address or agent name in this early sample |
 * | `name`             | 11/11   | the sender's session name |
 * | `body`             | 11/11   | the message text, unwrapped |
 * | `verifiedPeerPid`  | 7/11    | the sender's pid — **not** a session id |
 * | `msg_id`           | 7/11    | the correlation key, when present |
 * | `fromMode`         | 7/11    | the sender's mode at send time |
 * | `senderTaskId`     | 4/11    | the task the sender was working |
 * | `hopChain`         | 2/11    | relay path, when the message was forwarded |
 *
 * ## This reads an UNDOCUMENTED harness internal, deliberately
 *
 * Claude Code's cross-session-messaging documentation describes the channel as
 * *"Plain text only"* and documents no envelope, no `origin` object, and none of
 * the keys above (read 2026-09-01). So every field here is observed rather than
 * specified, and the harness may change or drop any of them without a version
 * note.
 *
 * Once a peer has a sender address, a missing optional field such as `msg_id`
 * removes that piece of identity evidence but leaves the receipt visible. The alternative
 * — parsing the text — depends on the same undocumented surface AND is less
 * stable, since the tag varies across the corpus while `origin` does not.
 *
 * @see mt#4874 — this file
 * @see ./user-line-origin — the authorship sibling; `classifyUserLineOrigin`
 *   is what makes a `peer` line findable at all (mt#4875)
 */

import { promptLine } from "./queued-message";
import { readField } from "./transcript-line-fields";

/**
 * Reported address format only. The existing "session" wire value represents a
 * chat peer over either Desktop or a socket. It does not authenticate a sender.
 */
export type PeerFromKind = "session" | "agent" | "unknown";

/** A delivered cross-session message, projected off the harness's `origin` object. */
export interface PeerMessageOrigin {
  /** Reported address or worker name from the structured origin. */
  from: string;
  /** Which sense of "peer" this is; derived from {@link from}. */
  fromKind: PeerFromKind;
  /** The sender's OS process id, when the transport is a socket. */
  peerPid: number | null;
  /** Correlation key, when the harness supplied one. */
  msgId: string | null;
  /** The sender's session name. */
  name: string | null;
  /** The sender's mode at send time (e.g. `prompting`). */
  fromMode: string | null;
  /** The task the sender was working, when it declared one. */
  senderTaskId: string | null;
  /** Relay path, when the message was forwarded rather than sent directly. */
  hopChain: string[] | null;
  /** The message text, already unwrapped from its rendered envelope. */
  body: string | null;
}

const DESKTOP_ADDRESS = /^local_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SOCKET_ADDRESS = /^uds:\/.+/;
const WORKER_NAME = /^[a-z][\w.-]*$/i;

/** A trimmed non-empty string, or null. Everything else — numbers, objects, "" — is null. */
function readString(source: unknown, key: string): string | null {
  const value = readField(source, key);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A display name and process metadata cannot promote an unknown address. */
function classifyFrom(from: string): PeerFromKind {
  if (DESKTOP_ADDRESS.test(from) || SOCKET_ADDRESS.test(from)) return "session";
  if (/^local_/i.test(from) || !WORKER_NAME.test(from)) return "unknown";
  return "agent";
}

/** Read `hopChain` as a string array, dropping non-string members rather than failing. */
function readHopChain(origin: unknown): string[] | null {
  const value = readField(origin, "hopChain");
  if (!Array.isArray(value)) return null;
  const hops = value.filter(
    (hop): hop is string => typeof hop === "string" && hop.trim().length > 0
  );
  return hops.length > 0 ? hops : null;
}

/**
 * Project a user line or queued command's `origin` into {@link PeerMessageOrigin}, or null when
 * the line is not a delivered peer message.
 *
 * Takes `unknown` for the same reason `classifyUserLineOrigin` does: several
 * types describe this line across the codebase and each drops a different subset
 * of the fields read here.
 *
 * Without a sender address the caller accounts for a missing receipt. Other
 * missing fields leave the record visible, even when it cannot be paired.
 */
export function readPeerMessageOrigin(line: unknown): PeerMessageOrigin | null {
  const type = readField(line, "type");
  if (type !== undefined && type !== "user" && type !== "attachment") return null;
  const prompt = type === "attachment" ? promptLine(line) : line;
  const origin = readField(prompt, "origin");
  if (!origin || typeof origin !== "object") return null;
  if (readString(origin, "kind") !== "peer") return null;

  // `from` is the one field this projection cannot do without: it is the sender's
  // identity AND the discriminator. Absent, there is nothing to attribute the
  // message to, so it is not usable as a peer message even though `kind` says so.
  const from = readString(origin, "from");
  if (from === null) return null;

  const pid = readField(origin, "verifiedPeerPid");

  return {
    from,
    fromKind: classifyFrom(from),
    // Guarded rather than cast: the pid arrives as a number today, and a
    // non-finite or non-numeric value must degrade to "no pid" rather than
    // becoming NaN and poisoning a later time-bounded lookup.
    peerPid: typeof pid === "number" && Number.isFinite(pid) ? pid : null,
    msgId: readString(origin, "msg_id"),
    name: readString(origin, "name"),
    fromMode: readString(origin, "fromMode"),
    senderTaskId: readString(origin, "senderTaskId"),
    hopChain: readHopChain(origin),
    body: readString(origin, "body"),
  };
}
