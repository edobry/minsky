/**
 * Hand a secret to one machine over a channel that others can read.
 *
 * The receiver makes a key pair and publishes the public part. The sender
 * encrypts the secret to it, so only the receiver can open the block. Both
 * sides use this module, so the formats cannot differ between them.
 *
 * The request travels through a public place, where anyone could offer a key of
 * their own. An authentication code made with a one-time code, which only the
 * two sides know, tells the receiver's request from any other.
 *
 * The encryption is RSA-OAEP with SHA-256 and the exchange id as its label. A
 * browser's WebCrypto can do the same, so a secret can also be sealed there.
 *
 * No error here quotes what it was given, and none carries a cause: the input
 * can be the secret itself.
 *
 * A machine that nobody asked can also ask by itself (enrolment): it publishes a
 * request with its public key, and the Mac publishes an answer with the sealed
 * key. There is no one-time code then, so what the Mac trusts is who pushed the
 * request branch. Both messages and the two branch names are below.
 */

import {
  constants,
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";

const FORMAT_VERSION = 1;
const MODULUS_BITS = 3072;
/** A block is as long as the modulus: two hex digits for each byte. */
const BLOCK_HEX_LENGTH = (MODULUS_BITS / 8) * 2;
/** What one OAEP block holds: the modulus less two SHA-256 hashes and two bytes. */
export const MAX_SECRET_BYTES = MODULUS_BITS / 8 - 2 * 32 - 2;

export type HandoverRefusal =
  /** Not in the form this module writes. */
  | "format"
  /** Made for another exchange. */
  | "exchange"
  /** The public key does not have the fingerprint that came with it. */
  | "fingerprint"
  /** Not made by the holder of the one-time code. */
  | "authentication"
  /** The block does not have the SHA-256 that came with it. */
  | "checksum"
  /** The block does not open: changed, or sealed for another key or label. */
  | "block"
  /** The secret is empty or longer than one block. */
  | "secret-size";

const REFUSAL_TEXT: Record<HandoverRefusal, string> = {
  format: "it is not in the expected form",
  exchange: "it was made for another exchange",
  fingerprint: "the public key does not match its fingerprint",
  authentication: "its authentication code is wrong",
  checksum: "the encrypted block does not match its SHA-256",
  block: "the encrypted block was changed, or was made for another key or label",
  "secret-size": `a secret must have 1 to ${MAX_SECRET_BYTES} bytes`,
};

export class HandoverRefusedError extends Error {
  constructor(readonly reason: HandoverRefusal) {
    super(`The key handover was refused: ${REFUSAL_TEXT[reason]}.`);
    this.name = "HandoverRefusedError";
  }
}

export interface HandoverKeyPair {
  /** SPKI DER as hex. */
  publicKey: string;
  /** PKCS#8 PEM. Stays on the machine that made it, in a file only its owner can read. */
  privateKey: string;
}

/** What both sides know about one exchange. */
export interface ExchangeSecret {
  exchangeId: string;
  /** The one-time code, as hex. */
  code: string;
}

export interface SealedBlock {
  /** The encrypted bytes as hex. */
  block: string;
  /** SHA-256 of the encrypted bytes, as hex. */
  sha256: string;
}

/** What the receiver reports when its join failed: fixed texts, never the secret. */
export interface HandoverResult {
  status: string;
  steps: string[];
  failedStep?: string;
  message: string;
}

export function createExchangeId(): string {
  return randomBytes(16).toString("hex");
}

export function createOneTimeCode(): string {
  return randomBytes(32).toString("hex");
}

export function createHandoverKeyPair(): HandoverKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: MODULUS_BITS,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey: publicKey.toString("hex"), privateKey };
}

/** Hex in groups of 8, which `sealSecret` and `openSecret` read like any other hex. */
export function groupHex(hex: string): string {
  return hex.replace(/(.{8})(?=.)/g, "$1 ");
}

function bytesFromHex(text: string): Buffer {
  const hex = text.replace(/\s+/g, "");
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new HandoverRefusedError("format");
  }
  return Buffer.from(hex, "hex");
}

/** SHA-256 of the bytes that `hex` stands for. */
export function fingerprint(hex: string): string {
  return createHash("sha256").update(bytesFromHex(hex)).digest("hex");
}

function sameHex(left: string, right: string): boolean {
  const a = bytesFromHex(left);
  const b = bytesFromHex(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The first field separates requests from results, so neither passes for the other. */
function authenticate(code: string, fields: readonly unknown[]): string {
  return createHmac("sha256", bytesFromHex(code)).update(JSON.stringify(fields)).digest("hex");
}

function readPublicKey(hex: string): KeyObject {
  const der = bytesFromHex(hex);
  let key: KeyObject;
  try {
    key = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    // intentional-swallow: the refusal says all there is to say about a text that is no key.
    throw new HandoverRefusedError("format");
  }
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== MODULUS_BITS) {
    throw new HandoverRefusedError("format");
  }
  return key;
}

const requestSchema = z.strictObject({
  version: z.literal(FORMAT_VERSION),
  exchangeId: z.string(),
  publicKey: z.string(),
  sha256: z.string(),
  hmac: z.string(),
});

const resultSchema = z.strictObject({
  version: z.literal(FORMAT_VERSION),
  exchangeId: z.string(),
  status: z.string(),
  steps: z.array(z.string()),
  failedStep: z.string().optional(),
  message: z.string(),
  hmac: z.string(),
});

function parseMessage<T>(schema: z.ZodType<T>, text: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // intentional-swallow: a parse error quotes the text.
    throw new HandoverRefusedError("format");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HandoverRefusedError("format");
  return parsed.data;
}

function requestCode(code: string, exchangeId: string, publicKey: string, sha256: string): string {
  return authenticate(code, ["request", FORMAT_VERSION, exchangeId, publicKey, sha256]);
}

function resultCode(code: string, exchangeId: string, result: HandoverResult): string {
  const { status, steps, failedStep, message } = result;
  return authenticate(code, [
    "result",
    FORMAT_VERSION,
    exchangeId,
    status,
    steps,
    failedStep ?? null,
    message,
  ]);
}

/** The receiver's message: its public key, provably from the holder of the one-time code. */
export function writeRequest({ exchangeId, code }: ExchangeSecret, publicKey: string): string {
  const sha256 = fingerprint(publicKey);
  const hmac = requestCode(code, exchangeId, publicKey, sha256);
  return JSON.stringify({ version: FORMAT_VERSION, exchangeId, publicKey, sha256, hmac });
}

/** The public key of a request, or a refusal that names the check that failed. */
export function readRequest(text: string, { exchangeId, code }: ExchangeSecret): string {
  const request = parseMessage(requestSchema, text);
  if (request.exchangeId !== exchangeId) throw new HandoverRefusedError("exchange");
  if (!sameHex(request.sha256, fingerprint(request.publicKey))) {
    throw new HandoverRefusedError("fingerprint");
  }
  const expected = requestCode(code, exchangeId, request.publicKey, request.sha256);
  if (!sameHex(request.hmac, expected)) throw new HandoverRefusedError("authentication");
  readPublicKey(request.publicKey);
  return request.publicKey;
}

export function writeResult({ exchangeId, code }: ExchangeSecret, result: HandoverResult): string {
  const { status, steps, failedStep, message } = result;
  const hmac = resultCode(code, exchangeId, result);
  return JSON.stringify({
    version: FORMAT_VERSION,
    exchangeId,
    status,
    steps,
    failedStep,
    message,
    hmac,
  });
}

export function readResult(text: string, { exchangeId, code }: ExchangeSecret): HandoverResult {
  const { version: _version, exchangeId: from, hmac, ...result } = parseMessage(resultSchema, text);
  if (from !== exchangeId) throw new HandoverRefusedError("exchange");
  if (!sameHex(hmac, resultCode(code, exchangeId, result))) {
    throw new HandoverRefusedError("authentication");
  }
  return result;
}

/** Encrypt `secret` so that only the holder of the private key can open it, for this exchange. */
export function sealSecret(secret: string, publicKey: string, exchangeId: string): SealedBlock {
  const bytes = Buffer.from(secret, "utf8");
  if (bytes.length === 0 || bytes.length > MAX_SECRET_BYTES) {
    throw new HandoverRefusedError("secret-size");
  }
  const block = publicEncrypt(
    {
      key: readPublicKey(publicKey),
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
      oaepLabel: Buffer.from(exchangeId, "utf8"),
    },
    bytes
  ).toString("hex");
  return { block, sha256: fingerprint(block) };
}

/** The secret in a block. Without a `sha256` only the encryption itself guards the block. */
export function openSecret(
  { block, sha256 }: { block: string; sha256?: string },
  privateKey: string,
  exchangeId: string
): string {
  const bytes = bytesFromHex(block);
  if (sha256 !== undefined && !sameHex(sha256, fingerprint(block))) {
    throw new HandoverRefusedError("checksum");
  }
  try {
    return privateDecrypt(
      {
        key: privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
        oaepLabel: Buffer.from(exchangeId, "utf8"),
      },
      bytes
    ).toString("utf8");
  } catch {
    // intentional-swallow: OAEP does not tell why a block fails to open, on purpose.
    throw new HandoverRefusedError("block");
  }
}

/*
 * Enrolment: the machine asks, the Mac answers.
 */

/** How long the machine tries to push its request. */
export const ENROLL_PUSH_WINDOW_MS = 120_000;
/** How long the machine then waits for the answer, and how often it looks. */
export const ANSWER_WAIT_MS = 120_000;
export const ANSWER_POLL_MS = 5_000;
/** The longest one push of the machine may take. */
export const ENROLL_PUSH_LIMIT_MS = 60_000;
/** The longest a machine can still be waiting after it wrote its request. */
export const ENROLL_REQUEST_MAX_AGE_MS =
  ENROLL_PUSH_WINDOW_MS + ENROLL_PUSH_LIMIT_MS + ANSWER_WAIT_MS;

export const ENROLL_BRANCH_PREFIX = "claude/enroll-";

export type EnrollBranchKind = "request" | "answer";

export interface EnrollBranch {
  /** 8 hex characters that tell one machine's session from the others. */
  suffix: string;
  /** 32 hex characters. */
  exchangeId: string;
  kind: EnrollBranchKind;
}

const ENROLL_BRANCH = /^claude\/enroll-([0-9a-f]{8})-([0-9a-f]{32})-(request|answer)$/;

export function enrollBranch({ suffix, exchangeId, kind }: EnrollBranch): string {
  return `${ENROLL_BRANCH_PREFIX}${suffix}-${exchangeId}-${kind}`;
}

/** Null for any name that `enrollBranch` does not make. */
export function parseEnrollBranch(name: string): EnrollBranch | null {
  const match = ENROLL_BRANCH.exec(name);
  if (!match) return null;
  const [, suffix = "", exchangeId = "", kind] = match;
  return { suffix, exchangeId, kind: kind as EnrollBranchKind };
}

/** Tells the device and the branches of one session from those of the others. */
export function deviceSuffix(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
}

const hexText = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));

const enrollRequestSchema = z.strictObject({
  version: z.literal(FORMAT_VERSION),
  kind: z.literal("enroll-request"),
  exchangeId: hexText(32),
  suffix: hexText(8),
  sessionId: z.string().min(1).max(200).optional(),
  // Bounds only: whether it is a key that can be sealed to is for the reader of the request.
  publicKey: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/)
    .min(800)
    .max(4096),
  sha256: hexText(64),
  createdAt: z.iso.datetime(),
});

const enrollAnswerSchema = z.strictObject({
  version: z.literal(FORMAT_VERSION),
  kind: z.literal("enroll-answer"),
  exchangeId: hexText(32),
  block: hexText(BLOCK_HEX_LENGTH),
  sha256: hexText(64),
  createdAt: z.iso.datetime(),
});

export interface EnrollRequest {
  exchangeId: string;
  suffix: string;
  /** Absent when the machine knows no session id; its suffix is then random. */
  sessionId?: string;
  /** SPKI DER as hex. */
  publicKey: string;
  /** ISO time. */
  createdAt: string;
}

export interface EnrollAnswer extends SealedBlock {
  exchangeId: string;
  /** ISO time. */
  createdAt: string;
}

/** The whole message of a request commit: one line of JSON. */
export function writeEnrollRequest(request: EnrollRequest): string {
  const { exchangeId, suffix, sessionId, publicKey, createdAt } = request;
  return JSON.stringify({
    version: FORMAT_VERSION,
    kind: "enroll-request",
    exchangeId,
    suffix,
    sessionId,
    publicKey,
    sha256: fingerprint(publicKey),
    createdAt,
  });
}

/** A request for the exchange that its branch names, or a refusal. */
export function readEnrollRequest(text: string, exchangeId: string): EnrollRequest {
  const parsed = parseMessage(enrollRequestSchema, text);
  if (parsed.exchangeId !== exchangeId) throw new HandoverRefusedError("exchange");
  if (!sameHex(parsed.sha256, fingerprint(parsed.publicKey))) {
    throw new HandoverRefusedError("fingerprint");
  }
  const { version: _version, kind: _kind, sha256: _sha256, ...request } = parsed;
  return request;
}

/** The whole message of an answer commit: one line of JSON. */
export function writeEnrollAnswer(answer: EnrollAnswer): string {
  const { exchangeId, block, sha256, createdAt } = answer;
  return JSON.stringify({
    version: FORMAT_VERSION,
    kind: "enroll-answer",
    exchangeId,
    block,
    sha256,
    createdAt,
  });
}

/** An answer to this exchange, or a refusal. The block is not opened here. */
export function readEnrollAnswer(text: string, exchangeId: string): EnrollAnswer {
  const parsed = parseMessage(enrollAnswerSchema, text);
  if (parsed.exchangeId !== exchangeId) throw new HandoverRefusedError("exchange");
  if (!sameHex(parsed.sha256, fingerprint(parsed.block))) {
    throw new HandoverRefusedError("checksum");
  }
  const { version: _version, kind: _kind, ...answer } = parsed;
  return answer;
}
