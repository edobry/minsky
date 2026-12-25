import { isExecuteFlagValue } from "./env";
import type { PersistedLoopState, PersistedState, StateFileIo } from "./loop-host";

export const REQUIRED_LOOP = "package-lifecycle";
const DIGEST = /^[0-9a-f]{64}$/;
const INVALID_STATE = "Invalid required Ops state";

export function requiredOpsDigest(env: Record<string, string | undefined>, dedicated: boolean) {
  const value = env.OPS_REQUIRED_STATE_SHA256;
  if (value === undefined) return undefined;
  if (!DIGEST.test(value) || env.OPS_EXCLUSIVE_STATE !== "true" || !dedicated) {
    throw new Error(
      "OPS_REQUIRED_STATE_SHA256 needs 64 lowercase hex digits, OPS_EXCLUSIVE_STATE=true and --local-daemon with a dedicated --state-file"
    );
  }
  if (isExecuteFlagValue(env.PACKAGE_LIFECYCLE_EXECUTE)) {
    throw new Error("OPS_REQUIRED_STATE_SHA256 only supports package-lifecycle in dry-run mode");
  }
  return value;
}

function digest(bytes: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function timestamp(value: unknown): value is string {
  // State written by Ops uses ISO instants. Date.parse alone accepts "1" as a date.
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

function decode(bytes: string | Uint8Array): string {
  return typeof bytes === "string"
    ? bytes
    : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** The two fields a record carries for a loop the database held up, read from a file. */
export function databaseMarks(
  failedForDatabase: unknown,
  databaseRetries: unknown
): Pick<PersistedLoopState, "failedForDatabase" | "databaseRetries"> {
  return {
    ...(failedForDatabase === true ? { failedForDatabase: true as const } : {}),
    ...(typeof databaseRetries === "number" &&
    Number.isSafeInteger(databaseRetries) &&
    databaseRetries > 0
      ? { databaseRetries }
      : {}),
  };
}

function parseProjection(bytes: string | Uint8Array, recovery: boolean): PersistedState {
  const data = JSON.parse(decode(bytes));
  const job = data?.[REQUIRED_LOOP];
  if (!job || typeof job !== "object" || Array.isArray(job) || Object.keys(data).length !== 1) {
    throw new Error(INVALID_STATE);
  }
  const {
    lastStartedAt,
    lastRunAt,
    lastErrorAt,
    startedByPid,
    failedForDatabase,
    databaseRetries,
  } = job;
  if (
    !timestamp(lastStartedAt) ||
    !timestamp(lastRunAt) ||
    (lastErrorAt !== null && !timestamp(lastErrorAt)) ||
    (startedByPid != null && (!Number.isSafeInteger(startedByPid) || startedByPid < 1))
  ) {
    throw new Error(INVALID_STATE);
  }
  const start = Date.parse(lastStartedAt);
  if (
    !recovery &&
    (Date.parse(lastRunAt) < start || (lastErrorAt !== null && Date.parse(lastErrorAt) >= start))
  ) {
    throw new Error("Required cold Ops transfer has no successful completion");
  }
  return {
    [REQUIRED_LOOP]: {
      lastStartedAt,
      lastRunAt,
      lastErrorAt,
      startedByPid: startedByPid ?? null,
      // Without these a loop the database held up would wait a whole interval after a restart.
      ...databaseMarks(failedForDatabase, databaseRetries),
    },
  };
}

/**
 * Only the exclusive writer in a private directory produces this receipt.
 * Transfer loops.json alone into a fresh directory. Never transfer the receipt.
 * It distinguishes a cold import from the owner's later interrupted writes.
 */
export function createRequiredState(
  path: string,
  initialDigest: string,
  read: StateFileIo["read"],
  replace: (path: string, text: string, beforeRename?: () => void) => void
) {
  const receipt = `${path}.handoff`;
  let current = initialDigest;
  let initialized = false;
  let failed = false;

  function readReceipt(): string | undefined {
    let text: string;
    try {
      text = decode(read(receipt));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !initialized) return undefined;
      throw error;
    }
    const hashes = text.split("\n");
    if (
      hashes.length > 2 ||
      !hashes.every((hash) => DIGEST.test(hash)) ||
      !hashes.includes(current)
    ) {
      throw new Error("Required Ops state does not match owner receipt");
    }
    return text;
  }

  function load(): PersistedState {
    if (failed) throw new Error(INVALID_STATE);
    failed = true;
    const bytes = read(path);
    if (digest(bytes) !== current) throw new Error("Required Ops state changed");
    const prior = readReceipt();
    const state = parseProjection(bytes, prior !== undefined);
    // Cold admission, or finish a publication interrupted on either side of rename.
    if (!initialized && prior !== current) replace(receipt, current);
    initialized = true;
    failed = false;
    return state;
  }

  function save(state: PersistedState) {
    // Recheck at the write boundary. A lost file must never become a fresh schedule.
    load();
    failed = true;
    const text = `${JSON.stringify(state, null, 2)}\n`;
    parseProjection(text, true);
    const next = digest(text);
    // If killed around the state rename, either complete file can be on disk.
    // The next launcher still has to hash exactly the bytes the owner reads.
    const prepared = `${current}\n${next}`;
    replace(receipt, prepared);
    replace(path, text, () => {
      // Both writes can take time. Verify the old destination after staging
      // the new bytes, immediately before the owner's synchronous rename.
      if (readReceipt() !== prepared || digest(read(path)) !== current) {
        throw new Error("Required Ops state changed during publication");
      }
    });
    replace(receipt, next);
    if (digest(read(path)) !== next) throw new Error("Required Ops publication lost");
    current = next;
    failed = false;
  }
  return { load, save };
}
