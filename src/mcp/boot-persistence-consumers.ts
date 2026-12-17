/**
 * The MCP daemon's boot-time persistence consumers, wired so each comes back
 * after a database outage at boot (mt#5325). `start-command.ts` supplies the
 * real builders; tests supply stand-ins and drive the same wiring.
 */

import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { OAuthIdentityProvider } from "@minsky/domain/oauth/types";
import { log } from "@minsky/shared/logger";
import type { MinskyMCPServer } from "./server";
import {
  type BootWiringState,
  livePersistence,
  wireOnPersistence,
} from "./boot-persistence-wiring";

type MemoryService = Parameters<MinskyMCPServer["setMemoryService"]>[0];
type WakeArgs = Parameters<MinskyMCPServer["setWakeService"]>;

/** The server setters the boot consumers install into. */
export type BootConsumerServer = Pick<
  MinskyMCPServer,
  "setMemoryService" | "setWakeService" | "setInstructionsBundle"
>;

/**
 * Holder for the HTTP server's OAuth provider. Route handlers read `current`
 * per request, so a provider built after boot takes effect without a restart.
 */
export interface OAuthProviderRef {
  current: OAuthIdentityProvider | undefined;
}

/**
 * Where the instructions bundle lands. It is composed BEFORE the server
 * exists, so the stdio server gets it at construction. A bundle composed later
 * (after a recovery) is installed into `server` once {@link attachBundleServer}
 * has supplied it, or held in `bundle` until then.
 */
export interface InstructionsBundleHolder {
  bundle?: string;
  server?: Pick<BootConsumerServer, "setInstructionsBundle">;
}

/** Compose the instructions bundle now, and again on recovery until one is produced. */
export function wireInstructionsBundle(
  container: AppContainerInterface,
  compose: () => Promise<string | null | undefined>,
  holder: InstructionsBundleHolder
): Promise<BootWiringState> {
  return wireOnPersistence(container, "instructions-bundle", async () => {
    const bundle = await compose();
    if (!bundle) return false;
    holder.bundle = bundle;
    holder.server?.setInstructionsBundle(bundle);
    log.debug("[mt#1625] Instructions bundle composed", { bundleChars: bundle.length });
    return true;
  });
}

/**
 * Give the holder its server. A bundle composed between the server's
 * construction and this call would otherwise reach neither, so it is
 * installed here.
 */
export function attachBundleServer(
  holder: InstructionsBundleHolder,
  server: Pick<BootConsumerServer, "setInstructionsBundle">
): void {
  holder.server = server;
  if (holder.bundle) server.setInstructionsBundle(holder.bundle);
}

/** Wire memory enrichment into `server`, retrying on recovery. */
export function wireMemoryEnrichment(
  container: AppContainerInterface,
  server: Pick<BootConsumerServer, "setMemoryService">,
  build: () => Promise<MemoryService | null>
): Promise<BootWiringState> {
  return wireOnPersistence(container, "memory-enrichment", async () => {
    const memoryService = await build();
    if (!memoryService) return false;
    server.setMemoryService(memoryService);
    log.debug("[mt#1588] Memory enrichment middleware wired (opt-in)");
    return true;
  });
}

/** Wire the wake-enrichment bridge into `server`, retrying on recovery. */
export function wireWakeBridge(
  container: AppContainerInterface,
  server: Pick<BootConsumerServer, "setWakeService">,
  build: () => Promise<{ service: WakeArgs[0]; resolver: WakeArgs[1] } | null>
): Promise<BootWiringState> {
  return wireOnPersistence(container, "wake-bridge", async () => {
    const wired = await build();
    if (!wired) return false;
    server.setWakeService(wired.service, wired.resolver);
    log.debug("[mt#1661] Wake-enrichment middleware wired");
    return true;
  });
}

/** Fill `ref` with the OAuth provider, retrying on recovery. */
export function wireOAuthProvider(
  container: AppContainerInterface,
  ref: OAuthProviderRef,
  build: () => Promise<OAuthIdentityProvider | undefined>
): Promise<BootWiringState> {
  return wireOnPersistence(container, "oauth-provider", async () => {
    const provider = await build();
    if (!provider) return false;
    ref.current = provider;
    log.debug("[mt#1664] OAuth provider wired for HTTP DCR + discovery endpoints");
    return true;
  });
}

/** Holds the knowledge sync scheduler for shutdown; `closed` is set when shutdown begins. */
export interface SchedulerHolder<S extends { stop(): Promise<void> }> {
  current: S | null;
  closed: boolean;
}

/**
 * Start the knowledge sync scheduler once persistence is live. Built against
 * the degraded provider it would keep in-memory fallback storage for the
 * process lifetime. `build` returns the scheduler unstarted; `closed` is read
 * after the build and immediately before `start`, with no await between them
 * and publishing to the holder, so a shutdown that begins at any point during
 * the build leaves no started scheduler without an owner. `start` returns
 * false when activation failed; the scheduler is then not published and the
 * site is recorded as `failed`, not `wired`.
 */
export function wireKnowledgeScheduler<S extends { stop(): Promise<void> }>(
  container: AppContainerInterface,
  holder: SchedulerHolder<S>,
  build: () => Promise<S | null>,
  start: (scheduler: S) => boolean
): Promise<BootWiringState> {
  return wireOnPersistence(container, "knowledge-scheduler", async () => {
    if (!livePersistence(container)) return false;
    if (holder.closed) return true;
    const scheduler = await build();
    if (!scheduler || holder.closed) return true;
    if (!start(scheduler)) {
      return { failed: "knowledge sync scheduler start() threw; see the [scheduler] warning" };
    }
    holder.current = scheduler;
    return true;
  });
}

/**
 * Wire the subagent dispatch tracker when persistence recovers. Its own retry
 * runs lazily inside `getInstance()`, so without this the first call after a
 * recovery still gets the no-op tracker. Returns the unsubscribe function, or
 * null when the container has no recovery hook.
 */
export function wireDispatchTrackerOnRecovery(
  container: AppContainerInterface,
  isWired: () => boolean,
  wire: () => Promise<boolean>
): (() => void) | null {
  if (!container.onRecovered) return null;
  return container.onRecovered("persistence", async () => {
    if (!isWired()) await wire();
  });
}
