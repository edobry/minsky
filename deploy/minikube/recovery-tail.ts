import { audit, lsn, requireValid, SEGMENT, type Pin } from "./recovery";

const open = ".partial";

function show(position: bigint) {
  const hex = (n: bigint) => n.toString(16).toUpperCase();
  return `${hex(position >> 32n)}/${hex(position & 0xffffffffn)}`;
}

// The receiver opens its next file only when more WAL arrives. If it stops before
// then, the last segment is closed, and the end may be exactly that segment's end.
// Everything else follows the same audit as an open one. Only an open tail must be
// zero after the end. In a closed one, replay itself proves that nothing follows.
export function auditStream(pin: Pin, files: string[]) {
  const last = files.at(-1);
  requireValid(last);
  const end = lsn(pin.end);
  const whole = end % BigInt(SEGMENT) === 0n;
  const zeroTail = last.endsWith(open) && !whole;
  if (zeroTail) return { last: audit(pin, files), zeroTail };
  // Records are at least 24 bytes long and aligned to 8, so none ends in between.
  const inside = whole ? { ...pin, end: show(end - 8n) } : pin;
  audit(inside, files.with(-1, last.endsWith(open) ? last : last + open));
  return { last, zeroTail };
}
