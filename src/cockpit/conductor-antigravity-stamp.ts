/**
 * Private child only. Keychain interaction is process-wide, so this must never
 * change it in the long-running listener. Request named date attributes only.
 */
import { dlopen, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { createHash } from "node:crypto";

export interface Keychain {
  SecKeychainSetUserInteractionAllowed(value: number): number;
  SecKeychainGetUserInteractionAllowed(result: Pointer): number;
  SecKeychainSearchCreateFromAttributes(
    keychains: null,
    kind: number,
    attributes: Pointer,
    result: Pointer
  ): number;
  SecKeychainSearchCopyNext(search: Pointer, result: Pointer): number;
  SecKeychainItemCopyContent(
    item: Pointer,
    itemClass: null,
    attributes: Pointer,
    length: null,
    data: null
  ): number;
  SecKeychainItemFreeContent(attributes: Pointer, data: null): number;
  CFRelease(value: Pointer): void;
}

const NOT_FOUND = -25300;
// 64-bit macOS SecKeychainAttribute is { UInt32 tag, UInt32 length, void *data }.
// SecKeychainAttributeList is a count, 4 bytes of padding and a pointer.
const STRIDE = 16;
const POINTER = 8;
const DATE_FIELDS = ["cdat", "mdat"];
const fourCC = (name: string) => Buffer.from(name, "ascii").readUInt32BE(0);

function pointer(bytes: Buffer, offset = 0): Pointer {
  const value = Number(bytes.readBigUInt64LE(offset));
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Missing reference");
  return value as Pointer;
}

function attributes(names: string[], values: string[] = []) {
  const entries = Buffer.alloc(STRIDE * names.length);
  const buffers = values.map((value) => Buffer.from(value, "ascii"));
  for (const [index, name] of names.entries()) {
    const start = STRIDE * index;
    entries.writeUInt32LE(fourCC(name), start);
    const value = buffers[index];
    if (value) {
      entries.writeUInt32LE(value.length, start + 4);
      entries.writeBigUInt64LE(BigInt(ptr(value)), start + POINTER);
    }
  }
  const header = Buffer.alloc(STRIDE);
  header.writeUInt32LE(names.length, 0);
  header.writeBigUInt64LE(BigInt(ptr(entries)), POINTER);
  return { header, entries, buffers };
}

function dateAt(entries: Buffer, name: string, index: number) {
  const offset = STRIDE * index;
  if (entries.readUInt32LE(offset) !== fourCC(name)) return null;
  const size = entries.readUInt32LE(offset + 4);
  if (size !== 15 && size !== 16) return null;
  const data = toArrayBuffer(pointer(entries, offset + POINTER), 0, size);
  const bytes = Buffer.from(data);
  // A sixteenth byte is padding. Only a NUL or an ASCII space is valid.
  if (size === 16 && bytes[15] !== 0 && bytes[15] !== 32) return null;
  const raw = bytes.toString("latin1", 0, 15);
  if (!/^\d{14}Z$/.test(raw)) return null;
  const iso = raw.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6.000Z");
  const ms = Date.parse(iso);
  return ms > 0 && new Date(ms).toISOString() === iso ? ms : null;
}

function copyStamp(api: Keychain, item: Pointer, now: number) {
  const { header, entries } = attributes(DATE_FIELDS);
  // Both outputs for the item's contents are NULL. The caller supplies the
  // attribute list. Nothing else may cross this boundary.
  if (api.SecKeychainItemCopyContent(item, null, ptr(header), null, null) !== 0) return null;
  try {
    if (header.readUInt32LE(0) !== DATE_FIELDS.length) return null;
    const [created, modified] = DATE_FIELDS.map((name, i) => dateAt(entries, name, i));
    // Date attributes have one-second resolution. A second change in the
    // same second could otherwise be indistinguishable from the first.
    if (!created || !modified || created > modified || modified + 1000 > now) return null;
    return createHash("sha256")
      .update(String(created))
      .update(":")
      .update(String(modified))
      .digest("hex");
  } finally {
    api.SecKeychainItemFreeContent(ptr(header), null);
  }
}

export function signInStamp(api: Keychain, now: number): string | null {
  const interaction = Buffer.from([1]);
  if (
    !Number.isSafeInteger(now) ||
    api.SecKeychainSetUserInteractionAllowed(0) !== 0 ||
    api.SecKeychainGetUserInteractionAllowed(ptr(interaction)) !== 0 ||
    interaction[0] !== 0
  )
    return null;
  const filter = attributes(["svce", "acct"], ["gemini", "antigravity-unified"]);
  const search = Buffer.alloc(POINTER);
  const item = Buffer.alloc(POINTER);
  const duplicate = Buffer.alloc(POINTER);
  if (
    api.SecKeychainSearchCreateFromAttributes(
      null,
      fourCC("genp"),
      ptr(filter.header),
      ptr(search)
    ) !== 0
  )
    return null;
  try {
    if (api.SecKeychainSearchCopyNext(pointer(search), ptr(item)) !== 0) return null;
    try {
      const next = api.SecKeychainSearchCopyNext(pointer(search), ptr(duplicate));
      if (next === 0) api.CFRelease(pointer(duplicate));
      if (next !== NOT_FOUND) return null;
      return copyStamp(api, pointer(item), now);
    } finally {
      api.CFRelease(pointer(item));
    }
  } finally {
    api.CFRelease(pointer(search));
    // Retain the backing buffers for the lifetime of the native search.
    void filter.buffers;
    void filter.entries;
  }
}

function nativeKeychain(): Keychain {
  const { symbols: security } = dlopen("/System/Library/Frameworks/Security.framework/Security", {
    SecKeychainSetUserInteractionAllowed: { args: ["u8"], returns: "i32" },
    SecKeychainGetUserInteractionAllowed: { args: ["ptr"], returns: "i32" },
    SecKeychainSearchCreateFromAttributes: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    SecKeychainSearchCopyNext: { args: ["ptr", "ptr"], returns: "i32" },
    SecKeychainItemCopyContent: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    SecKeychainItemFreeContent: { args: ["ptr", "ptr"], returns: "i32" },
  });
  const { symbols: core } = dlopen(
    "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
    {
      CFRelease: { args: ["ptr"], returns: "void" },
    }
  );
  return { ...security, ...core };
}

// No standard output or diagnostic channel, including when run by hand.
// The parent accepts a digest only over its private pipe after a clean exit.
if (import.meta.main && process.send && process.platform === "darwin" && process.arch === "arm64") {
  try {
    const stamp = signInStamp(nativeKeychain(), Date.now());
    if (stamp) process.send(stamp);
  } catch {
    // intentional-swallow: withhold comparison if native metadata is unavailable.
    process.exitCode = 1;
  }
}
