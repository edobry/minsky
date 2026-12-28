import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync } from "node:fs";

// Darwin <sys/event.h>: kevent64_s has a fixed 48-byte layout. Keep a pending
// notification for any change. No paths, contents or unrelated event data are logged.
const RECORD_BYTES = 48;
const VNODE = -4;
const ADD = 0x0001;
const CHANGE = 0x007f; // DELETE, WRITE, EXTEND, ATTRIB, LINK, RENAME, REVOKE
const ATTRIBUTE = 0x0008;
const { i32, u32, ptr: pointer } = FFIType;

/** A positive kernel event, distinct from a failed observation or a metadata mismatch. */
export class HookSourceChanged extends Error {}

export function openChangeMonitor() {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Unsupported hook monitor host.");
  }
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    kqueue: { args: [], returns: i32 },
    kevent64: {
      args: [i32, pointer, i32, pointer, i32, u32, pointer],
      returns: i32,
    },
  });
  const queue = library.symbols.kqueue();
  if (queue < 0) {
    library.close();
    throw new Error("Cannot open hook monitor.");
  }
  const change = Buffer.alloc(RECORD_BYTES);
  const event = Buffer.alloc(RECORD_BYTES);
  const immediate = Buffer.alloc(16); // timespec {0, 0}
  let closed = false;
  let dirty = false;

  function check(changes: number) {
    if (closed || dirty) throw new Error("Hook observation has ended.");
    // One event is enough to refuse. A registration error, interruption, or any
    // other nonzero result is also a refusal. Never clear and resume the interval.
    dirty = true;
    const count = library.symbols.kevent64(
      queue,
      ptr(change),
      changes,
      ptr(event),
      1,
      0,
      ptr(immediate)
    );
    if (count > 0) throw new HookSourceChanged("Hook observation changed.");
    if (count !== 0) throw new Error("Hook observation was interrupted.");
    dirty = false;
  }

  return {
    add(fd: number, role: "source" | "executed-binary" = "source") {
      change.writeBigUInt64LE(BigInt(fd), 0);
      change.writeInt16LE(VNODE, 8);
      change.writeUInt16LE(ADD, 10);
      // On the pinned Mach-O only, exec itself reports NOTE_ATTRIB with unchanged stat data.
      // Retain its descriptor and verify mode, owner and nanosecond ctime across each use.
      // Never apply this distinction to an ancestor, wrapper, plugin or configuration source.
      change.writeUInt32LE(role === "executed-binary" ? CHANGE & ~ATTRIBUTE : CHANGE, 12);
      check(1);
    },
    check: () => check(0),
    close() {
      if (closed) return;
      closed = true;
      try {
        closeSync(queue);
      } finally {
        library.close();
      }
    },
  };
}
