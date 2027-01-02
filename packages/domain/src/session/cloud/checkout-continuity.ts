/**
 * Pure continuity check comparing trusted controller expectations and prior work state against
 * independent worker checkout observations before assigning another turn.
 *
 * Delegates existing live, probe, scope, route, publication, tool, and cleanup checks to
 * `checkWorkerCheckout` without modifying it. Refusals return bounded static reasons and never
 * expose worker text, paths, file contents, raw evidence, or exception messages.
 */

import { z } from "zod";
import {
  checkWorkerCheckout,
  type CheckoutController,
  type CheckedWorkerCheckout,
} from "../worker-checkout";

export const REQUIRED_IMPLEMENTATION_CAPABILITIES = Object.freeze([
  "bun",
  "hooks",
  "workspace",
  "session_exec",
] as const);

export const REQUIRED_IMPLEMENTATION_ROUTES = Object.freeze([
  "session_read_file",
  "session_write_file",
  "session_search_replace",
  "session_exec",
] as const);

export const REQUIRED_IMPLEMENTATION_PUBLICATION_ROUTES = Object.freeze([
  "session_commit",
  "session_pr_create",
] as const);

const FORBIDDEN_OBSERVATION_KEYS = ["expected", "expectation", "controller", "priorState"] as const;
const REVISION_PATTERN = /^[a-f0-9]{40}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const BINDING_PATTERN = /^[a-zA-Z0-9_.-]+$/;
const INVALID_BRANCH_CHARS = /[\s~^:?*[\]\\]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function canonicalParts(path: string): boolean {
  return (
    !path.includes("\\") && path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

const identifierSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && !hasControlChar(value));

const rootSchema = identifierSchema.refine(
  (path) => path.startsWith("/") && canonicalParts(path.slice(1))
);

const branchSchema = identifierSchema.refine(
  (value) =>
    !INVALID_BRANCH_CHARS.test(value) &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock")
);

const revisionSchema = z.string().regex(REVISION_PATTERN);
const digestSchema = z.string().regex(DIGEST_PATTERN);
const bindingSchema = identifierSchema.regex(BINDING_PATTERN);

const capabilitySchema = z.enum([
  "bun",
  "workspace",
  "memory_search",
  "memory_get",
  "hooks",
  "session_exec",
]);
export type WorkerCapability = z.infer<typeof capabilitySchema>;

const toolStateSchema = z.enum(["unavailable", "unverified", "exercised"]);
export type WorkerToolState = z.infer<typeof toolStateSchema>;

const routeSchema = z.enum([
  "session_read_file",
  "session_write_file",
  "session_search_replace",
  "session_exec",
]);
export type WorkerRoute = z.infer<typeof routeSchema>;

const publicationOperationSchema = z.enum(["session_commit", "session_pr_create"]);
export type WorkerPublicationOperation = z.infer<typeof publicationOperationSchema>;

const locationSchema = z.object({ host: identifierSchema, root: rootSchema });
const checkoutTargetSchema = locationSchema.extend({
  repository: identifierSchema,
  runId: identifierSchema,
});
const observedCheckoutSchema = checkoutTargetSchema.extend({ revision: revisionSchema });
const liveSchema = z.object({
  taskId: identifierSchema,
  sessionId: identifierSchema,
  owner: identifierSchema,
  version: identifierSchema,
});
const probeSnapshotSchema = z.object({
  index: digestSchema,
  worktree: digestSchema,
  probesAbsent: z.literal(true),
});
const endpointObservationSchema = locationSchema.extend({ read: identifierSchema });
const routeObservationSchema = endpointObservationSchema.extend({
  binding: bindingSchema,
  before: identifierSchema.optional(),
});
const publicationObservationSchema = observedCheckoutSchema.extend({
  operation: publicationOperationSchema,
  binding: bindingSchema,
  taskId: identifierSchema,
  sessionId: identifierSchema,
  read: identifierSchema,
});
const stepSchema = z.object({
  name: identifierSchema,
  host: identifierSchema,
  durationMs: z.number().nonnegative().nullish(),
});
const controllerSchema = z.object({
  repository: identifierSchema,
  taskId: identifierSchema,
  sessionId: identifierSchema,
  root: rootSchema,
  scope: z
    .array(identifierSchema.refine((path) => canonicalParts(path)))
    .min(1)
    .refine((paths) => new Set(paths).size === paths.length),
});
const priorStateSchema = z.object({
  sessionId: identifierSchema,
  repository: identifierSchema,
  branch: branchSchema,
  baseRevision: revisionSchema,
  revision: revisionSchema,
  index: digestSchema,
  worktree: digestSchema,
  clean: z.boolean(),
  host: identifierSchema.optional(),
});
const baseExpectationSchema = z.object({
  controller: controllerSchema,
  live: liveSchema,
  checkout: checkoutTargetSchema,
  branch: branchSchema,
  baseRevision: revisionSchema,
  mode: z.enum(["first", "resume"]),
  priorState: z.unknown().optional(),
  binding: bindingSchema,
  shellMarker: identifierSchema,
  fileMarker: identifierSchema,
  writeMarker: identifierSchema,
  replaceMarker: identifierSchema,
  controllerHost: identifierSchema.optional(),
  requiredCapabilities: z.array(capabilitySchema).optional(),
  requiredRoutes: z.array(routeSchema).optional(),
  requiredPublicationRoutes: z.array(publicationOperationSchema).optional(),
});
const observationSchema = z.object({
  checkout: observedCheckoutSchema,
  branch: branchSchema,
  clean: z.boolean(),
  live: liveSchema,
  cleanup: locationSchema.extend({ before: probeSnapshotSchema, after: probeSnapshotSchema }),
  shell: endpointObservationSchema,
  files: endpointObservationSchema,
  routes: z.partialRecord(routeSchema, routeObservationSchema),
  publication: z.partialRecord(publicationOperationSchema, publicationObservationSchema).optional(),
  tools: z.partialRecord(capabilitySchema, toolStateSchema),
  steps: z.array(stepSchema).optional(),
});

export type CloudCheckoutPriorState = z.infer<typeof priorStateSchema>;
export type CloudCheckoutObservation = z.infer<typeof observationSchema>;

interface BaseCloudCheckoutExpectation {
  controller: CheckoutController;
  live: z.infer<typeof liveSchema>;
  checkout: z.infer<typeof checkoutTargetSchema>;
  branch: string;
  baseRevision: string;
  binding: string;
  shellMarker: string;
  fileMarker: string;
  writeMarker: string;
  replaceMarker: string;
  controllerHost?: string;
  requiredCapabilities?: readonly WorkerCapability[];
  requiredRoutes?: readonly WorkerRoute[];
  requiredPublicationRoutes?: readonly WorkerPublicationOperation[];
}

export type CloudCheckoutContinuityExpectation = BaseCloudCheckoutExpectation &
  (
    | { mode: "first"; priorState?: undefined }
    | { mode: "resume"; priorState?: CloudCheckoutPriorState }
  );

const CONFLICT_SUMMARY = {
  worker_supplied_expectation: "Worker observation attempted to supply expectations.",
  unexpected_prior_state: "First checkout verification received an unexpected prior state record.",
  expectation_conflict: "Controller expectation contains conflicting assignment fields.",
  prior_state_workspace_mismatch: "Trusted prior state is bound to a different workspace.",
  prior_state_repository_mismatch: "Trusted prior state is bound to a different repository.",
  prior_state_branch_mismatch: "Trusted prior state is bound to a different branch.",
  prior_state_base_mismatch: "Trusted prior state is bound to a different base revision.",
  repository_mismatch: "Observed checkout repository does not match the trusted assignment.",
  task_mismatch: "Observed live task does not match the trusted assignment.",
  workspace_mismatch: "Observed live workspace does not match the trusted assignment.",
  live_owner_mismatch: "Observed live owner does not match the trusted assignment.",
  live_version_mismatch: "Observed live version does not match the trusted assignment.",
  host_mismatch: "Observed checkout or tool host does not match the trusted assignment.",
  root_mismatch: "Observed checkout or tool root conflicts with the trusted assignment.",
  run_mismatch: "Observed checkout run does not match the trusted assignment.",
  branch_mismatch: "Observed checkout branch does not match the trusted assignment.",
  revision_mismatch: "Observed checkout commit does not match the expected revision.",
  dirty_first_checkout: "First assignment checkout is not clean.",
  probe_marker_mismatch: "Observed shell or file probe marker does not match the challenge.",
  route_mismatch: "Observed worker tool route does not match the trusted checkout or challenge.",
  publication_mismatch: "Observed publication destination does not match the trusted checkout.",
  cleanup_mismatch: "Observed probe cleanup snapshots are inconsistent.",
  index_digest_mismatch: "Observed index digest does not match the trusted prior state.",
  worktree_digest_mismatch: "Observed worktree digest does not match the trusted prior state.",
  cleanliness_mismatch: "Observed checkout cleanliness does not match the trusted prior state.",
  checkout_validation_conflict: "Worker checkout evidence failed continuity validation.",
} as const;

const UNAVAILABLE_SUMMARY = {
  invalid_expectation: "Trusted controller expectation is missing or malformed.",
  missing_observation: "Independent worker checkout observation is missing.",
  malformed_observation: "Independent worker checkout observation is malformed.",
  missing_prior_state: "Resumed checkout verification requires a trusted prior state record.",
  malformed_prior_state: "Trusted prior state record is malformed.",
  missing_required_route: "Required worker tool route evidence is unavailable.",
  missing_publication_route: "Required publication destination evidence is unavailable.",
  required_tool_unavailable: "Required worker capability is not exercised.",
} as const;

export type CloudCheckoutConflictReason = keyof typeof CONFLICT_SUMMARY;
export type CloudCheckoutUnavailableReason = keyof typeof UNAVAILABLE_SUMMARY;
export type CloudCheckoutContinuityReason =
  | CloudCheckoutConflictReason
  | CloudCheckoutUnavailableReason;

export interface VerifiedCloudCheckoutContinuity {
  status: "verified";
  mode: "first" | "resume";
  /** Continuity verification alone never grants launch permission. */
  grantsLaunch: false;
  checkout: {
    host: string;
    root: string;
    repository: string;
    branch: string;
    baseRevision: string;
    revision: string;
    runId: string;
    clean: boolean;
  };
  live: z.infer<typeof liveSchema>;
  state: {
    revision: string;
    index: string;
    worktree: string;
    clean: boolean;
    probesAbsent: true;
  };
  binding: string;
  scope: readonly string[];
  routes: readonly WorkerRoute[];
  publicationRoutes: readonly WorkerPublicationOperation[];
  tools: Partial<Record<WorkerCapability, WorkerToolState>>;
  steps: CheckedWorkerCheckout["steps"];
  continuityRecord: CloudCheckoutPriorState;
}

export interface ConflictingCloudCheckoutContinuity {
  status: "conflicting";
  grantsLaunch: false;
  reason: CloudCheckoutConflictReason;
  summary: string;
}

export interface UnavailableCloudCheckoutContinuity {
  status: "unavailable";
  grantsLaunch: false;
  reason: CloudCheckoutUnavailableReason;
  summary: string;
}

export type CloudCheckoutContinuityResult =
  | VerifiedCloudCheckoutContinuity
  | ConflictingCloudCheckoutContinuity
  | UnavailableCloudCheckoutContinuity;

const conflict = (reason: CloudCheckoutConflictReason): ConflictingCloudCheckoutContinuity => ({
  status: "conflicting",
  grantsLaunch: false,
  reason,
  summary: CONFLICT_SUMMARY[reason],
});

const unavailable = (
  reason: CloudCheckoutUnavailableReason
): UnavailableCloudCheckoutContinuity => ({
  status: "unavailable",
  grantsLaunch: false,
  reason,
  summary: UNAVAILABLE_SUMMARY[reason],
});

const uniqueValues = <T>(baseline: readonly T[], extra: readonly T[] | undefined): T[] => [
  ...new Set([...baseline, ...(extra ?? [])]),
];

const rootsOverlap = (local: string, worker: string): boolean =>
  worker === local || worker.startsWith(`${local}/`) || local.startsWith(`${worker}/`);

function inspectObservation(raw: unknown): "forbidden" | "ok" | "malformed" {
  try {
    // Array.isArray can itself throw when the observation is a revoked proxy.
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "malformed";
    const record = raw as Record<string, unknown>;
    for (const key of FORBIDDEN_OBSERVATION_KEYS) {
      if (key in raw && record[key] !== undefined) return "forbidden";
    }
    return "ok";
  } catch {
    // intentional-swallow: never leak raw getter exceptions from untrusted observation input
    return "malformed";
  }
}

function routeMatches(
  name: WorkerRoute,
  observed: CloudCheckoutObservation,
  expected: z.infer<typeof baseExpectationSchema>
): boolean {
  const endpoint = observed.routes[name];
  if (!endpoint) return true;
  if (
    endpoint.host !== observed.checkout.host ||
    endpoint.root !== observed.checkout.root ||
    endpoint.binding !== expected.binding
  ) {
    return false;
  }
  const markers: Record<WorkerRoute, string> = {
    session_read_file: expected.shellMarker,
    session_write_file: expected.writeMarker,
    session_search_replace: expected.replaceMarker,
    session_exec: expected.fileMarker,
  };
  if (endpoint.read !== markers[name]) return false;
  if (name === "session_write_file") return endpoint.before === expected.fileMarker;
  if (name === "session_search_replace") return endpoint.before === expected.writeMarker;
  return true;
}

function publicationMatches(
  name: WorkerPublicationOperation,
  observed: CloudCheckoutObservation,
  expected: z.infer<typeof baseExpectationSchema>
): boolean {
  const dest = observed.publication?.[name];
  if (!dest) return true;
  return (
    dest.operation === name &&
    dest.binding === expected.binding &&
    dest.host === observed.checkout.host &&
    dest.root === observed.checkout.root &&
    dest.revision === observed.checkout.revision &&
    dest.repository === observed.checkout.repository &&
    dest.runId === observed.checkout.runId &&
    dest.taskId === observed.live.taskId &&
    dest.sessionId === observed.live.sessionId &&
    dest.read === expected.replaceMarker
  );
}

function classifyWorkerCheckoutFailure(
  expected: z.infer<typeof baseExpectationSchema>,
  expectedRevision: string,
  observed: CloudCheckoutObservation,
  requiredCapabilities: readonly WorkerCapability[]
): ConflictingCloudCheckoutContinuity | UnavailableCloudCheckoutContinuity {
  const actual = observed.checkout;
  if (actual.repository !== expected.controller.repository) return conflict("repository_mismatch");
  if (observed.live.taskId !== expected.controller.taskId) return conflict("task_mismatch");
  if (observed.live.sessionId !== expected.controller.sessionId) {
    return conflict("workspace_mismatch");
  }
  if (observed.live.owner !== expected.live.owner) return conflict("live_owner_mismatch");
  if (observed.live.version !== expected.live.version) return conflict("live_version_mismatch");
  if (actual.revision !== expectedRevision) return conflict("revision_mismatch");
  if (actual.runId !== expected.checkout.runId) return conflict("run_mismatch");
  if (actual.host !== expected.checkout.host) return conflict("host_mismatch");
  if (actual.root !== expected.checkout.root) return conflict("root_mismatch");
  if (observed.files.host !== actual.host || observed.shell.host !== actual.host) {
    return conflict("host_mismatch");
  }
  if (observed.files.root !== actual.root || observed.shell.root !== actual.root) {
    return conflict("root_mismatch");
  }
  if (observed.files.read !== expected.shellMarker || observed.shell.read !== expected.fileMarker) {
    return conflict("probe_marker_mismatch");
  }
  if (rootsOverlap(expected.controller.root, actual.root)) return conflict("root_mismatch");
  const { cleanup } = observed;
  if (
    cleanup.host !== actual.host ||
    cleanup.root !== actual.root ||
    cleanup.after.index !== cleanup.before.index ||
    cleanup.after.worktree !== cleanup.before.worktree
  ) {
    return conflict("cleanup_mismatch");
  }
  for (const cap of requiredCapabilities) {
    if (observed.tools[cap] !== "exercised") return unavailable("required_tool_unavailable");
  }
  for (const name of routeSchema.options) {
    if (!routeMatches(name, observed, expected)) return conflict("route_mismatch");
  }
  for (const name of publicationOperationSchema.options) {
    if (!publicationMatches(name, observed, expected)) return conflict("publication_mismatch");
  }
  return conflict("checkout_validation_conflict");
}

function safeParseInput<T>(schema: z.ZodType<T>, input: unknown): T | undefined {
  try {
    const result = schema.safeParse(input);
    return result.success ? result.data : undefined;
  } catch {
    // intentional-swallow: never leak raw getter exceptions from untrusted or malformed inputs
    return undefined;
  }
}

/**
 * Compare trusted controller expectations and prior work state against an independent worker
 * observation before assigning another turn. Pure and side-effect-free; never grants a launch.
 */
export function checkCloudCheckoutContinuity(
  expectation: CloudCheckoutContinuityExpectation,
  observation: unknown
): CloudCheckoutContinuityResult {
  const expected = safeParseInput(baseExpectationSchema, expectation);
  if (!expected) return unavailable("invalid_expectation");

  const distinctMarkers = new Set([
    expected.shellMarker,
    expected.fileMarker,
    expected.writeMarker,
    expected.replaceMarker,
  ]);
  if (distinctMarkers.size !== 4) return unavailable("invalid_expectation");

  if (
    expected.live.taskId !== expected.controller.taskId ||
    expected.live.sessionId !== expected.controller.sessionId ||
    expected.checkout.repository !== expected.controller.repository
  ) {
    return conflict("expectation_conflict");
  }

  let priorState: CloudCheckoutPriorState | undefined;
  if (expected.mode === "first") {
    if (expected.priorState !== undefined) return conflict("unexpected_prior_state");
  } else {
    if (expected.priorState === undefined || expected.priorState === null) {
      return unavailable("missing_prior_state");
    }
    priorState = safeParseInput(priorStateSchema, expected.priorState);
    if (!priorState) return unavailable("malformed_prior_state");
    if (priorState.sessionId !== expected.controller.sessionId) {
      return conflict("prior_state_workspace_mismatch");
    }
    if (priorState.repository !== expected.controller.repository) {
      return conflict("prior_state_repository_mismatch");
    }
    if (priorState.branch !== expected.branch) return conflict("prior_state_branch_mismatch");
    if (priorState.baseRevision !== expected.baseRevision) {
      return conflict("prior_state_base_mismatch");
    }
  }

  if (observation === null || observation === undefined) return unavailable("missing_observation");
  const shape = inspectObservation(observation);
  if (shape === "forbidden") return conflict("worker_supplied_expectation");
  if (shape === "malformed") return unavailable("malformed_observation");

  const observed = safeParseInput(observationSchema, observation);
  if (!observed) return unavailable("malformed_observation");

  const expectedRevision =
    expected.mode === "first"
      ? expected.baseRevision
      : (priorState as CloudCheckoutPriorState).revision;
  const requiredCapabilities = uniqueValues(
    REQUIRED_IMPLEMENTATION_CAPABILITIES,
    expected.requiredCapabilities
  );
  const requiredRoutes = uniqueValues(REQUIRED_IMPLEMENTATION_ROUTES, expected.requiredRoutes);
  const requiredPublicationRoutes = uniqueValues(
    REQUIRED_IMPLEMENTATION_PUBLICATION_ROUTES,
    expected.requiredPublicationRoutes
  );

  // Build checkWorkerCheckout inputs exclusively from the trusted expectation and the single
  // parsed observation snapshot so both checks evaluate the exact same checkout and probe values.
  const workerExpected = {
    checkout: { ...expected.checkout, revision: expectedRevision },
    live: { ...expected.live },
    binding: expected.binding,
    shellMarker: expected.shellMarker,
    fileMarker: expected.fileMarker,
    writeMarker: expected.writeMarker,
    replaceMarker: expected.replaceMarker,
    required: requiredCapabilities,
    ...(expected.controllerHost !== undefined ? { controllerHost: expected.controllerHost } : {}),
  };

  const workerObserved = {
    checkout: { ...observed.checkout },
    live: { ...observed.live },
    cleanup: {
      host: observed.cleanup.host,
      root: observed.cleanup.root,
      before: { ...observed.cleanup.before },
      after: { ...observed.cleanup.after },
    },
    shell: { ...observed.shell },
    files: { ...observed.files },
    routes: { ...observed.routes },
    ...(observed.publication !== undefined ? { publication: { ...observed.publication } } : {}),
    tools: { ...observed.tools },
    ...(observed.steps !== undefined ? { steps: observed.steps.map((s) => ({ ...s })) } : {}),
  };

  let checked: CheckedWorkerCheckout;
  try {
    checked = checkWorkerCheckout(expected.controller, {
      expected: workerExpected,
      observed: workerObserved,
    });
  } catch {
    // intentional-swallow: checkWorkerCheckout ValidationError messages must not pass through raw
    return classifyWorkerCheckoutFailure(
      expected,
      expectedRevision,
      observed,
      requiredCapabilities
    );
  }

  for (const name of requiredRoutes) {
    if (!checked.routes.includes(name)) return unavailable("missing_required_route");
  }
  for (const name of requiredPublicationRoutes) {
    if (!checked.publicationRoutes.includes(name)) return unavailable("missing_publication_route");
  }

  if (observed.branch !== expected.branch) return conflict("branch_mismatch");

  const { before, after } = workerObserved.cleanup;
  if (
    checked.revision !== workerObserved.checkout.revision ||
    checked.host !== workerObserved.cleanup.host ||
    checked.root !== workerObserved.cleanup.root ||
    !before.probesAbsent ||
    !after.probesAbsent ||
    before.index !== after.index ||
    before.worktree !== after.worktree
  ) {
    return conflict("cleanup_mismatch");
  }

  if (expected.mode === "first") {
    if (checked.revision !== expected.baseRevision) return conflict("revision_mismatch");
    if (!observed.clean) return conflict("dirty_first_checkout");
  } else {
    const trustedPrior = priorState as CloudCheckoutPriorState;
    if (checked.revision !== trustedPrior.revision) return conflict("revision_mismatch");
    if (before.index !== trustedPrior.index || after.index !== trustedPrior.index) {
      return conflict("index_digest_mismatch");
    }
    if (before.worktree !== trustedPrior.worktree || after.worktree !== trustedPrior.worktree) {
      return conflict("worktree_digest_mismatch");
    }
    if (observed.clean !== trustedPrior.clean) return conflict("cleanliness_mismatch");
  }

  return {
    status: "verified",
    mode: expected.mode,
    grantsLaunch: false,
    checkout: {
      host: checked.host,
      root: checked.root,
      repository: checked.repository,
      branch: observed.branch,
      baseRevision: expected.baseRevision,
      revision: checked.revision,
      runId: checked.runId,
      clean: observed.clean,
    },
    live: { ...checked.live },
    state: {
      revision: checked.revision,
      index: after.index,
      worktree: after.worktree,
      clean: observed.clean,
      probesAbsent: true,
    },
    binding: checked.binding,
    scope: checked.scope,
    routes: checked.routes,
    publicationRoutes: checked.publicationRoutes,
    tools: checked.tools,
    steps: checked.steps,
    continuityRecord: {
      sessionId: checked.live.sessionId,
      repository: checked.repository,
      branch: observed.branch,
      baseRevision: expected.baseRevision,
      revision: checked.revision,
      index: after.index,
      worktree: after.worktree,
      clean: observed.clean,
      host: checked.host,
    },
  };
}
