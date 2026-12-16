import { promises as fs } from "fs";

/**
 * Wraps `fs.readFile` in a swallow-and-return-null pattern. A file that
 * is deleted, rotated, or temporarily unreadable between discovery and read
 * yields `null` instead of throwing.
 */
export async function safeReadFile(path: string): Promise<string | null> {
  try {
    return String(await fs.readFile(path, "utf-8"));
  } catch {
    return null;
  }
}
