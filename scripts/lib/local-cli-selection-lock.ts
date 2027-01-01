import { dlopen } from "bun:ffi";
import { closeSync, constants, openSync } from "node:fs";

/**
 * Serialize changes to local-cli.json across the installer and the maintenance command.
 * Lock the parent directory because replacing the selection changes its inode.
 * Keep the descriptor open until publication or rollback. Closing it or exiting releases it.
 */
export function lockLocalCliSelection(path: string): () => void {
  const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const library = dlopen(libc, { flock: { args: ["int", "int"], returns: "int" } });
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const exclusiveNonblocking = 2 | 4; // LOCK_EX | LOCK_NB on Linux and macOS.
    if (library.symbols.flock(fd, exclusiveNonblocking) !== 0) {
      throw new Error("local database selection is busy");
    }
    const held = fd;
    return () => closeSync(held);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw error;
  } finally {
    library.close();
  }
}
