/**
 * One private SQLite file in the owner-only conductor state directory, as the promotion history
 * and the pace plans share it (mt#5692, mt#6285).
 *
 * The file must be a regular file that only its owner can read: a link, another owner or wider
 * permissions fail the read instead of being trusted. Each store that opens the file brings the
 * tables it owns; nothing here knows what they hold.
 */
import { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";
import { join } from "node:path";

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const BUSY_TIMEOUT_MS = 2_000;

export interface PrivateSqliteFile {
  /** False when there is no file yet; throws when the path is not a private regular file. */
  exists(): Promise<boolean>;
  /** Creates the directory and the file when missing and makes the file private. */
  prepare(): Promise<void>;
  /** Opens the existing file and makes sure the caller's tables exist. */
  open(): Database;
  /**
   * Opens the existing file for reading only and creates nothing, so a read leaves the file as it
   * was. The caller's tables may be missing: ask `hasTable` before reading one.
   */
  openReadOnly(): Database;
}

/** Whether an open store holds a table of this name. */
export function hasTable(db: Database, name: string): boolean {
  const row = db
    .query<
      { found: number },
      [string]
    >("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== null;
}

export function privateSqliteFile(
  stateDir: string,
  fileName: string,
  schema: string
): PrivateSqliteFile {
  const path = join(stateDir, fileName);
  return {
    async exists() {
      try {
        const stat = await fsp.lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("store is not a file");
        if ((stat.mode & 0o077) !== 0) throw new Error("store is not private");
        const uid = process.getuid?.();
        if (uid !== undefined && stat.uid !== uid) throw new Error("store is not owned");
        return true;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return false;
        throw error;
      }
    },

    async prepare() {
      await fsp.mkdir(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      const dir = await fsp.lstat(stateDir);
      if (!dir.isDirectory() || dir.isSymbolicLink()) {
        throw new Error("state dir is not a directory");
      }
      const handle = await fsp.open(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
        PRIVATE_FILE_MODE
      );
      try {
        if (!(await handle.stat()).isFile()) throw new Error("store is not a regular file");
        await handle.chmod(PRIVATE_FILE_MODE);
      } finally {
        await handle.close();
      }
    },

    open() {
      const db = new Database(path, { readwrite: true, create: false });
      try {
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
        db.exec(schema);
        return db;
      } catch (error) {
        db.close(false);
        throw error;
      }
    },

    openReadOnly() {
      const db = new Database(path, { readonly: true });
      try {
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
        return db;
      } catch (error) {
        db.close(false);
        throw error;
      }
    },
  };
}
