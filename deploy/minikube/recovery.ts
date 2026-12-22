export type Pin = {
  system: string;
  timeline: number;
  segmentBytes: number;
  start: string;
  flush: string;
  end: string;
  source: string;
  generation: string;
  point: string;
  markers: string[];
  sha256: string;
};
export const SEGMENT = 16 * 1024 * 1024;
const label = /^[a-z][a-z0-9_]{0,47}$/;
export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error("recovery evidence rejected");
}

export function lsn(value: string) {
  requireValid(typeof value === "string" && /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(value));
  const [hi, lo] = value.split("/");
  return BigInt(`0x${hi}${lo.padStart(8, "0")}`);
}

function fileName(timeline: number, index: bigint) {
  const hex = (n: bigint) => n.toString(16).toUpperCase().padStart(8, "0");
  return hex(BigInt(timeline)) + hex(index / 256n) + hex(index % 256n);
}

export function audit(pin: Pin, files: string[]) {
  requireValid(
    Object.keys(pin).sort().join(",") ===
      "end,flush,generation,markers,point,segmentBytes,sha256,source,start,system,timeline"
  );
  requireValid(typeof pin.system === "string" && /^[1-9][0-9]{0,19}$/.test(pin.system));
  requireValid(
    pin.segmentBytes === SEGMENT &&
      Number.isSafeInteger(pin.timeline) &&
      pin.timeline > 0 &&
      pin.timeline <= 0xffffffff
  );
  requireValid(typeof pin.sha256 === "string" && /^[a-f0-9]{64}$/.test(pin.sha256));
  requireValid(
    Array.isArray(pin.markers) &&
      pin.markers.length > 0 &&
      pin.markers.length <= 1024 &&
      new Set(pin.markers).size === pin.markers.length
  );
  for (const item of [pin.source, pin.generation, pin.point, ...pin.markers])
    requireValid(typeof item === "string" && label.test(item));
  const start = lsn(pin.start),
    flush = lsn(pin.flush),
    end = lsn(pin.end);
  const size = BigInt(SEGMENT);
  requireValid(start < flush && flush < end && end % size !== 0n && end % 8n === 0n);
  const first = start / size;
  requireValid(
    files.length > 0 && files.length <= 8 && end / size - first === BigInt(files.length - 1)
  );
  for (const [i, file] of files.entries()) {
    requireValid(
      file ===
        fileName(pin.timeline, first + BigInt(i)) + (i === files.length - 1 ? ".partial" : "")
    );
  }
  return files[files.length - 1];
}

export function validatePath(path: string) {
  requireValid(typeof path === "string" && path.length <= 256);
  if (/^wal\/[A-F0-9]{24}(\.partial)?$/.test(path)) return path;
  requireValid(/^base(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(path));
  requireValid(
    !/^base\/(pg_tblspc\/|postmaster\.pid|recovery\.signal|standby\.signal|tablespace_map)/.test(
      path
    )
  );
  return path;
}

export function parseKey(line: Buffer) {
  requireValid(line.length === 65 && /^[0-9a-f]{64}\n$/.test(line.toString("latin1")));
  return line;
}

export function requirePoint(pin: Pin, dump: string) {
  const hits = dump.split("\n").filter((line) => line.endsWith(`desc: RESTORE_POINT ${pin.point}`));
  requireValid(hits.length === 1);
  const match = /lsn: ([0-9A-F]+\/[0-9A-F]+),/.exec(hits[0]);
  requireValid(match && lsn(match[1]) >= lsn(pin.start) && lsn(match[1]) < lsn(pin.flush));
}

export function reconcile(pin: Pin, position: string, markers: string[]) {
  requireValid(
    lsn(position) === lsn(pin.end) &&
      markers.length === pin.markers.length &&
      markers.every((marker, i) => marker === pin.markers[i])
  );
}

export function checkReceipt(pin: Pin, expected: readonly string[]) {
  const values = [
    pin.source,
    pin.generation,
    pin.system,
    String(pin.timeline),
    pin.point,
    pin.flush,
    pin.end,
    pin.markers.join(","),
  ];
  requireValid(
    expected.length === values.length && values.every((item, i) => item === expected[i])
  );
}
