import { REVIEWER_CALLTIME_ENV_VAR_NAMES } from "./config";
import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fstatSync,
  readFileSync,
  writeFileSync,
  fsyncSync,
  unlinkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  createFileTokenStore,
  subscriptionTokenFilePath,
  type LinkRegistration,
  type SubscriptionTokenState,
} from "./openai-subscription-auth";

import { validRegistration } from "./subscription-authorization";

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const INVALID_GRANT = "Reviewer requires an enrolled ChatGPT plan";
type Environment = Record<string, string | undefined>;

/** Off, or between two plans. The second reviewer must not run on a metered key. */
function routesOnPlans(env: Environment): boolean {
  const byAuthor = env[REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR];
  return (
    byAuthor === "false" || (byAuthor === "true" && env.REVIEWER_ANTHROPIC_AUTH === "subscription")
  );
}

export function exclusiveSubscription(env: Environment): boolean {
  const flag = env.REVIEWER_EXCLUSIVE_SUBSCRIPTION;
  if (flag === undefined || flag === "false") return false;
  if (
    flag !== "true" ||
    env.XDG_CONFIG_HOME !== "/state" ||
    env.REVIEWER_PROVIDER !== "openai" ||
    env.REVIEWER_OPENAI_AUTH !== "subscription" ||
    !routesOnPlans(env) ||
    env.OPENAI_API_KEY ||
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_AUTH_TOKEN ||
    env.GOOGLE_AI_API_KEY ||
    env.GOOGLE_GENERATIVE_AI_API_KEY ||
    env.GEMINI_API_KEY ||
    env.XAI_API_KEY ||
    env.CURSOR_API_KEY
  ) {
    throw new Error("Invalid exclusive Reviewer subscription configuration");
  }
  return true;
}

export function requireGrant(grant: SubscriptionTokenState | null): SubscriptionTokenState {
  if (
    !grant ||
    grant.revocationOnly ||
    typeof grant.scope !== "string" ||
    !grant.scope.split(" ").includes("chatgpt.tokens.use.direct") ||
    grant.clientId === "dynamic_agent_client" ||
    !Number.isFinite(grant.expiresAtMs) ||
    ![grant.clientId, grant.hostId, grant.accessToken, grant.refreshToken].every(
      (value) => typeof value === "string" && value.trim() !== ""
    )
  )
    throw new Error(INVALID_GRANT);
  return grant;
}

export function assertPrivateEntry(
  entry: { mode: number; uid: number; nlink: number },
  uid: number,
  kind: "file" | "directory"
): void {
  const file = kind === "file";
  const type = file ? constants.S_IFREG : constants.S_IFDIR;
  if (
    entry.uid !== uid ||
    (entry.mode & constants.S_IFMT) !== type ||
    (entry.mode & 0o7777) !== (file ? PRIVATE_FILE : PRIVATE_DIR) ||
    (file && entry.nlink !== 1)
  )
    throw new Error("Unsafe subscription storage");
}

// Keep a strong reference through drain and exit. Opening and closing the same
// inode again in this process could release the SQLite POSIX record lock.
let owner: Database | undefined;

// The owner lock serializes all participating writers. An interrupted atomic
// rename leaves at most one newer file. Anything ambiguous needs offline repair.
export function recoverPending(
  files: readonly string[],
  previous: () => SubscriptionTokenState | null,
  pending: (name: string) => SubscriptionTokenState | null,
  promote: (name: string) => void,
  fenced = false
): void {
  if (fenced) throw Error("Incomplete subscription publication");
  if (!files.length) return;
  const [name] = files;
  if (!name || files.length !== 1) throw Error(INVALID_GRANT);
  const next = revocableGrant(pending(name));
  const old = previous();
  if (old && (old.clientId !== next.clientId || old.hostId !== next.hostId))
    throw Error(INVALID_GRANT);
  promote(name);
}

export function publishEnrollment(
  grant: SubscriptionTokenState,
  files: {
    beginRenewal(): void;
    write(state: SubscriptionTokenState): void;
    commitEnrollment(): void;
  }
): void {
  files.beginRenewal();
  files.write(grant);
  files.commitEnrollment();
}

/** Legacy strict grants have neither copy. Never silently downgrade a linked grant. */
export function assertRegistration(state: SubscriptionTokenState, pin?: LinkRegistration) {
  const saved = state.registration;
  if (saved === undefined && pin === undefined) return;
  if (
    !validRegistration(pin) ||
    !validRegistration(saved) ||
    state.hostId !== pin.hostId ||
    state.clientId !== pin.clientId ||
    saved.issuer !== pin.issuer ||
    saved.subject !== pin.subject ||
    saved.hostId !== pin.hostId ||
    saved.clientId !== pin.clientId
  )
    throw Error(INVALID_GRANT);
}

function readRegistration(path: string, uid: number): LinkRegistration | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    const stat = fstatSync(fd);
    assertPrivateEntry(stat, uid, "file");
    if (stat.size > 4096) throw Error(INVALID_GRANT);
    const pin: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!validRegistration(pin)) throw Error(INVALID_GRANT);
    return pin;
  } finally {
    closeSync(fd);
  }
}

export function ownSubscription(env: Environment) {
  if (!exclusiveSubscription(env) || owner) throw new Error("Exclusive ownership required");
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error("Run Reviewer unprivileged");
  const path = subscriptionTokenFilePath(env, "/tmp");
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR });
  assertPrivateEntry(lstatSync(directory), uid, "directory");
  const lock = `${path}.owner.sqlite`;
  const fd = openSync(
    lock,
    constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR | constants.O_NONBLOCK,
    PRIVATE_FILE
  );
  try {
    assertPrivateEntry(fstatSync(fd), uid, "file");
  } finally {
    closeSync(fd);
  }
  const pinPath = join(directory, "reviewer-registration.json");
  let registration: LinkRegistration | undefined;
  function checkedRead(file: string) {
    const state = createFileTokenStore(file).read();
    if (state) assertRegistration(state, registration);
    return state;
  }
  const marker = `${path}.renewing`;
  const db = new Database(lock, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    registration = readRegistration(pinPath, uid);
    const fenced = !!lstatSync(marker, { throwIfNoEntry: false });
    const pending = readdirSync(directory)
      .filter((name) => /^reviewer-siwc\.json\.[0-9]+\.tmp$/.test(name))
      .map((name) => `${directory}/${name}`);
    for (const file of [path, ...pending]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) assertPrivateEntry(stat, uid, "file");
    }
    recoverPending(
      pending,
      () => checkedRead(path),
      checkedRead,
      (file) => renameSync(file, path),
      fenced
    );
  } catch {
    db.close(false);
    throw new Error("Cannot establish exclusive subscription storage");
  }
  owner = db;
  const store = createFileTokenStore(path);
  function syncAndClose(fd: number) {
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  function syncParent() {
    syncAndClose(openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY));
  }
  function beginRenewal() {
    syncAndClose(openSync(marker, "wx", PRIVATE_FILE));
    syncParent();
  }
  let enrollmentArmed = false;
  function beginEnrollment() {
    if (enrollmentArmed) return;
    beginRenewal();
    enrollmentArmed = true;
  }
  function syncRecord() {
    syncAndClose(openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW));
    syncParent();
  }
  function disable(state: SubscriptionTokenState) {
    store.write(state);
    syncRecord();
  }
  function remove() {
    unlinkSync(path);
    syncParent();
  }
  function commitEnrollment() {
    syncRecord();
    // No fallible work after unlink. If the directory replays the marker
    // after a power loss, startup safely requires offline disconnection.
    unlinkSync(marker);
  }
  function finishRenewal() {
    commitEnrollment();
    syncParent();
  }
  // Keep the registration after revocation. The durable exchange marker
  // fences a crash between publishing the pin and publishing the grant.
  function writeEnrollment(grant: SubscriptionTokenState) {
    const pin = grant.registration;
    assertRegistration(grant, registration ?? pin);
    if (pin && !registration) {
      const serialized = JSON.stringify(pin);
      if (Buffer.byteLength(serialized) > 4096) throw Error(INVALID_GRANT);
      writeFileSync(pinPath, serialized, { mode: PRIVATE_FILE, flag: "wx" });
      syncAndClose(openSync(pinPath, constants.O_RDONLY | constants.O_NOFOLLOW));
      syncParent();
      registration = pin;
    }
    store.write(grant);
  }
  return {
    path,
    registration,
    beginEnrollment,
    publish: (grant: SubscriptionTokenState) =>
      publishEnrollment(grant, {
        beginRenewal: beginEnrollment,
        write: writeEnrollment,
        commitEnrollment,
      }),
    disable,
    remove,
    store: {
      ...store,
      read: () => checkedRead(path),
      exclusivePlan: true,
      quarantine: store.write,
      beginRenewal,
      finishRenewal,
    },
  };
}

/** JSON parsers may include part of the credential in the parse error. */
export function requireStoredGrant(read: () => SubscriptionTokenState | null): void {
  try {
    requireGrant(read());
  } catch {
    throw new Error(INVALID_GRANT);
  }
}

export function revocableGrant(grant: SubscriptionTokenState | null): SubscriptionTokenState {
  if (!grant?.revocationOnly) return requireGrant(grant);
  if (
    grant.revocationOnly !== true ||
    grant.accessToken !== undefined ||
    ![grant.clientId, grant.hostId, grant.refreshToken, grant.previousRefreshToken].every(
      (value) => typeof value === "string" && value.trim()
    )
  )
    throw new Error(INVALID_GRANT);
  return grant;
}
