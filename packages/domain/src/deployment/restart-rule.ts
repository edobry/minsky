/**
 * Which changed files make a locally run service restart: those it loads.
 *
 * One rule for three questions, so that their answers cannot differ: whether a running service has
 * to restart, whether its status card may call it behind, and whether the check after a merge has
 * to wait for it.
 *
 * - Code counts when the service imports it, directly or not ({@link findLoadedFiles}).
 * - Data (migrations, rule texts) counts when the module that reads it is loaded.
 * - Documentation and image descriptions (Dockerfile) do not count.
 * - Any other file in the service's source trees counts, because nothing says it is not loaded.
 * - When the imports cannot be followed completely, everything in the source trees counts.
 *
 * A restart too many costs a pause; a missing one leaves old code running with nothing to show it.
 *
 * It does not matter whether the imports are followed before or after the change. If a file was
 * loaded and no longer is, some file on the way to it has changed its imports; that file is still
 * loaded and is in the change. The same holds in the other direction.
 */

import { fileURLToPath } from "node:url";
import { findAffectedServices } from "./deploy-surface";
import {
  diskCheckout,
  findLoadedFiles,
  findLoadedFilesInSlices,
  isModuleFile,
  matchesData,
  type CheckoutReader,
  type LoadedFiles,
} from "./loaded-files";
import {
  COMPUTED_LOADS,
  loadSpecOf,
  SELF_RESTARTING_SERVICES,
  SERVICE_PROCESSES,
  type SelfRestartingService,
} from "./service-loads";

export type RestartRule = (changedFiles: readonly string[]) => string[];

/** The checkout this module is in. */
const OWN_CHECKOUT = fileURLToPath(new URL("../../../..", import.meta.url));

/** Documentation, and what describes a hosted image. No process here reads either. */
const NEVER_LOADED = /(?:\.md|(?:^|\/)(?:Dockerfile|\.dockerignore|railway\.json))$/;

/** The rule of `service`, given what it loads. */
export function restartRuleFor(service: SelfRestartingService, loaded: LoadedFiles): RestartRule {
  const { alsoLoads, ignores, sourceTrees } = SERVICE_PROCESSES[service];
  const undecided = loaded.gaps.length > 0;
  const knownData = Object.values(COMPUTED_LOADS).flatMap(({ data }) => data ?? []);

  const counts = (file: string): boolean => {
    if (ignores.includes(file)) return false;
    if (alsoLoads.includes(file)) return true;
    if (loaded.files.has(file) || loaded.alternatives.has(file)) return true;
    if (loaded.data.some((pattern) => matchesData(file, pattern))) return true;
    if (!sourceTrees.test(file)) return false;
    if (undecided) return true;
    if (isModuleFile(file) || NEVER_LOADED.test(file)) return false;
    // Data of a module this service does not load.
    return !knownData.some((pattern) => matchesData(file, pattern));
  };
  return (changedFiles) => changedFiles.filter(counts);
}

/** The changed files `service` restarts for, by the imports in the checkout at `repoRoot`. */
export function filesThatRestart(
  service: SelfRestartingService,
  changedFiles: readonly string[],
  repoRoot: string = OWN_CHECKOUT,
  checkout: CheckoutReader = diskCheckout(repoRoot)
): string[] {
  if (changedFiles.length === 0) return [];
  return restartRuleFor(service, findLoadedFiles(checkout, loadSpecOf(service)))(changedFiles);
}

/** {@link filesThatRestart} without blocking the thread, for a process that answers requests. */
export async function filesThatRestartInSlices(
  service: SelfRestartingService,
  changedFiles: readonly string[],
  repoRoot: string = OWN_CHECKOUT,
  checkout: CheckoutReader = diskCheckout(repoRoot)
): Promise<string[]> {
  if (changedFiles.length === 0) return [];
  const loaded = await findLoadedFilesInSlices(checkout, loadSpecOf(service));
  return restartRuleFor(service, loaded)(changedFiles);
}

export function isSelfRestartingService(service: string): service is SelfRestartingService {
  return (SELF_RESTARTING_SERVICES as readonly string[]).includes(service);
}

/** The services that restart for a change, each with the files it restarts for. */
export type ServiceRestarts = ReadonlyMap<string, readonly string[]>;

/** Which of the locally run services restart for `changedFiles`. */
export function servicesThatRestart(
  changedFiles: readonly string[],
  repoRoot: string
): ServiceRestarts {
  const checkout = diskCheckout(repoRoot);
  return new Map(
    SELF_RESTARTING_SERVICES.map(
      (service) => [service, filesThatRestart(service, changedFiles, repoRoot, checkout)] as const
    ).filter(([, files]) => files.length > 0)
  );
}

/** {@link servicesThatRestart} without blocking the thread. */
export async function servicesThatRestartInSlices(
  changedFiles: readonly string[],
  repoRoot: string
): Promise<ServiceRestarts> {
  const checkout = diskCheckout(repoRoot);
  const restarts = new Map<string, readonly string[]>();
  for (const service of SELF_RESTARTING_SERVICES) {
    const files = await filesThatRestartInSlices(service, changedFiles, repoRoot, checkout);
    if (files.length > 0) restarts.set(service, files);
  }
  return restarts;
}

/**
 * The services whose restarts are known here. The tray restarts the cockpit for source changes,
 * which the deploy surface attributes to other services; the files it does attribute to the cockpit
 * (infrastructure, deploy workflows) never restart it. So the cockpit is in no
 * {@link ServiceRestarts}, and that is an answer.
 */
const KNOWN_RESTARTS: readonly string[] = [...SELF_RESTARTING_SERVICES, "cockpit"];

/**
 * The services a merge has to be verified against.
 *
 * A hosted service is deployed from its deploy surface, so `findAffectedServices` decides. A
 * locally run one takes a merge on by restarting, so it is named only when it will: the check waits
 * for a process that started after the merge, and one that keeps running never satisfies it. A
 * local service whose restarts are not known here stays named.
 *
 * The deploy surface knows only the hosted layout, in which one image holds everything under
 * `src/`. So a file that none of the named services loads is attributed to a local service that
 * does load it: a change to the ops daemon alone is verified against the ops daemon.
 */
export function servicesToVerify(input: {
  changedFiles: readonly string[];
  /** Services with a deploy config that run somewhere. */
  availableServices: readonly string[];
  /** Those of them that run on this machine. */
  localServices: readonly string[];
  /** From {@link servicesThatRestart}. */
  restarts: ServiceRestarts;
}): {
  services: string[];
  /** The services the deploy surface attributes the files to, whether they take the merge on or not. */
  attributed: string[];
  matchedFiles: string[];
} {
  const { changedFiles, availableServices, localServices, restarts } = input;
  const { services: attributed, matchedFiles } = findAffectedServices(
    changedFiles,
    availableServices
  );
  const decidedByRestart = localServices.filter((service) => KNOWN_RESTARTS.includes(service));
  const named = new Set(
    attributed.filter((service) => !decidedByRestart.includes(service) || restarts.has(service))
  );
  const covered = new Set([...named].flatMap((service) => restarts.get(service) ?? []));
  for (const [service, files] of restarts) {
    if (named.has(service) || !localServices.includes(service)) continue;
    if (files.some((file) => matchedFiles.includes(file) && !covered.has(file))) named.add(service);
  }
  return { services: [...named].sort(), attributed, matchedFiles };
}
