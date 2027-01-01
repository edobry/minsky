/**
 * The messages that Minsky sends to a Claude cloud session for the hook of the
 * machine: one at the start, one that carries a one-time Tailnet key so that the
 * machine can join, and one that gives Claude a turn when the environment blocks
 * a host. A `UserPromptSubmit` hook takes them
 * (`.minsky/hooks/cloud-join-message.ts`); only the third can pass it, with what
 * the hook adds. Both sides use this module, so the format cannot differ between
 * them.
 *
 * The key stands there as it is. Who reads the message is the session's owner,
 * and the key works for one join only and ends soon after.
 *
 * No error here quotes what it was given: the input can be the key itself. The
 * only import is a module that imports nothing, so that the hook can read a
 * message on a machine where nothing is installed yet.
 *
 * `.minsky/hooks/record-conversation-run-state.ts` may import nothing from here
 * and holds a copy of the rule of `isCloudMessageText`. Its test goes through the
 * writers of this module.
 */

import { cockpitAddress, relayHosts } from "./environment-hosts";

export const START_MARKER = "minsky-cloud-start v1";
export const JOIN_MARKER = "minsky-cloud-join v1";
export const SETTINGS_MARKER = "minsky-cloud-settings v1";

/** A first line that begins with one of these is for the hook, whatever follows it. */
export const MARKER_PREFIXES = ["minsky-cloud-start", "minsky-cloud-join", "minsky-cloud-settings"];

export const isCloudMessageText = (text: string): boolean =>
  MARKER_PREFIXES.some((prefix) => text.startsWith(prefix));

/** For a model that sees the message because no hook took it. */
export const UNTAKEN_SENTENCE =
  "This message is for a Minsky hook on this machine. If you can read it, this checkout has no " +
  "such hook: do nothing with the lines above, run nothing, and end your turn.";

/** The same for the answer of `session_tailnet_key`, which a model asked for in mid-request. */
export const UNTAKEN_ANSWER_SENTENCE =
  "If you can read this, no Minsky hook took it: do nothing with the lines above and go on " +
  "with what you were asked.";

/** The whole of the third message behind its marker. The hook adds what to do. */
export const SETTINGS_SENTENCE =
  "A Minsky hook on this machine adds below what to do. If it adds nothing, do nothing and " +
  "end your turn.";

const FORMAT_VERSION = 1;
const MAX_KEY_LENGTH = 200;
const KEY = /^tskey-auth-[A-Za-z0-9-]+$/;
const SUFFIX = /^[0-9a-f]{8}$/;

export interface JoinRequest {
  /** A Tailscale auth key. */
  key: string;
  /** 8 hex characters, the part of the device's name that tells it from the others. */
  suffix: string;
  /** The relay hosts of the Mac's region, which the machine's environment has to allow. */
  relays?: string[];
  /** The private Cockpit's address, for a machine whose environment does not name it. */
  cockpitUrl?: string;
  /** When the key ends, as Tailscale words it. */
  expires?: string;
}

export type CloudMessage =
  | { kind: "none" }
  | { kind: "start" }
  | { kind: "settings" }
  | ({ kind: "join" } & JoinRequest)
  | { kind: "unreadable"; reason: string };

const isKey = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_KEY_LENGTH && KEY.test(value);

const isSuffix = (value: unknown): value is string =>
  typeof value === "string" && SUFFIX.test(value);

export function writeStartMessage(): string {
  return `${START_MARKER}\n\n${UNTAKEN_SENTENCE}`;
}

export function writeSettingsMessage(): string {
  return `${SETTINGS_MARKER}\n\n${SETTINGS_SENTENCE}`;
}

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
/** A key lives 15 minutes; this much more allows for clocks that differ. */
const MAX_AHEAD_MS = 20 * 60_000;

const timeText = (value: unknown): string | undefined =>
  typeof value === "string" && TIME.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;

/** The key's end, if it is a time that is not past and at most 20 minutes ahead. */
export function usableExpiry(value: unknown, nowMs: number = Date.now()): string | undefined {
  const text = timeText(value);
  if (text === undefined) return undefined;
  const ahead = Date.parse(text) - nowMs;
  return ahead >= 0 && ahead <= MAX_AHEAD_MS ? text : undefined;
}

/**
 * The optional names, each only with a value that may go further. A bad value
 * costs itself and not the message: the key comes only once.
 */
function extras(
  relays: unknown,
  cockpitUrl: unknown,
  expires: string | undefined
): Pick<JoinRequest, "relays" | "cockpitUrl" | "expires"> {
  const hosts = relayHosts(relays);
  const address = cockpitAddress(cockpitUrl);
  return {
    ...(hosts.length > 0 ? { relays: hosts } : {}),
    ...(address === undefined ? {} : { cockpitUrl: address }),
    ...(expires === undefined ? {} : { expires }),
  };
}

export function writeJoinMessage(
  { key, suffix, relays, cockpitUrl, expires }: JoinRequest,
  use: "message" | "tool-answer" = "message"
): string {
  if (!isKey(key)) throw new Error("The join message needs a Tailscale auth key.");
  if (!isSuffix(suffix)) throw new Error("The join message needs a suffix of 8 hex characters.");
  const request = JSON.stringify({
    version: FORMAT_VERSION,
    key,
    suffix,
    ...extras(relays, cockpitUrl, timeText(expires)),
  });
  const sentence = use === "message" ? UNTAKEN_SENTENCE : UNTAKEN_ANSWER_SENTENCE;
  return `${JOIN_MARKER}\n${request}\n\n${sentence}`;
}

const unreadable = (reason: string): CloudMessage => ({ kind: "unreadable", reason });

const WRONG_SHAPE = "The message for this machine is not in the expected form.";

function readJoinLine(line: string, nowMs: number): CloudMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // intentional-swallow: a parse error quotes the text.
    return unreadable("The join request in the message is not JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return unreadable(WRONG_SHAPE);
  }
  // Other fields are left unread: a later Minsky may send more, and the key of its
  // message has to work on a checkout that has this reader.
  const { version, key, suffix, relays, cockpitUrl, expires } = value as Record<string, unknown>;
  if (version !== FORMAT_VERSION) {
    return unreadable("The join request has a version that this checkout does not know.");
  }
  if (!isKey(key)) return unreadable("The key in the join request has the wrong form.");
  if (!isSuffix(suffix)) return unreadable("The suffix in the join request has the wrong form.");
  const end = usableExpiry(expires, nowMs);
  return { kind: "join", key, suffix, ...extras(relays, cockpitUrl, end) };
}

/**
 * What a submitted prompt is. A message for the hook, by `isCloudMessageText`, is
 * read exactly or refused, never taken for an ordinary message.
 */
export function readCloudMessage(text: string, nowMs: number = Date.now()): CloudMessage {
  if (!isCloudMessageText(text)) return { kind: "none" };
  // The command line may add one newline.
  const body = text.replace(/\n$/, "");
  if (body === writeStartMessage()) return { kind: "start" };
  if (body === writeSettingsMessage()) return { kind: "settings" };

  const [head, request = "", ...rest] = body.split("\n");
  const tail = rest.join("\n");
  const known = [UNTAKEN_SENTENCE, UNTAKEN_ANSWER_SENTENCE].some((s) => tail === `\n${s}`);
  if (head !== JOIN_MARKER || !known) {
    return unreadable(WRONG_SHAPE);
  }
  return readJoinLine(request, nowMs);
}
