/**
 * Migration-step evidence matching for the GitOps alarm.
 *
 * Keeps raw migration errors, Job conditions, and Pod termination text out of phone notifications.
 * Only a validated `minsky.migration.approval-required.v1` envelope from the current failed
 * migration Job's owned failed `migrate` container produces an approval-required alert; every
 * other failure, ambiguity, or malformed reading falls back to a generic migration failure.
 */

export const MIGRATION_STEP = "migration";
export const MIGRATION_NAMESPACE = "local-minsky";
export const MIGRATION_STEP_LABEL = "kustomize.toolkit.fluxcd.io/name";
export const MIGRATION_STEP_NAMESPACE_LABEL = "kustomize.toolkit.fluxcd.io/namespace";
export const MIGRATION_LABEL = "minsky.dev/migration";
export const FLUX_MIGRATION_LABEL = "minsky.dev/flux-migration";
export const MIGRATION_ATTEMPT_ANNOTATION = "minsky.dev/migration-attempt";
export const MIGRATION_CONTAINER = "migrate";
export const APPROVAL_REQUIRED_CODE = "minsky.migration.approval-required.v1";
export const TERMINATION_MESSAGE_MAX_BYTES = 4096;
export const HEALTH_CHECK_FAILED = "HealthCheckFailed";
export const MIGRATION_APPROVAL_TITLE = "Minsky: a database migration waits for your approval";

const SUPPORTED_MIGRATION_SERVICES = ["reviewer", "ops"] as const;
type MigrationServiceName = (typeof SUPPORTED_MIGRATION_SERVICES)[number];

const MAX_TAG_LIST_CHARS = 240;
const MIGRATION_TAG_RE = /^\d{4}_[a-z0-9]+(?:[_-][a-z0-9]+)*$/;
const NONNEGATIVE_DECIMAL_RE = /^(?:0|[1-9]\d*)$/;
const REVISION = /^(?:[^@\s]+@)?sha1:([0-9a-f]{40})$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const BATCH_V1 = "batch/v1";

export type K8sCondition = {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
  observedGeneration?: number;
};

export type K8sOwnerReference = {
  apiVersion?: string;
  kind?: string;
  name?: string;
  uid?: string;
  controller?: boolean;
};

type K8sContainerStatus = {
  name?: string;
  state?: {
    terminated?: {
      exitCode?: number;
      message?: string;
    };
  };
};

export type K8sInventoryEntry = {
  id?: string;
  v?: string;
};

export type K8sObject = {
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    generation?: number;
    deletionTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: K8sOwnerReference[];
  };
  spec?: {
    suspend?: boolean;
    containers?: { name?: string; image?: string }[];
    dependsOn?: { name?: string; namespace?: string }[];
    template?: {
      metadata?: {
        labels?: Record<string, string>;
        annotations?: Record<string, string>;
      };
      spec?: {
        containers?: { name?: string; image?: string }[];
      };
    };
  };
  status?: {
    phase?: string;
    conditions?: K8sCondition[];
    containerStatuses?: K8sContainerStatus[];
    artifact?: { revision?: string };
    lastAppliedRevision?: string;
    lastAttemptedRevision?: string;
    observedGeneration?: number;
    inventory?: { entries?: K8sInventoryEntry[] };
  };
};

type ApprovalRequiredEnvelope = {
  code: typeof APPROVAL_REQUIRED_CODE;
  tags: string[];
};

type CurrentFailedMigrationJob = {
  service: MigrationServiceName;
  name: string;
  uid: string;
  attempt: string;
  image: string;
  commit: string;
};

type MigrationFailureEvaluation =
  | {
      kind: "approval-required";
      services: { service: MigrationServiceName; commit: string; tags: string[] }[];
      causeKey: string;
    }
  | {
      kind: "generic";
      services: { service: MigrationServiceName; commit: string }[];
    };

const asList = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

const asObjects = (answer: unknown): K8sObject[] | undefined => {
  const items = (answer as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items)) return undefined;
  return items.filter((item): item is K8sObject => typeof item === "object" && item !== null);
};

const findCondition = (obj: K8sObject, type: string): K8sCondition | undefined =>
  asList(obj.status?.conditions).find((c) => c?.type === type);

export function isValidMigrationTag(tag: unknown): tag is string {
  return typeof tag === "string" && MIGRATION_TAG_RE.test(tag);
}

export function isValidMigrationAttempt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    NONNEGATIVE_DECIMAL_RE.test(value) &&
    Number.isSafeInteger(Number(value))
  );
}

function serviceFromMigrationJobName(name: string | undefined): MigrationServiceName | undefined {
  if (!name) return undefined;
  for (const service of SUPPORTED_MIGRATION_SERVICES) {
    if (name === `${service}-migrate-flux`) return service;
  }
  return undefined;
}

/** Flux cli-utils ObjMetadata serialization: `<namespace>_<name>_<group>_<kind>`. */
export function inventoryJobId(namespace: string, name: string): string {
  return `${namespace}_${name}_batch_Job`;
}

/** Parse and validate the compact v1 missing-approval termination envelope. */
export function parseApprovalRequiredMessage(raw: unknown): ApprovalRequiredEnvelope | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  if (Buffer.byteLength(raw, "utf8") > TERMINATION_MESSAGE_MAX_BYTES) return undefined;
  const body = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (body.length === 0 || body.trim() !== body) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // intentional-swallow: malformed termination text falls back to generic migration failure.
    return undefined;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes("code") || !keys.includes("tags")) return undefined;
  if (record.code !== APPROVAL_REQUIRED_CODE) return undefined;
  if (!Array.isArray(record.tags) || record.tags.length === 0) return undefined;

  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of record.tags) {
    if (!isValidMigrationTag(item) || seen.has(item)) return undefined;
    seen.add(item);
    tags.push(item);
  }
  // A parser alone silently keeps the last of two identical (or escaped) keys.
  const envelope: ApprovalRequiredEnvelope = { code: APPROVAL_REQUIRED_CODE, tags };
  return JSON.stringify(envelope) === body ? envelope : undefined;
}

/** Format validated migration tags without cutting an identifier or hiding omission. */
export function formatMigrationTags(tags: string[], maxChars = MAX_TAG_LIST_CHARS): string {
  const full = tags.join(", ");
  if (full.length <= maxChars) return full;

  const shown: string[] = [];
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    if (!tag) continue;
    const candidate = [...shown, tag];
    const remaining = tags.length - candidate.length;
    const suffix = remaining > 0 ? ` (+${remaining} more, ${tags.length} total)` : "";
    const formatted = `${candidate.join(", ")}${suffix}`;
    if (formatted.length > maxChars) break;
    shown.push(tag);
  }

  if (shown.length > 0 && shown.length < tags.length) {
    return `${shown.join(", ")} (+${tags.length - shown.length} more, ${tags.length} total)`;
  }
  return `${tags.length} pending migrations`;
}

/** Keep untrusted prefixes and non-string readings out of both state and notifications. */
export function migrationRevision(value: unknown): string | undefined {
  return typeof value === "string" ? REVISION.exec(value)?.[1] : undefined;
}

export function safeShortRevision(value: unknown): string {
  if (value === undefined) return "nothing yet";
  return migrationRevision(value)?.slice(0, 9) ?? "unknown";
}

export function migrationSourceReady(source: K8sObject): boolean {
  const conditions = asList(source.status?.conditions);
  const ready = conditions.filter((c) => c?.type === "Ready");
  const verified = conditions.filter((c) => c?.type === "SourceVerified");
  return (
    ready.length === 1 &&
    ready[0]?.status === "True" &&
    (verified.length === 0 || (verified.length === 1 && verified[0]?.status === "True"))
  );
}

/**
 * Resolve the effective step list. Preserves two-step `["trial", "services"]` unless `followed`
 * already includes `migration` or `services.spec.dependsOn` declares a `migration` dependency.
 */
export function resolveFollowedSteps(
  flux: K8sObject[],
  followed: { namespace: string; steps: string[] }
): string[] {
  if (followed.steps.includes(MIGRATION_STEP)) return followed.steps;
  const services = flux.find(
    (one) => one.kind === "Kustomization" && one.metadata?.name === "services"
  );
  const dependsOnMigration = asList(services?.spec?.dependsOn).some(
    (dep) =>
      dep?.name === MIGRATION_STEP &&
      (dep.namespace === undefined || dep.namespace === followed.namespace)
  );
  if (!dependsOnMigration) return followed.steps;
  const servicesIndex = followed.steps.indexOf("services");
  if (servicesIndex === -1) return [...followed.steps, MIGRATION_STEP];
  return [
    ...followed.steps.slice(0, servicesIndex),
    MIGRATION_STEP,
    ...followed.steps.slice(servicesIndex),
  ];
}

/**
 * Verify that the migration Kustomization failed health checks for the current attempted source
 * revision and generation. Allows outer `status.observedGeneration` to lag on first reconciliation
 * when the `Ready` condition's own `observedGeneration` is current.
 */
export function isCurrentMigrationHealthFailure(
  step: K8sObject,
  fetchedRevision: string | undefined
): boolean {
  if (!migrationRevision(fetchedRevision) || step.metadata?.deletionTimestamp != null) return false;
  const applied = step.status?.lastAppliedRevision;
  if (applied !== undefined && !migrationRevision(applied)) return false;
  if (step.status?.lastAttemptedRevision !== fetchedRevision) return false;

  const generation = step.metadata?.generation;
  if (typeof generation !== "number" || !Number.isInteger(generation) || generation <= 0) {
    return false;
  }

  const outerObserved = step.status?.observedGeneration;
  if (
    outerObserved !== undefined &&
    (typeof outerObserved !== "number" ||
      !Number.isInteger(outerObserved) ||
      outerObserved < 0 ||
      outerObserved > generation)
  ) {
    return false;
  }

  const conditions = asList(step.status?.conditions);
  if (conditions.filter((c) => c?.type === "Ready").length !== 1) return false;
  const ready = findCondition(step, "Ready");
  if (
    ready?.status !== "False" ||
    ready.reason !== HEALTH_CHECK_FAILED ||
    ready.observedGeneration !== generation
  ) {
    return false;
  }

  const healthy = conditions.filter((c) => c?.type === "Healthy");
  return (
    healthy.length === 0 ||
    (healthy.length === 1 &&
      healthy[0]?.observedGeneration === generation &&
      healthy[0].status === "False")
  );
}

/** Find failed migration Jobs that belong to the Kustomization's current inventory. */
export function findCurrentFailedMigrationJobs(
  step: K8sObject,
  workloads: K8sObject[],
  fluxNamespace: string,
  commitOfImage: (image: string | undefined) => string
): { jobs: CurrentFailedMigrationJob[]; ambiguous: boolean } {
  const entries = step.status?.inventory?.entries;
  const ambiguous = { jobs: [], ambiguous: true };
  if (!Array.isArray(entries) || !entries.length) return ambiguous;

  // Match inventory first. Filtering on ownership labels would hide a conflicting second failure.
  const jobs: CurrentFailedMigrationJob[] = [];
  const uids = new Set<string>();
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.v !== "v1") return ambiguous;
    const matches = workloads.filter((obj) => {
      const { namespace, name } = obj.metadata ?? {};
      return (
        obj.kind === "Job" &&
        namespace === MIGRATION_NAMESPACE &&
        typeof name === "string" &&
        inventoryJobId(namespace, name) === entry.id
      );
    });
    const [obj] = matches;
    if (!obj || matches.length !== 1) return ambiguous;

    const { labels, name, uid, deletionTimestamp } = obj.metadata ?? {};
    const service = serviceFromMigrationJobName(name);
    const template = obj.spec?.template;
    const templateLabels = template?.metadata?.labels;
    const attempt = template?.metadata?.annotations?.[MIGRATION_ATTEMPT_ANNOTATION];
    const containers = asList(template?.spec?.containers);
    const [container] = containers;
    if (
      !service ||
      !name ||
      typeof uid !== "string" ||
      !uid ||
      uids.has(uid) ||
      deletionTimestamp != null ||
      labels?.[MIGRATION_STEP_LABEL] !== MIGRATION_STEP ||
      labels[MIGRATION_STEP_NAMESPACE_LABEL] !== fluxNamespace ||
      labels[MIGRATION_LABEL] !== service ||
      labels[FLUX_MIGRATION_LABEL] !== service ||
      templateLabels?.[MIGRATION_LABEL] !== service ||
      templateLabels[FLUX_MIGRATION_LABEL] !== service ||
      !isValidMigrationAttempt(attempt) ||
      containers.length !== 1 ||
      container?.name !== MIGRATION_CONTAINER ||
      typeof container.image !== "string" ||
      !container.image
    ) {
      return ambiguous;
    }
    uids.add(uid);

    const outcomes = asList(obj.status?.conditions).filter(
      (condition) => condition?.type === "Failed" || condition?.type === "Complete"
    );
    if (outcomes.length !== 1 || outcomes[0]?.status !== "True") return ambiguous;
    if (outcomes[0].type === "Complete") continue;
    const image = container.image;
    const ref = commitOfImage(image);
    const commit = COMMIT.test(ref) ? ref : "unknown";
    jobs.push({ service, name, uid, attempt, image, commit });
  }

  return { jobs, ambiguous: false };
}

/** Decide whether a look needs a follow-up `kubectl get pods` query for migration evidence. */
export function needsMigrationPodQuery(
  reading: { flux?: unknown; workloads?: unknown },
  followed: { namespace: string; source: string; steps: string[] },
  commitOfImage: (image: string | undefined) => string
): boolean {
  const flux = asObjects(reading.flux);
  const workloads = asObjects(reading.workloads);
  if (!flux || !workloads) return false;

  const stepNames = resolveFollowedSteps(flux, followed);
  if (!stepNames.includes(MIGRATION_STEP)) return false;

  const named = (kind: string, name: string) =>
    flux.find((one) => one.kind === kind && one.metadata?.name === name);
  const source = named("GitRepository", followed.source);
  const steps = stepNames.flatMap((name) => {
    const obj = named("Kustomization", name);
    return obj ? [{ name, step: obj }] : [];
  });
  if (!source || !migrationSourceReady(source) || steps.length < stepNames.length) return false;
  if ([source, ...steps.map(({ step }) => step)].some((one) => one.spec?.suspend === true)) {
    return false;
  }

  const fetched = source.status?.artifact?.revision;
  const troubled = new Set<string>();
  for (const { name, step } of steps) {
    const before = asList(step.spec?.dependsOn).map((one) => one?.name ?? "");
    if (name === MIGRATION_STEP) {
      if (!before.includes("trial") || before.some((dep) => troubled.has(dep))) return false;
      if (!isCurrentMigrationHealthFailure(step, fetched)) return false;
      const { jobs, ambiguous } = findCurrentFailedMigrationJobs(
        step,
        workloads,
        followed.namespace,
        commitOfImage
      );
      return jobs.length > 0 && !ambiguous;
    }
    const ready = findCondition(step, "Ready");
    const applied = step.status?.lastAppliedRevision;
    if (
      before.some((dep) => troubled.has(dep)) ||
      ready?.status !== "True" ||
      (fetched !== undefined && applied !== fetched)
    ) {
      troubled.add(name);
    }
  }
  return false;
}

function isPodOwnedByJob(pod: K8sObject, job: CurrentFailedMigrationJob): boolean {
  if (pod.kind !== "Pod") return false;
  if (pod.metadata?.namespace !== MIGRATION_NAMESPACE) return false;
  if (pod.metadata?.deletionTimestamp != null) return false;

  const controllers = asList(pod.metadata?.ownerReferences).filter(
    (ref) => ref?.controller === true
  );
  if (controllers.length !== 1) return false;
  const owner = controllers[0];
  if (!owner) return false;
  return (
    owner.kind === "Job" &&
    owner.name === job.name &&
    owner.uid === job.uid &&
    owner.apiVersion === BATCH_V1
  );
}

function extractValidatedTagsForJob(
  job: CurrentFailedMigrationJob,
  pods: K8sObject[]
): string[] | undefined {
  // Include conflicting references to this UID in the ambiguity check. Ignore retained Pods
  // from a previous Job with the same name and a different UID.
  const owned = pods.filter((pod) =>
    asList(pod.metadata?.ownerReferences).some((ref) => ref?.uid === job.uid)
  );
  const [pod] = owned;
  if (owned.length !== 1 || !pod || !isPodOwnedByJob(pod, job)) return undefined;

  const labels = pod.metadata?.labels;
  const containers = asList(pod.spec?.containers);
  const statuses = asList(pod.status?.containerStatuses);
  if (
    pod.status?.phase !== "Failed" ||
    labels?.[MIGRATION_LABEL] !== job.service ||
    labels[FLUX_MIGRATION_LABEL] !== job.service ||
    pod.metadata?.annotations?.[MIGRATION_ATTEMPT_ANNOTATION] !== job.attempt ||
    containers.length !== 1 ||
    containers[0]?.name !== MIGRATION_CONTAINER ||
    containers[0].image !== job.image ||
    statuses.length !== 1 ||
    statuses[0]?.name !== MIGRATION_CONTAINER
  ) {
    return undefined;
  }

  // The Job fails on exit 1. Exit 2 is a retryable connection error.
  const terminated = statuses[0].state?.terminated;
  if (terminated?.exitCode !== 1) return undefined;
  return parseApprovalRequiredMessage(terminated.message)?.tags;
}

/** Evaluate a failed migration step into either a validated approval-required cause or generic. */
export function evaluateMigrationFailure(params: {
  step: K8sObject;
  fetchedRevision: string | undefined;
  workloads: K8sObject[];
  migrationPods: unknown;
  fluxNamespace: string;
  commitOfImage: (image: string | undefined) => string;
}): MigrationFailureEvaluation {
  const { step, fetchedRevision, workloads, migrationPods, fluxNamespace, commitOfImage } = params;
  if (!isCurrentMigrationHealthFailure(step, fetchedRevision)) {
    return { kind: "generic", services: [] };
  }

  const { jobs, ambiguous } = findCurrentFailedMigrationJobs(
    step,
    workloads,
    fluxNamespace,
    commitOfImage
  );
  if (ambiguous || jobs.length === 0) {
    return { kind: "generic", services: [] };
  }

  const genericServices = [...jobs]
    .sort((a, b) => a.service.localeCompare(b.service))
    .map(({ service, commit }) => ({ service, commit }));

  const pods = asObjects(migrationPods);
  if (!pods) return { kind: "generic", services: genericServices };

  const approved: { service: MigrationServiceName; commit: string; tags: string[] }[] = [];
  for (const job of jobs) {
    const tags = extractValidatedTagsForJob(job, pods);
    if (!tags) return { kind: "generic", services: genericServices };
    approved.push({ service: job.service, commit: job.commit, tags });
  }

  approved.sort((a, b) => a.service.localeCompare(b.service));
  const causeKey = approved.map((entry) => `${entry.service}:${entry.tags.join(",")}`).join(";");
  return { kind: "approval-required", services: approved, causeKey };
}

/** Build the alarm finding for a failed migration step without leaking raw error text. */
export function buildMigrationFailureFinding(params: {
  evaluation: MigrationFailureEvaluation;
  attempted: string | undefined;
  applied: string | undefined;
  refusedTitle: string;
  notFollowingTitle: string;
}): { key: string; title: string; afterMs: number; text: string } {
  const { evaluation, attempted, applied, refusedTitle, notFollowingTitle } = params;
  const isNew = attempted !== applied;
  const revision = migrationRevision(attempted) ?? "unknown";
  const revisionClause = isNew
    ? `Minsky-Infra was tried at commit ${safeShortRevision(attempted)}. The cluster runs ${safeShortRevision(applied)}.`
    : `It fails at commit ${safeShortRevision(applied)} of Minsky-Infra, which was running.`;

  if (evaluation.kind === "approval-required") {
    const perServiceBudget = Math.max(
      60,
      Math.floor(MAX_TAG_LIST_CHARS / evaluation.services.length)
    );
    const parts = evaluation.services.map(
      ({ service, commit, tags }) =>
        `The database migration for ${service} (commit ${commit}) waits for approval before applying: ${formatMigrationTags(tags, perServiceBudget)}.`
    );
    return {
      key: `refused:${MIGRATION_STEP}:${revision}:approval:${evaluation.causeKey}`,
      title: MIGRATION_APPROVAL_TITLE,
      afterMs: 0,
      text: [...parts, "The old version keeps running.", revisionClause].join(" "),
    };
  }

  const lead =
    evaluation.services.length > 0
      ? evaluation.services
          .map(
            ({ service, commit }) =>
              `The database migration for ${service} (commit ${commit}) failed.`
          )
          .join(" ")
      : "The database migration failed.";

  return {
    key: `refused:${MIGRATION_STEP}:${revision}:generic`,
    title: isNew ? refusedTitle : notFollowingTitle,
    afterMs: 0,
    text: [lead, "The old version keeps running.", revisionClause].join(" "),
  };
}
