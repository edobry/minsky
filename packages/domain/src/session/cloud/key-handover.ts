/**
 * Hand a secret to one machine over a channel that others can read.
 *
 * The receiver makes a key pair and publishes the public part. The sender
 * encrypts the secret to it, so only the receiver can open the block. Both
 * sides use this module, so the formats cannot differ between them.
 *
 * The encryption is RSA-OAEP with SHA-256 and the exchange id as its label. A
 * browser's WebCrypto can do the same, so a secret can also be sealed there.
 *
 * No error here quotes what it was given, and none carries a cause: the input
 * can be the secret itself.
 *
 * `import-sealed-credential.ts` receives a credential this way, and mt#7020
 * builds on these functions.
 */

import {
  constants,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const MODULUS_BITS = 3072;
/** What one OAEP block holds: the modulus less two SHA-256 hashes and two bytes. */
export const MAX_SECRET_BYTES = MODULUS_BITS / 8 - 2 * 32 - 2;

export type HandoverRefusal =
  /** Not in the form this module writes. */
  | "format"
  /** The block does not have the SHA-256 that came with it. */
  | "checksum"
  /** The block does not open: changed, or sealed for another key or label. */
  | "block"
  /** The secret is empty or longer than one block. */
  | "secret-size";

const REFUSAL_TEXT: Record<HandoverRefusal, string> = {
  format: "it is not in the expected form",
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

export interface SealedBlock {
  /** The encrypted bytes as hex. */
  block: string;
  /** SHA-256 of the encrypted bytes, as hex. */
  sha256: string;
}

export function createExchangeId(): string {
  return randomBytes(16).toString("hex");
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

/** Tells the device of one session from those of the others. */
export function deviceSuffix(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
}
