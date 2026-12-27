/**
 * Credential lifecycle orchestrator (mt#1426).
 *
 * Composes validate -> store -> test for a single provider invocation.
 *
 * The stored secret lands in `~/.config/minsky/config.yaml` via ConfigWriter.
 * Operational metadata (`lastValidatedAt`) lives in a sibling
 * `~/.config/minsky/credentials-meta.json` rather than in config.yaml — the
 * config schemas are `strictObject` and adding per-provider metadata fields
 * would propagate contract changes through every config consumer (Gate h).
 * A sibling file keeps that boundary clean.
 *
 * The metadata file is JSON-line-per-provider, plain text, mode 600.
 */
import { existsSync, readFileSync, statSync, chmodSync } from "fs";
import { writeFile, mkdir, readdir } from "fs/promises";
import { join } from "path";
import { createConfigWriter } from "../configuration/config-writer";
import { getUserConfigDir } from "../configuration/sources/user";
import { getCredentialProvider, listCredentialProviders } from "./providers";
import { listSchemaDerivedCredentials, mergeCredentialListings } from "./schema-derived";
import type { CredentialCheckResult, CredentialProvider } from "./types";
import { clearInvalidation, notifyCredentialInvalidated } from "./invalidations";

/**
 * Where operational metadata for credentials lives. Co-located with
 * `config.yaml` under the same `getUserConfigDir()` resolution so HOME /
 * XDG_CONFIG_HOME overrides apply consistently across the credential
 * subsystem and the rest of Minsky's config layer.
 */
function credentialsMetaPath(): string {
  return join(getUserConfigDir(), "credentials-meta.json");
}

interface CredentialMeta {
  /** Provider id (e.g., "supabase"). */
  provider: string;
  /** ISO-8601 timestamp of the most recent successful validate or test. */
  lastValidatedAt: string;
  /** Detail line from the most recent successful check (display only — no secrets). */
  lastValidationDetail?: string;
  /**
   * Short state form of the most recent successful check, for a status column
   * (display only — no secrets). See `CredentialCheckResult.status`.
   *
   * Absent on every row written before mt#5031, and absent for a provider that
   * supplies no `status`. Both are handled the same way and neither is a
   * migration: the render site derives a state from `configured` /
   * `lastValidatedAt` when this is missing. Nothing rewrites existing rows —
   * the next successful check fills this in on its own.
   */
  lastValidationStatus?: string;
}

type MetaFile = { credentials: CredentialMeta[] };

async function readMetaFile(): Promise<MetaFile> {
  const path = credentialsMetaPath();
  if (!existsSync(path)) return { credentials: [] };
  try {
    const content = readFileSync(path, "utf8") as string;
    const parsed: unknown = JSON.parse(content);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { credentials?: unknown }).credentials)
    ) {
      return parsed as MetaFile;
    }
  } catch {
    // Corrupt or unreadable — treat as empty; the next write replaces it.
  }
  return { credentials: [] };
}

async function writeMetaFile(meta: MetaFile): Promise<void> {
  const path = credentialsMetaPath();
  const dir = getUserConfigDir();
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path, JSON.stringify(meta, null, 2));
  // Mode 600 — the file doesn't contain secrets, but it pairs with config.yaml
  // (which DOES contain secrets) and they should share the same posture.
  try {
    chmodSync(path, 0o600);
  } catch {
    // chmod is best-effort; Windows lacks POSIX modes.
  }
}

async function upsertMeta(entry: CredentialMeta): Promise<void> {
  const file = await readMetaFile();
  const idx = file.credentials.findIndex((c) => c.provider === entry.provider);
  if (idx >= 0) {
    file.credentials[idx] = entry;
  } else {
    file.credentials.push(entry);
  }
  await writeMetaFile(file);
}

async function removeMeta(provider: string): Promise<void> {
  const file = await readMetaFile();
  file.credentials = file.credentials.filter((c) => c.provider !== provider);
  await writeMetaFile(file);
}

/** Result of `addCredential` — never includes the token value. */
export interface AddCredentialResult {
  provider: string;
  validate: CredentialCheckResult;
  /** Present when validate succeeded and the token was persisted. */
  stored?: { configFilePath: string };
  /** Present when stored. */
  test?: CredentialCheckResult;
  /**
   * The backup of the config file that holds the key this add replaced. Absent
   * when there was no key, when it was the same one, and for a provider with its
   * own storage.
   */
  previousKeyBackup?: string;
  /** The other backups of the config file, which can hold the replaced key too. */
  olderBackupFiles?: string[];
}

/**
 * Run the full add lifecycle for one provider.
 *
 * 1. validate(token) — abort if !ok.
 * 2. ConfigWriter.setConfigValue(configPath, token) — persist atomically with backup.
 * 3. test(token) — record outcome in metadata. scopeGap is NOT a failure: the token
 *    is stored, the caller surfaces the gap to the operator.
 */
export async function addCredential(
  providerId: string,
  token: string
): Promise<AddCredentialResult> {
  const provider = getCredentialProvider(providerId);
  if (!provider) {
    throw new Error(
      `Unknown credential provider: ${providerId}. Known providers: ${listCredentialProviders()
        .map((p) => p.id)
        .join(", ")}`
    );
  }

  const validate = await provider.validate(token);
  if (!validate.ok) {
    return { provider: provider.id, validate };
  }

  let storedPath: string;
  let previousKeyBackup: string | undefined;
  let olderBackupFiles: string[] = [];
  if (provider.store) {
    // Provider-owned persistence (mt#2419) — e.g. Telegram's token lives in
    // the Pulumi stack config, not the local config.yaml. The returned
    // location is display-only.
    const stored = await provider.store(token);
    storedPath = stored.location;
  } else {
    const writer = createConfigWriter({ createBackup: true, format: "yaml", validate: true });
    const writeResult = await writer.setConfigValue(provider.configPath, token);
    if (!writeResult.success) {
      throw new Error(`Failed to persist credential: ${writeResult.error}`);
    }
    await ensureConfigMode600(writeResult.filePath);
    storedPath = writeResult.filePath;
    const previous = writeResult.previousValue;
    if (typeof previous === "string" && previous !== "" && previous !== token) {
      previousKeyBackup = writeResult.backupPath;
      olderBackupFiles = (await configBackupFiles()).filter((file) => file !== previousKeyBackup);
    }
  }

  const test = await provider.test(token);
  if (test.ok || test.scopeGap) {
    await upsertMeta({
      provider: provider.id,
      lastValidatedAt: new Date().toISOString(),
      lastValidationDetail: test.detail,
      lastValidationStatus: test.status,
    });
    // Successful re-add clears any prior invalidation for this provider.
    await clearInvalidation(provider.id);
  }

  return {
    provider: provider.id,
    validate,
    stored: { configFilePath: storedPath },
    test,
    ...(previousKeyBackup && { previousKeyBackup }),
    ...(olderBackupFiles.length > 0 && { olderBackupFiles }),
  };
}

/**
 * Where a listing entry came from (mt#3569).
 *
 * - `provider` — a registered {@link CredentialProvider}. Fully manageable:
 *   `credentials add` / `remove` / `recheck` all work.
 * - `schema` — derived from the configuration schema because a credential-bearing
 *   config path exists, with no provider module behind it. **Presence-only.** There
 *   is nothing to validate against and nothing to add or remove through this flow,
 *   so callers MUST NOT offer those actions on these rows.
 *
 * The distinction exists because the listing previously reported only the first
 * kind while reading as an exhaustive answer to "what credentials exist?" — an
 * agent took `openai`'s absence as proof no OpenAI key was configured (twice), once
 * escalating a request to move a production credential on that false premise.
 */
export type CredentialListingSource = "provider" | "schema";

/** Listing entry for `listCredentials` — never includes the token value. */
export interface CredentialListing {
  provider: string;
  displayName: string;
  configPath: string;
  /** True when a value is present at configPath in config.yaml. */
  configured: boolean;
  /**
   * Whether this entry is manageable or presence-only. See
   * {@link CredentialListingSource}. Absent-as-`"provider"` is NOT assumed —
   * every entry carries it explicitly so no consumer has to infer manageability.
   */
  source: CredentialListingSource;
  /** ISO-8601 timestamp of the most recent successful validate; undefined if never. */
  lastValidatedAt?: string;
  /**
   * Last successful-check detail line — the full sentence. Suitable for a
   * tooltip or a transient surface; NOT for a status column, where it is
   * truncated and reads as an event (mt#5031). Use `lastValidationStatus`
   * there, or derive one.
   */
  lastValidationDetail?: string;
  /** Last successful-check state line, sized for a status column. */
  lastValidationStatus?: string;
}

/**
 * Return one listing per known provider. `configured` reflects ONLY the
 * user-level config.yaml (the file this subsystem writes to) — env-var-only
 * credentials are out of scope for the "managed via this flow" surface.
 *
 * `providers` is an injectable override of the registry, defaulting to the
 * real `listCredentialProviders()`. This exists so tests can substitute a
 * hermetic provider list (e.g. neutralizing telegram's real Pulumi-backed
 * `isConfigured()` subprocess probe) without `mock.module()` (banned —
 * `eslint-rules/no-global-module-mocks.js`) — dependency injection per the
 * project's own convention. No other caller needs to pass this; the default
 * preserves existing behavior exactly.
 */
export async function listCredentials(
  providers: readonly CredentialProvider[] = listCredentialProviders()
): Promise<CredentialListing[]> {
  const meta = await readMetaFile();
  const userConfig = await readUserConfigFile();
  const fromProviders = await Promise.all(
    providers.map(async (provider) => {
      const metaEntry = meta.credentials.find((c) => c.provider === provider.id);
      // Providers with provider-owned storage (mt#2419) report configured-ness
      // themselves; the config.yaml check is the default-path fallback.
      const configured = provider.isConfigured
        ? await provider.isConfigured().catch(() => false)
        : provider.resolveStored
          ? provider.resolveStored(userConfig) !== null
          : hasNestedValue(userConfig, provider.configPath);
      return {
        provider: provider.id,
        displayName: provider.displayName,
        configPath: provider.configPath,
        configured,
        source: "provider" as const,
        lastValidatedAt: metaEntry?.lastValidatedAt,
        lastValidationDetail: metaEntry?.lastValidationDetail,
        lastValidationStatus: metaEntry?.lastValidationStatus,
      };
    })
  );

  // mt#3569: the second half of the listing — credential-bearing config paths with
  // no provider module behind them. The merge rule lives in `mergeCredentialListings`.
  return mergeCredentialListings(fromProviders, listSchemaDerivedCredentials(userConfig));
}

async function readUserConfigFile(): Promise<Record<string, unknown>> {
  const { getUserConfigDir, userConfigFiles } = await import("../configuration/sources/user");
  const { parse } = await import("yaml");
  const dir = getUserConfigDir();
  for (const file of userConfigFiles) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    try {
      const content = readFileSync(path, "utf8") as string;
      const ext = path.split(".").pop()?.toLowerCase();
      if (ext === "json") {
        return JSON.parse(content) as Record<string, unknown>;
      }
      return (parse(content) as Record<string, unknown>) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

function hasNestedValue(obj: Record<string, unknown>, path: string): boolean {
  const parts = path.split(".");
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || typeof current !== "object") return false;
    const record = current as Record<string, unknown>;
    if (!(part in record)) return false;
    current = record[part];
  }
  return current !== undefined && current !== null && current !== "";
}

/** What `removeCredential` did. */
export interface RemoveCredentialResult {
  removed: boolean;
  /** Settings besides `configPath` that supplied the key and were unset. */
  alsoUnset?: string[];
  /** Settings that are set, that nothing reads, and that were left as they are. */
  leftSet?: string[];
  /**
   * Backups of the config file, which hold earlier versions of it and so can
   * still hold what was just unset. Reported, not deleted: the newest one is the
   * way back from a bad write, and the user may rely on any of them.
   */
  backupFiles?: string[];
}

/** Every `<config file>.backup*` the config writer has left in the config folder. */
async function configBackupFiles(): Promise<string[]> {
  const { userConfigFiles } = await import("../configuration/sources/user");
  const dir = getUserConfigDir();
  if (!existsSync(dir)) return [];
  const names = await readdir(dir);
  return names
    .filter((name) => userConfigFiles.some((file) => name.startsWith(`${file}.backup`)))
    .sort()
    .map((name) => join(dir, name));
}

/**
 * Remove a credential: unset the stored value, every other setting that supplies
 * the same key (a key file left configured would keep it in use), and its
 * metadata entry. A key file itself is never touched.
 */
export async function removeCredential(providerId: string): Promise<RemoveCredentialResult> {
  const provider = getCredentialProvider(providerId);
  if (!provider) {
    throw new Error(`Unknown credential provider: ${providerId}`);
  }
  let removed: boolean;
  const alsoUnset: string[] = [];
  let unsetFromConfig = false;
  if (provider.remove) {
    // Provider-owned storage (mt#2419, PR #1672 R1): delegate removal.
    removed = (await provider.remove()).removed;
  } else {
    const writer = createConfigWriter({ createBackup: true, format: "yaml", validate: true });
    const main = await writer.unsetConfigValue(provider.configPath);
    removed = main.success;
    unsetFromConfig = main.previousValue !== undefined;
    for (const setting of provider.otherKeySettings ?? []) {
      const result = await writer.unsetConfigValue(setting);
      if (!result.success) removed = false;
      else if (result.previousValue !== undefined) alsoUnset.push(setting);
    }
    unsetFromConfig ||= alsoUnset.length > 0;
  }
  await removeMeta(provider.id);
  // Clear any pending invalidation — the credential no longer exists.
  await clearInvalidation(provider.id);
  const userConfig = await readUserConfigFile();
  const leftSet = (provider.unreadKeySettings ?? []).filter((setting) =>
    hasNestedValue(userConfig, setting)
  );
  const backupFiles = unsetFromConfig ? await configBackupFiles() : [];
  return {
    removed,
    ...(alsoUnset.length > 0 && { alsoUnset }),
    ...(leftSet.length > 0 && { leftSet }),
    ...(backupFiles.length > 0 && { backupFiles }),
  };
}

/** Outcome of `recheckCredential` — never includes the token. */
export interface RecheckResult {
  provider: string;
  /** True if a credential was found in config.yaml. */
  configured: boolean;
  /** Test outcome — present when configured. */
  test?: CredentialCheckResult;
  /** True when the recheck observed a 401 and emitted an invalidation. */
  invalidated?: boolean;
}

/**
 * Re-run the smoke test on a stored credential to detect 401-since-store.
 * On 401 → calls notifyCredentialInvalidated and the next CLI consumer
 * sees a stderr notice (via consumeInvalidationNotice).
 * On success → updates lastValidatedAt and clears any prior invalidation.
 */
export async function recheckCredential(
  providerId: string,
  lookup: typeof getCredentialProvider = getCredentialProvider
): Promise<RecheckResult> {
  const provider = lookup(providerId);
  if (!provider) {
    throw new Error(`Unknown credential provider: ${providerId}`);
  }
  // Provider-owned storage (mt#2419, PR #1672 R1): read from the provider's
  // store when it owns persistence; config.yaml is the default path.
  const token = provider.read
    ? await provider.read().catch(() => null)
    : provider.resolveStored
      ? provider.resolveStored(await readUserConfigFile())
      : await readStoredToken(provider.configPath);
  if (!token) {
    return { provider: provider.id, configured: false };
  }
  const test = await provider.test(token);
  if (test.unauthorized) {
    await notifyCredentialInvalidated(provider.id, test.detail);
    return { provider: provider.id, configured: true, test, invalidated: true };
  }
  if (test.ok || test.scopeGap) {
    await upsertMeta({
      provider: provider.id,
      lastValidatedAt: new Date().toISOString(),
      lastValidationDetail: test.detail,
      lastValidationStatus: test.status,
    });
    await clearInvalidation(provider.id);
  }
  return { provider: provider.id, configured: true, test };
}

/** Recheck every configured credential. */
export async function recheckAllCredentials(): Promise<RecheckResult[]> {
  const providers = listCredentialProviders();
  const results: RecheckResult[] = [];
  for (const provider of providers) {
    results.push(await recheckCredential(provider.id));
  }
  return results;
}

async function readStoredToken(configPath: string): Promise<string | null> {
  const userConfig = await readUserConfigFile();
  const parts = configPath.split(".");
  let current: unknown = userConfig;
  for (const part of parts) {
    if (current === null || typeof current !== "object") return null;
    const record = current as Record<string, unknown>;
    if (!(part in record)) return null;
    current = record[part];
  }
  return typeof current === "string" && current.length > 0 ? current : null;
}

async function ensureConfigMode600(filePath: string): Promise<void> {
  try {
    const stat = statSync(filePath);

    const currentMode = stat.mode & 0o777;
    if (currentMode !== 0o600) {
      chmodSync(filePath, 0o600);
    }
  } catch {
    // best-effort
  }
}
