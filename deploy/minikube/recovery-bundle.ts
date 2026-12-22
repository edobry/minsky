import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { lsn, requireValid, SEGMENT, type Pin } from "./recovery";

const nonceLength = 12;
const tagLength = 16;

export function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The producer must generate a fresh random nonce per archive.
export function seal(key: Buffer, bytes: Buffer, nonce: Buffer) {
  requireValid(nonce.length === nonceLength);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

export function unseal(key: Buffer, bytes: Buffer) {
  requireValid(bytes.length > nonceLength + tagLength);
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, nonceLength));
  cipher.setAuthTag(bytes.subarray(-tagLength));
  return Buffer.concat([cipher.update(bytes.subarray(nonceLength, -tagLength)), cipher.final()]);
}

// PG17 little-endian long page header. pg_waldump verifies the actual WAL records.
export function checkSegment(pin: Pin, bytes: Buffer, index: number, partial: boolean) {
  const size = BigInt(SEGMENT);
  requireValid(
    bytes.length === SEGMENT &&
      bytes.readUInt32LE(4) === pin.timeline &&
      bytes.readBigUInt64LE(8) === (lsn(pin.start) / size + BigInt(index)) * size &&
      bytes.readBigUInt64LE(24) === BigInt(pin.system) &&
      bytes.readUInt32LE(32) === SEGMENT
  );
  if (partial) requireValid(!bytes.subarray(Number(lsn(pin.end) % size)).some((b) => b !== 0));
}
