import { createDecipheriv, createHash } from "node:crypto";
import { requireValid, SEGMENT } from "./recovery";

const nonceLength = 12;
const tagLength = 16;
export const chunk = 1024 ** 2;
export const streamLimit = 32 * 1024 ** 3;

// Two passes over the same open file. Authenticate before interpreting any path,
// then reauthenticate before letting PostgreSQL see the private staging tree.
export function authenticatedReader(
  size: number,
  source: (offset: number, count: number) => Buffer,
  key: Buffer,
  expected: string
) {
  const length = size - nonceLength - tagLength;
  requireValid(length > 0 && size <= streamLimit);
  function pass() {
    let offset = 0;
    const hash = createHash("sha256");
    function take(n: number) {
      const bytes = source(offset, n);
      requireValid(bytes.length === n);
      offset += n;
      hash.update(bytes);
      return bytes;
    }
    const cipher = createDecipheriv("aes-256-gcm", key, take(nonceLength));
    function read(n: number) {
      requireValid(
        Number.isSafeInteger(n) && n >= 0 && n <= SEGMENT && offset + n <= size - tagLength
      );
      const bytes = cipher.update(take(n));
      requireValid(bytes.length === n);
      return bytes;
    }
    function finish() {
      requireValid(offset === size - tagLength);
      cipher.setAuthTag(take(tagLength));
      requireValid(hash.digest("hex") === expected && cipher.final().length === 0);
    }
    return { length, read, finish };
  }
  const first = pass();
  for (let left = length; left > 0; left -= chunk) first.read(Math.min(chunk, left));
  first.finish();
  return pass();
}

export function reconcileScale(pins: string[], observed: unknown) {
  requireValid(
    pins.length === 3 &&
      pins.every((s) => /^[1-9][0-9]*$/.test(s) && Number.isSafeInteger(Number(s)))
  );
  const [core, reviewer, rows] = pins.map(Number);
  requireValid(JSON.stringify(observed) === JSON.stringify([[core], [reviewer], rows]));
}
