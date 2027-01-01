/**
 * Which server entries in a client's settings are Minsky's, and what a
 * registration may do to them (mt#5163). Pure: no file system, no file format.
 *
 * The one rule everything here serves: nothing but Minsky's own entry may
 * change.
 */

/** The name every client's entry is registered under. */
export const MINSKY_ENTRY_NAME = "minsky";

/** The name earlier versions registered under. Recognized so it can be replaced. */
export const LEGACY_ENTRY_NAME = "minsky-server";

/**
 * Default local-daemon MCP endpoint a `mcp shim` entry connects to.
 *
 * Matches `DEFAULT_DAEMON_URL` in `src/mcp/shim/main.ts` — duplicated because
 * `packages/domain` does not depend on `src/`.
 */
export const DEFAULT_LOCAL_DAEMON_MCP_URL = "http://127.0.0.1:48765/mcp";

export type ServerEntry = Record<string, unknown>;

/**
 * What a registration did:
 * - `added`: there was no Minsky entry and one was written.
 * - `replaced`: the `minsky` entry was rewritten.
 * - `renamed`: a `minsky-server` entry was replaced by `minsky`.
 * - `already-registered`: nothing was written.
 * - `left-alone`: nothing was written because the name is taken by something else.
 */
export type RegistrationOutcome =
  | "added"
  | "replaced"
  | "renamed"
  | "already-registered"
  | "left-alone";

export interface RegistrationPlan {
  outcome: RegistrationOutcome;
  /** The entry name the outcome is about. */
  name: string;
  /** The value to store under `minsky`; absent when nothing is to be written. */
  entry?: ServerEntry;
  /** Whether Minsky's own `minsky-server` entry is removed by the write. */
  removeLegacy: boolean;
  /** One sentence for the operator. */
  detail: string;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArgs(entry: ServerEntry): string[] | undefined {
  const args = entry["args"];
  return Array.isArray(args) && args.every((a) => typeof a === "string")
    ? (args as string[])
    : undefined;
}

/** `minsky`, or a path whose last part is `minsky`. */
function isMinskyCommand(command: unknown): boolean {
  return typeof command === "string" && command.split(/[\\/]/).pop() === MINSKY_ENTRY_NAME;
}

/**
 * Minsky's own entry: the `minsky` command running `mcp start` or `mcp shim`.
 * A remote URL or headers make it something else, whatever it is called.
 */
export function isOwnEntry(value: unknown): value is ServerEntry {
  if (!isPlainObject(value)) return false;
  if ("url" in value || "headers" in value || "http_headers" in value) return false;
  if (!isMinskyCommand(value["command"])) return false;
  const args = stringArgs(value);
  return args?.[0] === "mcp" && (args[1] === "start" || args[1] === "shim");
}

function normalizeUrl(url: string): string {
  return url.replace("//localhost:", "//127.0.0.1:").replace(/\/+$/, "");
}

/** Whether this entry starts a shim against the default local daemon. */
export function startsLocalDaemonShim(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const args = stringArgs(value);
  if (!args) return false;
  const at = args.findIndex((a, i) => a === "mcp" && args[i + 1] === "shim");
  if (at < 0) return false;
  const runsMinsky =
    isMinskyCommand(value["command"]) || args.slice(0, at).some((a) => /minsky|cli-entry/i.test(a));
  if (!runsMinsky) return false;

  const env = isPlainObject(value["env"]) ? value["env"] : {};
  const flag = args.indexOf("--url");
  // The shim reads the environment variable first, then `--url` (`parseArgs`).
  const url =
    env["MINSKY_SHIM_DAEMON_URL"] ??
    (flag >= 0 ? args[flag + 1] : undefined) ??
    DEFAULT_LOCAL_DAEMON_MCP_URL;
  return (
    typeof url === "string" && normalizeUrl(url) === normalizeUrl(DEFAULT_LOCAL_DAEMON_MCP_URL)
  );
}

export function isDisabled(value: unknown): boolean {
  return isPlainObject(value) && (value["disabled"] === true || value["enabled"] === false);
}

function sameArgs(a: ServerEntry, b: ServerEntry): boolean {
  return JSON.stringify(a["args"]) === JSON.stringify(b["args"]);
}

/**
 * The entry to write. An existing entry of Minsky's keeps everything but its
 * arguments: its command (often an absolute path, which GUI clients need), its
 * `env`, and any setting the operator added. A shim entry that already points at
 * the local daemon keeps its arguments too.
 */
function composeEntry(
  base: ServerEntry | undefined,
  legacy: ServerEntry | undefined,
  desired: ServerEntry
): ServerEntry {
  if (!base) return desired;
  const env = {
    ...(isPlainObject(legacy?.["env"]) ? legacy["env"] : {}),
    ...(isPlainObject(base["env"]) ? base["env"] : {}),
  };
  return {
    ...base,
    args: startsLocalDaemonShim(base) ? base["args"] : desired["args"],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

/** Decide what registering `desired` does to the servers a client already has. */
export function planRegistration(
  servers: Record<string, unknown>,
  desired: ServerEntry,
  overwrite: boolean
): RegistrationPlan {
  const current = Object.hasOwn(servers, MINSKY_ENTRY_NAME)
    ? servers[MINSKY_ENTRY_NAME]
    : undefined;
  const legacyValue = Object.hasOwn(servers, LEGACY_ENTRY_NAME)
    ? servers[LEGACY_ENTRY_NAME]
    : undefined;
  const ownCurrent = isOwnEntry(current) ? current : undefined;
  const legacy = isOwnEntry(legacyValue) ? legacyValue : undefined;
  const foreignCurrent = current !== undefined && !ownCurrent;

  const foreignLegacyNote =
    legacyValue !== undefined && !legacy
      ? ` The "${LEGACY_ENTRY_NAME}" entry is not Minsky's own and was left as it is.`
      : "";

  if (ownCurrent && (sameArgs(ownCurrent, desired) || startsLocalDaemonShim(ownCurrent))) {
    if (!legacy) {
      return {
        outcome: "already-registered",
        name: MINSKY_ENTRY_NAME,
        removeLegacy: false,
        detail: `already registered as "${MINSKY_ENTRY_NAME}"; nothing was written.${foreignLegacyNote}`,
      };
    }
    const env = {
      ...(isPlainObject(legacy["env"]) ? legacy["env"] : {}),
      ...(isPlainObject(ownCurrent["env"]) ? ownCurrent["env"] : {}),
    };
    return {
      outcome: "renamed",
      name: MINSKY_ENTRY_NAME,
      entry: { ...ownCurrent, ...(Object.keys(env).length > 0 ? { env } : {}) },
      removeLegacy: true,
      detail: `already registered as "${MINSKY_ENTRY_NAME}"; removed the duplicate "${LEGACY_ENTRY_NAME}" entry.`,
    };
  }

  const equivalent = Object.entries(servers).find(
    ([name, value]) =>
      name !== MINSKY_ENTRY_NAME &&
      name !== LEGACY_ENTRY_NAME &&
      !isDisabled(value) &&
      startsLocalDaemonShim(value)
  );
  if (equivalent) {
    const [name] = equivalent;
    const stillThere = legacy ? ` The "${LEGACY_ENTRY_NAME}" entry was not changed.` : "";
    return {
      outcome: "already-registered",
      name,
      removeLegacy: false,
      detail: `already registered as "${name}"; nothing was written.${stillThere}`,
    };
  }

  if (foreignCurrent && !overwrite) {
    const state = legacy
      ? `Minsky is still registered as "${LEGACY_ENTRY_NAME}".`
      : "Minsky was NOT registered.";
    return {
      outcome: "left-alone",
      name: MINSKY_ENTRY_NAME,
      removeLegacy: false,
      detail:
        `an entry named "${MINSKY_ENTRY_NAME}" exists that is not Minsky's own, so it was left ` +
        `alone. ${state} Rename that entry, or re-run with --overwrite to replace it.`,
    };
  }

  const entry = composeEntry(ownCurrent ?? legacy, legacy, desired);
  const removeLegacy = legacy !== undefined;
  if (current !== undefined) {
    const also = removeLegacy ? ` and removed "${LEGACY_ENTRY_NAME}"` : "";
    return {
      outcome: "replaced",
      name: MINSKY_ENTRY_NAME,
      entry,
      removeLegacy,
      detail: `replaced the "${MINSKY_ENTRY_NAME}" entry${also}.${foreignLegacyNote}`,
    };
  }
  if (removeLegacy) {
    return {
      outcome: "renamed",
      name: MINSKY_ENTRY_NAME,
      entry,
      removeLegacy,
      detail: `renamed the "${LEGACY_ENTRY_NAME}" entry to "${MINSKY_ENTRY_NAME}".`,
    };
  }
  return {
    outcome: "added",
    name: MINSKY_ENTRY_NAME,
    entry,
    removeLegacy,
    detail: `added the "${MINSKY_ENTRY_NAME}" entry.${foreignLegacyNote}`,
  };
}
