import type { Binding, Evidence, Update } from "./types";

export type DeliveryAddress = Pick<Binding, "projectId" | "requestId" | "attemptId">;
export const CALLBACK_FORMAT = "minsky.delivery.v1";
export const INTERCHAT_FORMAT = "minsky.interchat.v1";
type Context = typeof CALLBACK_FORMAT | typeof INTERCHAT_FORMAT;

const ALGORITHM = "AES-GCM";
const IV_BYTES = 12;
const ENCODING = "base64url";
export const UNREADABLE = "Unreadable delivery record";

export function transition(current: Evidence, next: Update) {
  return (
    current.state === "reserved" ||
    (current.state === "accepted" &&
      next.state === "inserted" &&
      current.turnId === next.receipt.turnId)
  );
}

/** Preserve the original independent callback format exactly. Separate the new writer by context. */
export function deliveryCodec(web: Crypto, key: CryptoKey, name: Context) {
  if (
    key.extractable ||
    key.type !== "secret" ||
    key.algorithm.name !== ALGORITHM ||
    (key.algorithm as AesKeyAlgorithm).length !== 256 ||
    !key.usages.includes("encrypt") ||
    !key.usages.includes("decrypt")
  ) {
    throw new Error("Invalid delivery key");
  }
  const encoder = new TextEncoder();
  function context(address: DeliveryAddress, original?: string) {
    const { projectId, requestId, attemptId } = address;
    // Bind evidence to the exact sealed original too, including its random nonce.
    return encoder.encode(
      JSON.stringify([name, projectId, requestId, attemptId, original ?? null])
    );
  }

  async function seal(value: unknown, additionalData: Uint8Array<ArrayBuffer>) {
    const iv = web.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await web.subtle.encrypt(
      { name: ALGORITHM, iv, additionalData },
      key,
      encoder.encode(JSON.stringify(value))
    );
    return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString(ENCODING);
  }

  async function open(text: string, additionalData: Uint8Array<ArrayBuffer>): Promise<unknown> {
    const bytes = Buffer.from(text, ENCODING);
    if (bytes.toString(ENCODING) !== text) throw new Error(UNREADABLE);
    const iv = new Uint8Array(bytes.subarray(0, IV_BYTES));
    const value = await web.subtle.decrypt(
      { name: ALGORITHM, iv, additionalData },
      key,
      new Uint8Array(bytes.subarray(IV_BYTES))
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value));
  }
  return { seal, open, context };
}
