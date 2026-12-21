/**
 * Retained redemptions per subscription (mt#5579), so replaying an earlier, still-valid
 * evidence import cannot revive an offer already confirmed as spent.
 *
 * The ledger is keyed by the local account binding token, never the account identifier,
 * and holds only offer ids, expiries and confirmation instants. The file is private to
 * the owner. Raw usage history is untouched.
 */
import { constants, promises as fsp } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SpentOffer } from "./reset-offers";

export const RESET_LEDGER_FILE_NAME = "reset-ledger.json";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_BYTES = 256 * 1024;
const MAX_PER_BINDING = 200;

export interface ResetLedger {
  read(binding: string): Promise<readonly SpentOffer[]>;
  record(binding: string, spent: readonly SpentOffer[]): Promise<void>;
}

const spentSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/),
    expiresAt: z.number().int(),
    confirmedAt: z.number().int(),
  })
  .strict();
const fileSchema = z.record(z.string().regex(/^[0-9a-f]{16}$/), z.array(spentSchema));

async function load(path: string): Promise<z.infer<typeof fileSchema>> {
  let handle: Awaited<ReturnType<typeof fsp.open>>;
  try {
    handle = await fsp.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return {};
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("ledger is not a bounded file");
    const text = await handle.readFile("utf8");
    return fileSchema.parse(JSON.parse(text));
  } finally {
    await handle.close();
  }
}

/** File-backed ledger under an owner-only state directory. Throws when unreadable. */
export function createFileResetLedger(stateDir: string): ResetLedger {
  const path = join(stateDir, RESET_LEDGER_FILE_NAME);
  return {
    async read(binding) {
      return (await load(path))[binding] ?? [];
    },
    async record(binding, spent) {
      if (spent.length === 0) return;
      await fsp.mkdir(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      const all = await load(path);
      const merged = new Map((all[binding] ?? []).map((s) => [`${s.id}@${s.expiresAt}`, s]));
      for (const s of spent) merged.set(`${s.id}@${s.expiresAt}`, s);
      all[binding] = [...merged.values()].slice(-MAX_PER_BINDING);
      const temp = `${path}.${process.pid}.tmp`;
      await fsp.writeFile(temp, JSON.stringify(all), { mode: PRIVATE_FILE_MODE });
      await fsp.rename(temp, path);
    },
  };
}
