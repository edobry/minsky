/**
 * Folder -> project uuid, remembered for the writers that are asked about the
 * same folder over and over (mt#5954): hook events and chat ingest.
 *
 * Without it each call ran a blocking `git remote get-url origin` and a
 * `projects` query, and the Cockpit could do nothing else meanwhile.
 *
 * Only these two callers use it. Creating a task or starting a workspace calls
 * `resolveProjectIdentity` directly and keeps reading fresh values.
 *
 * ## How stale an answer can be
 * A changed `.minsky/config.yaml` or `origin` remote (or a changed `projects`
 * row) goes unnoticed for at most {@link CWD_PROJECT_TTL_MS}. Reading an entry
 * does not extend its life.
 *
 * ## Failures
 * A lookup that does not end in a project (no identity, no row, failed query)
 * is held for {@link CWD_PROJECT_RETRY_MS} only, then tried again. Both callers
 * treat null as "leave the stored project alone", never as "no project".
 */
import { resolveProjectIdentity, type ProjectIdentity } from "./identity";
import { resolveProjectScope } from "./scope-resolver";
import { isAllProjects, type ProjectScope } from "./scope";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";

/** Config files and remotes change days apart; five minutes is soon enough. */
export const CWD_PROJECT_TTL_MS = 5 * 60_000;
/** Long enough to spare a burst of events, short enough to recover unnoticed. */
export const CWD_PROJECT_RETRY_MS = 30_000;
/** About three times the ~300 workspaces that exist at one time. */
export const CWD_PROJECT_MAX_ENTRIES = 1000;

export interface CwdProjectCacheDeps {
  now?: () => number;
  resolveIdentity?: (repoPath: string) => ProjectIdentity;
  resolveScope?: (identity: ProjectIdentity, db: unknown, caller: string) => Promise<ProjectScope>;
  maxEntries?: number;
}

export interface CwdProjectCache {
  /** The project uuid of `cwd`, or null when it could not be resolved. Never rejects. */
  projectIdFor(cwd: string, db: object, caller: string): Promise<string | null>;
}

interface Entry {
  projectId: Promise<string | null>;
  expiresAtMs: number;
}

export function createCwdProjectCache(deps: CwdProjectCacheDeps = {}): CwdProjectCache {
  const now = deps.now ?? Date.now;
  const resolveIdentity =
    deps.resolveIdentity ?? ((repoPath: string) => resolveProjectIdentity({ repoPath }));
  const resolveScope = deps.resolveScope ?? resolveProjectScope;
  const maxEntries = deps.maxEntries ?? CWD_PROJECT_MAX_ENTRIES;
  // Per database handle: a uuid read from one database says nothing about another.
  const byDb = new WeakMap<object, Map<string, Entry>>();

  async function lookUp(cwd: string, db: object, caller: string): Promise<string | null> {
    try {
      const identity = resolveIdentity(cwd);
      if (identity.kind !== "resolved") return null;
      const scope = await resolveScope(identity, db, caller);
      return isAllProjects(scope) ? null : scope;
    } catch (err) {
      log.debug("[cwd-project-cache] lookup failed; will retry", {
        cwd,
        caller,
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  return {
    projectIdFor(cwd, db, caller) {
      let entries = byDb.get(db);
      if (!entries) {
        entries = new Map();
        byDb.set(db, entries);
      }

      const known = entries.get(cwd);
      // Re-inserted below, so the map stays ordered by last use.
      entries.delete(cwd);
      if (known && now() < known.expiresAtMs) {
        entries.set(cwd, known);
        return known.projectId;
      }

      // Stored before it settles, so a burst of events shares one lookup. The
      // short life also covers a lookup that never settles.
      const entry: Entry = {
        projectId: lookUp(cwd, db, caller),
        expiresAtMs: now() + CWD_PROJECT_RETRY_MS,
      };
      entries.set(cwd, entry);
      const oldest = entries.keys().next().value;
      if (entries.size > maxEntries && oldest !== undefined) entries.delete(oldest);

      return entry.projectId.then((projectId) => {
        if (projectId !== null) entry.expiresAtMs = now() + CWD_PROJECT_TTL_MS;
        return projectId;
      });
    },
  };
}

/** The one instance the production callers share. */
export const sharedCwdProjectCache = createCwdProjectCache();
