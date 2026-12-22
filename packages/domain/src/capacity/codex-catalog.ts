/**
 * The models the local Codex client currently offers (mt#5587).
 *
 * A hard-coded model list ranks a model the client no longer has and rejects one it added. The
 * client keeps its own list in `models_cache.json` under its home directory; this reads only the
 * model slugs from it.
 *
 * - **Safe path.** `<CODEX_HOME or ~/.codex>/models_cache.json`, absolute, no NUL, and a regular
 *   file: a symlink or anything else is refused before it is read.
 * - **Bounded.** A size cap and a model-count cap; a larger file is unknown, not truncated.
 * - **Allowlisted.** A model counts only when its entry is `visibility: "list"` and
 *   `supported_in_api: true`. Every slug must match the model-name shape the eligibility check
 *   accepts; one that does not makes the whole catalog unknown rather than silently dropped.
 * - **Slugs only.** No other catalog field leaves this module.
 * - **Missing is unknown.** Any failure, or a catalog with no usable model, returns null. The
 *   caller then treats the client as not assessed: it never falls back to an older list.
 *
 * It never writes and never calls the provider.
 */
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const CATALOG_MAX_BYTES = 4 * 1024 * 1024;
export const CATALOG_MAX_MODELS = 256;
const CATALOG_FILE = "models_cache.json";
// The shape eligibility accepts for a model name.
export const MODEL_SLUG = /^[a-z][a-z0-9.-]{0,31}$/;

export interface CatalogFs {
  readonly stat: (
    path: string
  ) => Promise<{ readonly isFile: boolean; readonly isSymlink: boolean; readonly size: number }>;
  readonly read: (path: string) => Promise<string>;
}

export const liveCatalogFs: CatalogFs = {
  stat: async (path) => {
    const s = await lstat(path);
    return { isFile: s.isFile(), isSymlink: s.isSymbolicLink(), size: s.size };
  },
  read: (path) => readFile(path, "utf8"),
};

/** The catalog path for this environment, or null when it cannot be a safe local path. */
export function codexCatalogPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string
): string | null {
  const configured = env.CODEX_HOME?.trim();
  const base = configured ? configured : join(home, ".codex");
  if (!isAbsolute(base) || base.includes(String.fromCharCode(0))) return null;
  return join(base, CATALOG_FILE);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Visible, available model slugs in file order, or null when the catalog cannot be trusted. */
export function modelsFromCatalog(text: string): readonly string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // intentional-swallow: an unparseable catalog is unknown; the parse message is not reported
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.models)) return null;
  if (parsed.models.length > CATALOG_MAX_MODELS) return null;
  const slugs: string[] = [];
  for (const entry of parsed.models) {
    if (!isRecord(entry)) return null;
    const { slug } = entry;
    if (typeof slug !== "string" || !MODEL_SLUG.test(slug)) return null;
    if (entry.visibility !== "list" || entry.supported_in_api !== true) continue;
    if (!slugs.includes(slug)) slugs.push(slug);
  }
  return slugs.length === 0 ? null : slugs;
}

export async function readCodexModels(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  fs: CatalogFs = liveCatalogFs
): Promise<readonly string[] | null> {
  const path = codexCatalogPath(env, home);
  if (path === null) return null;
  try {
    const info = await fs.stat(path);
    if (!info.isFile || info.isSymlink || info.size > CATALOG_MAX_BYTES) return null;
    return modelsFromCatalog(await fs.read(path));
  } catch {
    // intentional-swallow: errors can carry paths; a missing or unreadable catalog is unknown
    return null;
  }
}
