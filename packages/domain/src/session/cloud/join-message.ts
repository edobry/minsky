/**
 * The messages that Minsky sends to a Claude cloud session for the hook of the
 * machine, not for the model: one at the start, and one that carries a one-time
 * Tailnet key so that the machine can join. A `UserPromptSubmit` hook takes them
 * and blocks them (`.minsky/hooks/cloud-join-message.ts`). Both sides use this
 * module, so the format cannot differ between them.
 *
 * The key stands there as it is. Who reads the message is the session's owner,
 * and the key works for one join only and ends soon after.
 *
 * No error here quotes what it was given: the input can be the key itself. No
 * import either, so that the hook can read a message on a machine where nothing
 * is installed yet.
 *
 * `.minsky/hooks/record-conversation-run-state.ts` may import nothing from here
 * and holds a copy of the rule of `isCloudMessageText`. Its test goes through the
 * writers of this module.
 */

export const START_MARKER = "minsky-cloud-start v1";
export const JOIN_MARKER = "minsky-cloud-join v1";

/** A first line that begins with one of these is for the hook, whatever follows it. */
const MARKER_PREFIXES = ["minsky-cloud-start", "minsky-cloud-join"];

export const isCloudMessageText = (text: string): boolean =>
  MARKER_PREFIXES.some((prefix) => text.startsWith(prefix));

/** For a model that sees the message because no hook took it. */
export const UNTAKEN_SENTENCE =
  "This message is for a Minsky hook on this machine. If you can read it, this checkout has no " +
  "such hook: do nothing with the lines above, run nothing, and end your turn.";

const FORMAT_VERSION = 1;
const MAX_KEY_LENGTH = 200;
const KEY = /^tskey-auth-[A-Za-z0-9-]+$/;
const SUFFIX = /^[0-9a-f]{8}$/;
const FIELDS = ["version", "key", "suffix"];

export interface JoinRequest {
  /** A Tailscale auth key. */
  key: string;
  /** 8 hex characters, the part of the device's name that tells it from the others. */
  suffix: string;
}

export type CloudMessage =
  | { kind: "none" }
  | { kind: "start" }
  | ({ kind: "join" } & JoinRequest)
  | { kind: "unreadable"; reason: string };

const isKey = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_KEY_LENGTH && KEY.test(value);

const isSuffix = (value: unknown): value is string =>
  typeof value === "string" && SUFFIX.test(value);

export function writeStartMessage(): string {
  return `${START_MARKER}\n\n${UNTAKEN_SENTENCE}`;
}

export function writeJoinMessage({ key, suffix }: JoinRequest): string {
  if (!isKey(key)) throw new Error("The join message needs a Tailscale auth key.");
  if (!isSuffix(suffix)) throw new Error("The join message needs a suffix of 8 hex characters.");
  const request = JSON.stringify({ version: FORMAT_VERSION, key, suffix });
  return `${JOIN_MARKER}\n${request}\n\n${UNTAKEN_SENTENCE}`;
}

const unreadable = (reason: string): CloudMessage => ({ kind: "unreadable", reason });

const WRONG_SHAPE = "The message for this machine is not in the expected form.";

function readJoinLine(line: string): CloudMessage {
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
  const request = value as Record<string, unknown>;
  if (Object.keys(request).some((field) => !FIELDS.includes(field))) {
    return unreadable("The join request has a field that this checkout does not know.");
  }
  const { version, key, suffix } = request;
  if (version !== FORMAT_VERSION) {
    return unreadable("The join request has a version that this checkout does not know.");
  }
  if (!isKey(key)) return unreadable("The key in the join request has the wrong form.");
  if (!isSuffix(suffix)) return unreadable("The suffix in the join request has the wrong form.");
  return { kind: "join", key, suffix };
}

/**
 * What a submitted prompt is. A message for the hook, by `isCloudMessageText`, is
 * read exactly or refused, never taken for an ordinary message.
 */
export function readCloudMessage(text: string): CloudMessage {
  if (!isCloudMessageText(text)) return { kind: "none" };
  // The command line may add one newline.
  const body = text.replace(/\n$/, "");
  if (body === writeStartMessage()) return { kind: "start" };

  const [head, request = "", ...rest] = body.split("\n");
  if (head !== JOIN_MARKER || rest.join("\n") !== `\n${UNTAKEN_SENTENCE}`) {
    return unreadable(WRONG_SHAPE);
  }
  return readJoinLine(request);
}
