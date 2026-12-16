/**
 * Centralized path utilities for Minsky
 * All path resolution should go through these functions to ensure consistency
 */

import { join, resolve } from "path";
import { homedir } from "os";

/**
 * Get XDG State Home directory following XDG Base Directory Specification
 * @returns XDG_STATE_HOME or fallback to ~/.local/state
 */
export function getXdgStateHome(): string {
  return process.env.XDG_STATE_HOME || join(process.env.HOME || homedir(), ".local/state");
}

/**
 * Get XDG Config Home directory following XDG Base Directory Specification
 * @returns XDG_CONFIG_HOME or fallback to ~/.config
 */
export function getXdgConfigHome(): string {
  return process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config");
}

/**
 * Get Minsky's state directory (for databases, sessions, etc.)
 *
 * Keyed on `XDG_STATE_HOME` ONLY — deliberately, and mt#3965 confirmed it by
 * trying the other way. There are two state-dir families in this codebase: ~10
 * hand-rolled resolvers (`src/mcp/daemon-state.ts`, `src/cockpit/lifecycle.ts`,
 * `packages/domain/src/transcripts/credential-scrub-log.ts`, …) that read
 * `MINSKY_STATE_DIR` inline, and this shared function. Adding
 * `MINSKY_STATE_DIR` here as a higher-precedence tier looks like unification
 * and is not: seven test files (mt#3415 and siblings) isolate themselves by
 * overriding `XDG_STATE_HOME` around a temp dir, and a global
 * `MINSKY_STATE_DIR` would silently outrank every one of them — taking control
 * from the more specific override. Measured: 24 tests across those 7 files fail
 * that way.
 *
 * The isolation gap that motivated mt#3965 is therefore closed at the BACKSTOP
 * (`tests/setup.ts` now sets both variables) rather than here. Read that file's
 * comment for the incident: `bun test` had been writing into the operator's
 * live state directory through this function, and a fixture conversation id
 * reached the production `conversation-by-pid/` map and became a fabricated
 * edge in mt#3943's transition log.
 *
 * @returns Minsky state directory path
 */
export function getMinskyStateDir(): string {
  return join(getXdgStateHome(), "minsky");
}

/**
 * Minsky state directory with a `MINSKY_STATE_DIR` override on top.
 *
 * Precedence: `MINSKY_STATE_DIR`, else `XDG_STATE_HOME/minsky`, else
 * `~/.local/state/minsky`. This is the resolution the hook state stores
 * (grant stores, dispatch-intent store, dedup store, ...) use, so tests and
 * operators can redirect them with one variable.
 *
 * It is a SIBLING of {@link getMinskyStateDir}, not a replacement: that
 * function deliberately ignores `MINSKY_STATE_DIR` (see its doc comment for
 * why). Use this one only where the `MINSKY_STATE_DIR` override is the
 * established contract.
 *
 * The fallback depends on {@link getXdgStateHome} reading `process.env.HOME`
 * before `os.homedir()`: the hook copies this replaced did so inline, and
 * `paths-state-dir-override.test.ts` pins it.
 *
 * @returns Minsky state directory path, honoring `MINSKY_STATE_DIR`
 */
export function getMinskyStateDirWithOverride(): string {
  return process.env["MINSKY_STATE_DIR"] || getMinskyStateDir();
}

/**
 * Get Minsky's config directory (for user configuration)
 * @returns Minsky config directory path
 */
export function getMinskyConfigDir(): string {
  return join(getXdgConfigHome(), "minsky");
}

/**
 * Get session database directory
 * @returns Session database directory path
 */
export function getSessionDbDir(): string {
  return getMinskyStateDir();
}

/**
 * Get sessions workspace directory
 * @returns Sessions workspace directory path
 */
export function getSessionsDir(): string {
  return join(getMinskyStateDir(), "sessions");
}

/**
 * Get a specific session directory path
 * @param sessionId Session identifier
 * @returns Specific session directory path
 */
export function getSessionDir(sessionId: string): string {
  return join(getSessionsDir(), sessionId);
}

/**
 * Get global user config file path
 * @returns Global user config file path
 */
export function getGlobalUserConfigPath(): string {
  return join(getMinskyConfigDir(), "config.yaml");
}

/**
 * Get repository config file path
 * @param workingDir Working directory to search for .minsky/config.yaml
 * @returns Repository config file path
 */
export function getRepositoryConfigPath(workingDir: string): string {
  return join(workingDir, ".minsky", "config.yaml");
}

/**
 * Resolve a path that may contain ~ (home directory shorthand)
 * @param filePath Path that may start with ~/
 * @returns Resolved absolute path
 */
export function expandTilde(filePath: string): string {
  if (filePath.startsWith("~/")) {
    return join(process.env.HOME || homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Resolve a working directory path, defaulting to current working directory
 * @param workingDir Optional working directory
 * @returns Resolved working directory path
 */
export function resolveWorkingDir(workingDir?: string): string {
  return workingDir ? resolve(workingDir) : process.env.PWD || process.cwd();
}
