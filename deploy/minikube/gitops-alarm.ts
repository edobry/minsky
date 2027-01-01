#!/usr/bin/env bun
/**
 * Tell the phone when the cluster stops following its Git repository, or when a new version
 * does not come up.
 *
 * Flux in the cluster follows the repository (its `flux/follow.yaml`). A Mac job, installed
 * with the cluster's other jobs, runs `look` once a minute. It asks the cluster with `kubectl`,
 * read only, and sends one message per problem and one when everything is fine again. It needs
 * neither Minsky, nor Cockpit, nor access to the repository. GITOPS-ALARM.md says what counts.
 *
 * `judge` only reads and `note` only remembers. Sending is the backup alarm's (`deliver`,
 * `sender`), so the judging can move elsewhere without it.
 *
 *   look <home> <profile> [--stand-in FILE]   one look, what the job runs
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { safeTruncate } from "../../packages/shared/src/safe-truncate";
import {
  clock,
  deliver,
  keeper,
  lookJob,
  LOOKS,
  MINUTE,
  readJson,
  say,
  SECOND,
  sender,
  SLEPT,
  WAITING,
  type Message,
  type Outbox,
} from "./backup-alarm";

import {
  buildMigrationFailureFinding,
  evaluateMigrationFailure,
  FLUX_MIGRATION_LABEL,
  MIGRATION_NAMESPACE,
  MIGRATION_STEP,
  migrationRevision,
  migrationSourceReady,
  needsMigrationPodQuery,
  resolveFollowedSteps,
  safeShortRevision,
  type K8sCondition,
  type K8sInventoryEntry,
  type K8sOwnerReference,
} from "./migration-alarm";

/** What Flux follows, as `flux/follow.yaml` of the repository names it. */
export const FOLLOWED = { namespace: "flux-system", source: "infra", steps: ["trial", "services"] };
/** Flux puts this label on everything it applies. Its value is the step. */
const STEP_LABEL = "kustomize.toolkit.fluxcd.io/name";
/** The name under which Flux owns the fields it applied. */
const FLUX = "kustomize-controller";
/** What `kubectl rollout restart` writes. It changes nothing of what runs. */
const RESTART = "spec.template.metadata.annotations.kubectl.kubernetes.io/restartedAt";
/** A step with one of these reasons only waits for something else, which is judged itself. */
const WAITS = ["DependencyNotReady", "ArtifactFailed"];
const KUBECTL_TIMEOUT = 20 * SECOND;
const LONGEST = 600;

const NOT_FOLLOWING = "Minsky: the cluster is not following Minsky-Infra";
const REFUSED = "Minsky: a new version was refused";
const UNSIGNED = "Minsky: a commit of Minsky-Infra was refused";
/** Flux's reason for a commit whose signature it does not accept. */
const BAD_SIGNATURE = "InvalidCommitSignature";
/** Flux's reasons for not having verified a commit: its signature, or a key list it cannot read. */
const UNVERIFIED = [BAD_SIGNATURE, "VerificationError"];
const BY_HAND = "Minsky: the cluster was changed by hand";
const AGAIN = "Minsky: the cluster follows Minsky-Infra again";

/** What the `kubectl` calls answered. A call that failed leaves its part out. */
export type Reading = {
  flux?: unknown;
  workloads?: unknown;
  migrationPods?: unknown;
  failure?: string;
};
export type Finding = {
  /** The same key is the same problem. It is reported once. */
  key: string;
  title: string;
  text: string;
  /** It must last this long before it is a problem. */
  afterMs: number;
  /** When this changes, the time starts again. */
  mark?: string;
};
/** For each followed Deployment, the foreign owners it had when the job first saw it. */
export type Given = Record<string, string[]>;
export type Look = { seen: boolean; paused: boolean; findings: Finding[]; given: Given };

type Condition = K8sCondition;
type Owner = { manager?: string; subresource?: string; time?: string; fieldsV1?: unknown };
type Thing = {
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
    managedFields?: Owner[];
  };
  spec?: {
    suspend?: boolean;
    timeout?: string;
    interval?: string;
    dependsOn?: { name?: string; namespace?: string }[];
    replicas?: number;
    template?: {
      metadata?: {
        labels?: Record<string, string>;
        annotations?: Record<string, string>;
      };
      spec?: { containers?: { name?: string; image?: string }[] };
    };
  };
  status?: {
    conditions?: Condition[];
    artifact?: { revision?: string };
    lastAppliedRevision?: string;
    lastAttemptedRevision?: string;
    observedGeneration?: number;
    inventory?: { entries?: K8sInventoryEntry[] };
    updatedReplicas?: number;
    availableReplicas?: number;
  };
};

const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);
const things = (answer: unknown): Thing[] | undefined => {
  const items = (answer as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items)) return undefined;
  return items.filter((item): item is Thing => typeof item === "object" && item !== null);
};
const condition = (thing: Thing, type: string) =>
  list(thing.status?.conditions).find((one) => one?.type === type);
const cut = (text: string, longest = LONGEST) =>
  text.length > longest ? `${safeTruncate(text, longest - 3, "head")}...` : text;
const said = (ready: Condition | undefined) =>
  ready?.reason || ready?.message
    ? `Flux says: ${cut([ready.reason, ready.message].filter(Boolean).join(": "), 250).replace(/\.$/, "")}.`
    : "Flux has not said why.";
const short = (revision: string | undefined) =>
  revision ? (revision.split(":").at(-1) ?? revision).slice(0, 9) : "nothing yet";

/** "65m" or "1h5m0s", as Flux writes a time, in milliseconds. */
export function duration(text: unknown): number | undefined {
  if (typeof text !== "string" || !text) return undefined;
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
  if (!parts) return undefined;
  const [, hours = "0", minutes = "0", seconds = "0"] = parts;
  return (Number(hours) * 60 + Number(minutes)) * MINUTE + Number(seconds) * SECOND;
}

/** The commit a version was built from. It ends the tag of its image. */
export function commitOf(image: string | undefined): string {
  if (!image) return "unknown";
  if (image.includes("@")) return image.split("@").at(-1) ?? image;
  const tag = (image.split("/").at(-1) ?? "").split(":").slice(1).join(":");
  const commit = /[0-9a-f]{7,40}$/.exec(tag)?.[0];
  return commit ? commit.slice(0, 9) : tag || image;
}

const listKey = (key: string) => {
  try {
    return Object.values(JSON.parse(key.slice(2)) as object).join(",");
  } catch {
    // intentional-swallow: a key that is not JSON is shown as it is written.
    return key.slice(2);
  }
};

/** The fields an owner holds, as paths: spec.replicas, spec.template.spec.containers[ops].image */
export function ownedPaths(fields: unknown, prefix = ""): string[] {
  if (typeof fields !== "object" || fields === null) return [];
  const below = Object.entries(fields).filter(([key]) => key !== ".");
  if (!below.length) return prefix ? [prefix] : [];
  return below.flatMap(([key, value]) =>
    ownedPaths(
      value,
      key.startsWith("f:")
        ? `${prefix ? `${prefix}.` : ""}${key.slice(2)}`
        : `${prefix}[${listKey(key)}]`
    )
  );
}

/**
 * Who else than Flux holds fields of what a Deployment runs. Flux takes a field back that the
 * repository names, so what stays here is what it does not put back.
 */
function foreignOwners(deployment: Thing) {
  return list(deployment.metadata?.managedFields).flatMap((owner) => {
    if (owner?.manager === FLUX || owner?.subresource === "status") return [];
    const paths = ownedPaths(owner?.fieldsV1).filter(
      (path) =>
        (path === "spec" || path.startsWith("spec.")) &&
        path !== RESTART &&
        // A count of one is what a Deployment has when nobody names a count.
        !(path === "spec.replicas" && deployment.spec?.replicas === 1)
    );
    const by = owner?.manager ?? "somebody";
    return paths.length
      ? [{ id: `${by}/${owner?.subresource ?? ""}@${owner?.time}`, by, paths }]
      : [];
  });
}

/** The services whose new version did not get through a step, in words. */
function refusedVersions(step: string, workloads: Thing[]): string[] {
  return workloads.flatMap((one) => {
    if (one.metadata?.labels?.[STEP_LABEL] !== step) return [];
    const name = one.metadata?.name ?? "without a name";
    const images = list(one.spec?.template?.spec?.containers).map((c) => commitOf(c?.image));
    const commit = [...new Set(images)].join(", ") || "unknown";
    if (one.kind === "Job") {
      const failed = condition(one, "Failed");
      if (failed?.status !== "True") return [];
      const service = one.spec?.template?.metadata?.labels?.["minsky.dev/trial"] ?? name;
      const why = [failed.reason, failed.message].filter(Boolean).join(": ") || "no reason given";
      return [
        `The new version of ${service} (commit ${commit}) failed its trial ${name}: ${cut(why, 150)}. The old version keeps running.`,
      ];
    }
    if (one.kind !== "Deployment") return [];
    const wanted = one.spec?.replicas ?? 1;
    const up =
      one.status?.observedGeneration === one.metadata?.generation &&
      (one.status?.updatedReplicas ?? 0) >= wanted &&
      (one.status?.availableReplicas ?? 0) >= wanted;
    if (up) return [];
    const reason = condition(one, "Progressing")?.reason;
    return [
      `The new version of ${name} (commit ${commit}) does not come up${reason ? `: ${reason}` : ""}. Nothing goes back by itself.`,
    ];
  });
}

/**
 * A newest commit that Flux does not take over because of its signature, or a list of trusted
 * keys that it cannot read. Flux takes only commits signed with a key in that list, and says
 * either in the repository's condition SourceVerified.
 */
function unverified(source: Thing, applied: string | undefined): Finding | undefined {
  const verified = condition(source, "SourceVerified");
  const ready = condition(source, "Ready");
  // Flux takes its own verdict away while it checks again. Ready carries the reason meanwhile.
  const fromReady =
    ready?.status === "False" && UNVERIFIED.includes(ready.reason ?? "") ? ready : undefined;
  const verdict = verified?.status === "False" ? verified : fromReady;
  if (!verdict) return undefined;
  // What the last step applied runs. What was fetched last may never have come up.
  const runs = `The cluster runs ${short(applied)}.`;
  if (verdict.reason !== BAD_SIGNATURE)
    return {
      key: "trusted-keys",
      title: NOT_FOLLOWING,
      afterMs: 0,
      text: `The cluster cannot check who signed the commits of Minsky-Infra, so it takes none over. Its list of trusted keys, the Secret trusted-keys, may be missing. ${runs} ${said(verdict)}`,
    };
  const commit = /commit '([0-9a-f]{7,40})'/.exec(verdict.message ?? "")?.[1];
  return {
    // The next refused commit is a new problem.
    key: `signature:${commit ?? "unknown"}`,
    title: UNSIGNED,
    afterMs: 0,
    text: [
      `Flux refused ${commit ? `commit ${short(commit)}` : "the newest commit"} of Minsky-Infra because of its signature, so it is not taken over.`,
      runs,
      "Only a commit signed on the Mac is taken; a merge or an edit made on GitHub is not.",
      "A signed commit on top from the Mac brings it back.",
      said(verdict),
    ].join(" "),
  };
}

/**
 * What one reading says. Nothing here knows the time or what was said before: each finding
 * carries how long it must last. Anything that cannot be read is a finding, never "all fine".
 */
export function judge(reading: Reading, given: Given = {}, followed = FOLLOWED): Look {
  const check = (text: string): Finding => ({
    key: "check",
    title: NOT_FOLLOWING,
    afterMs: 0,
    text: `Nobody can tell whether the cluster follows Minsky-Infra. ${text}`,
  });
  const flux = things(reading.flux);
  const workloads = things(reading.workloads);
  const nothing = { seen: false, paused: false, given };
  const why = reading.failure ? `: ${cut(reading.failure, 200)}` : ".";
  const unread = check(`The cluster gave no answer that can be read${why}`);
  if (!flux) return { ...nothing, findings: [unread] };

  const named = (kind: string, name: string) =>
    flux.find((one) => one.kind === kind && one.metadata?.name === name);
  const source = named("GitRepository", followed.source);
  const stepNames = resolveFollowedSteps(flux, followed);
  const steps = stepNames.flatMap((name) => {
    const step = named("Kustomization", name);
    return step ? [{ name, step }] : [];
  });
  const seen = source !== undefined;
  const missing = [
    ...(source ? [] : [followed.source]),
    ...stepNames.filter((name) => !steps.some((step) => step.name === name)),
  ];
  if (!source || missing.length)
    return {
      ...nothing,
      seen,
      findings: [check(`In ${followed.namespace}, ${missing.join(" and ")} cannot be found.`)],
    };
  if ([source, ...steps.map(({ step }) => step)].some((one) => one.spec?.suspend === true))
    return { ...nothing, seen, paused: true, findings: [] };
  // A pause is known from Flux's own objects, so it holds when only the rest was not read.
  if (!workloads) return { ...nothing, seen, findings: [unread] };

  // The limits are the cluster's own, so they cannot disagree with what Flux was told.
  const limits = steps.flatMap(({ name, step }) => {
    const timeout = duration(step.spec?.timeout ?? step.spec?.interval);
    const interval = duration(step.spec?.interval);
    return timeout === undefined || interval === undefined
      ? []
      : [{ name, step, timeout, interval }];
  });
  if (limits.length < steps.length) {
    const unread = steps.filter(({ name }) => !limits.some((limit) => limit.name === name));
    const names = unread.map(({ name }) => name).join(" and ");
    return { ...nothing, seen, findings: [check(`The time limit of ${names} cannot be read.`)] };
  }

  const findings: Finding[] = [];
  const parts = flux.filter((one) => one.kind === "Deployment");
  if (!parts.length) findings.push(check(`No part of Flux can be found in ${followed.namespace}.`));
  for (const part of parts)
    if ((part.status?.availableReplicas ?? 0) < 1)
      findings.push({
        key: `flux:${part.metadata?.name}`,
        title: NOT_FOLLOWING,
        afterMs: 0,
        text: `Flux's part ${part.metadata?.name} is not running, so nothing new is taken over.`,
      });

  const fetched = source.status?.artifact?.revision;
  const fetching = condition(source, "Ready");
  // A refused signature is its own problem and is said at once: one cause, one message.
  const refusal = unverified(source, limits.at(-1)?.step.status?.lastAppliedRevision);
  if (refusal) findings.push(refusal);
  else if (fetching?.status !== "True")
    findings.push({
      key: "source",
      title: NOT_FOLLOWING,
      // Until every step's own limit is over, no commit could have been taken over anyway.
      afterMs: limits.reduce((sum, { timeout }) => sum + timeout, 0),
      text: `The cluster cannot fetch Minsky-Infra, so no new version arrives. ${said(fetching)} The key for the repository may have expired.`,
    });

  // A step behind a troubled one is not judged: one cause, one message.
  const troubled = new Set<string>();
  let migrationFailed = false;
  for (const { name, step, timeout } of limits) {
    const before = list(step.spec?.dependsOn).map((one) => one?.name ?? "");
    const ready = condition(step, "Ready");
    const applied = step.status?.lastAppliedRevision;
    const attempted = step.status?.lastAttemptedRevision;
    if (before.some((one) => troubled.has(one))) {
      troubled.add(name);
      if (migrationFailed && before.includes(MIGRATION_STEP)) continue;
    } else if (ready?.status === "False" && !WAITS.includes(ready.reason ?? "")) {
      troubled.add(name);
      if (name === MIGRATION_STEP) {
        migrationFailed = true;
        const evaluation = evaluateMigrationFailure({
          step,
          fetchedRevision: migrationSourceReady(source) ? fetched : undefined,
          workloads,
          migrationPods: reading.migrationPods,
          fluxNamespace: followed.namespace,
          commitOfImage: commitOf,
        });
        findings.push(
          buildMigrationFailureFinding({
            evaluation,
            attempted,
            applied,
            refusedTitle: REFUSED,
            notFollowingTitle: NOT_FOLLOWING,
          })
        );
        // Missing Jobs already explain a generic failure. Send one alarm for this step.
        continue;
      } else {
        const who = refusedVersions(name, workloads);
        const isNew = attempted !== applied;
        findings.push({
          key: `refused:${name}:${attempted ?? "unknown"}`,
          title: isNew ? REFUSED : NOT_FOLLOWING,
          afterMs: 0,
          text: [
            who.length ? who.join(" ") : `Flux could not carry out the step ${name}.`,
            isNew
              ? `Minsky-Infra was tried at commit ${short(attempted)}. The cluster runs ${short(applied)}.`
              : `It fails at commit ${short(applied)} of Minsky-Infra, which was running.`,
            said(ready),
          ].join(" "),
        });
      }
    } else if (ready?.status !== "True" || (fetched !== undefined && applied !== fetched)) {
      // Also at the commit that runs: a step that is not ready is at work or stuck, and only
      // its own limit tells which. Until then it is no problem, and never "all fine".
      troubled.add(name);
      const behind = fetched !== undefined && applied !== fetched;
      if (name === MIGRATION_STEP) {
        findings.push({
          key: `behind:${name}`,
          mark: `${migrationRevision(applied)}>${migrationRevision(fetched)}`,
          title: NOT_FOLLOWING,
          afterMs: timeout,
          text: behind
            ? `The step ${name} has not taken over commit ${safeShortRevision(fetched)} of Minsky-Infra. The cluster runs ${safeShortRevision(applied)}.`
            : `The step ${name} is not ready at commit ${safeShortRevision(applied)} of Minsky-Infra.`,
        });
      } else {
        findings.push({
          key: `behind:${name}`,
          mark: `${applied}>${fetched}`,
          title: NOT_FOLLOWING,
          afterMs: timeout,
          text: behind
            ? `The step ${name} has not taken over commit ${short(fetched)} of Minsky-Infra. The cluster runs ${short(applied)}. ${said(ready)}`
            : `The step ${name} is not ready at commit ${short(applied)} of Minsky-Infra. ${said(ready)}`,
        });
      }
    }
    if (applied && !workloads.some((one) => one.metadata?.labels?.[STEP_LABEL] === name))
      findings.push(check(`Nothing that the step ${name} applied can be found.`));
  }

  const next = { ...given };
  for (const deployment of workloads) {
    const limit = limits.find(({ name }) => name === deployment.metadata?.labels?.[STEP_LABEL]);
    if (deployment.kind !== "Deployment" || !limit) continue;
    const name = deployment.metadata?.name;
    const id = `${deployment.metadata?.namespace}/${name}`;
    // Flux owns fields of whatever it applied. Without its entry the owners were not read.
    if (!list(deployment.metadata?.managedFields).some((owner) => owner?.manager === FLUX)) {
      findings.push(
        check(
          `Who holds the fields of the Deployment ${name} cannot be read, so a change by hand would not be seen.`
        )
      );
      continue;
    }
    const owners = foreignOwners(deployment);
    const known = given[id];
    // What was there when the job first saw it is taken as given, such as what installed it.
    if (!known) next[id] = owners.map((owner) => owner.id);
    const fresh = known ? owners.filter((owner) => !known.includes(owner.id)) : [];
    const changes = fresh.map(({ by, paths }) => `${paths.slice(0, 3).join(", ")} by ${by}`);
    // `kubectl scale` leaves no owner behind (seen in a test cluster), so the count is judged
    // by its value: when Flux does not hold it, the repository names none, and that means one.
    const count = deployment.spec?.replicas;
    const fluxHoldsCount = list(deployment.metadata?.managedFields).some(
      (owner) => owner?.manager === FLUX && ownedPaths(owner.fieldsV1).includes("spec.replicas")
    );
    if (count !== undefined && count !== 1 && !fluxHoldsCount)
      changes.push(`spec.replicas is ${count}, a count that Minsky-Infra does not name`);
    if (changes.length)
      findings.push({
        key: `hand:${id}`,
        title: BY_HAND,
        // Flux puts a change back at its next run, and that may start a rollout.
        afterMs: limit.interval + limit.timeout,
        text: `The Deployment ${name} was changed by hand and Flux has not put it back: ${changes.join("; ")}. It differs from what Minsky-Infra says.`,
      });
  }
  return { seen, paused: false, findings, given: next };
}

export type FollowState = Outbox & {
  /** The repository's object has been seen once. Before that there is nothing to watch. */
  started: boolean;
  seen: number | null;
  /** The findings of the last look, with the look at which each was first seen in a row. */
  watch: Record<string, { mark?: string; since: number; looks: number }>;
  /** The keys that were reported and are not over. */
  told: string[];
  since: number | null;
  /** Looks without any finding, in a row. */
  good: number;
  given: Given;
};

export const FRESH: FollowState = {
  started: false,
  seen: null,
  watch: {},
  told: [],
  since: null,
  good: 0,
  given: {},
  outbox: [],
  tries: 0,
  triedAt: 0,
};

/** Take one look into account. A message that becomes due is put into the outbox. */
export function note(before: FollowState, look: Look, nowMs: number): FollowState {
  if (!before.started && !look.seen) return before;
  // The cluster stood still while the Mac slept, so no time before the sleep counts.
  const slept = before.seen !== null && nowMs - before.seen > SLEPT;
  const earlier = slept || look.paused ? {} : before.watch;
  const state: FollowState = {
    ...before,
    started: true,
    seen: nowMs,
    given: look.given,
    watch: {},
    told: [...before.told],
    outbox: [...before.outbox],
  };
  const queue = (message: Message) => {
    state.outbox.push(message);
    if (state.outbox.length > WAITING) state.outbox.shift();
  };
  // A pause is on purpose. It says nothing, and every limit starts again after it.
  if (look.paused) return { ...state, good: 0 };

  for (const finding of look.findings) {
    const was = earlier[finding.key];
    const now =
      was && was.mark === finding.mark
        ? { ...was, looks: was.looks + 1 }
        : { mark: finding.mark, since: nowMs, looks: 1 };
    state.watch[finding.key] = now;
    const lasted = now.looks >= LOOKS && nowMs - now.since >= finding.afterMs;
    if (!lasted || state.told.includes(finding.key)) continue;
    state.told.push(finding.key);
    state.since ??= now.since;
    queue({ title: finding.title, message: cut(`Since ${clock(now.since)}. ${finding.text}`) });
  }
  if (look.findings.length) return { ...state, good: 0 };

  state.good = slept ? 1 : before.good + 1;
  if (state.told.length && state.good >= LOOKS) {
    queue({
      title: AGAIN,
      message: `It did not from ${clock(state.since ?? nowMs)} to ${clock(nowMs)}.`,
    });
    Object.assign(state, { told: [], since: null });
  }
  return state;
}

/** The Mac job, in the shape `jobs.ts` installs. */
export const gitopsAlarmJob = (s: { home: string; profile: string }) =>
  lookJob("dev.minsky.gitops-alarm", import.meta.path, s, [s.profile], ["kubectl"]);

/** The questions of one look, as `kubectl` commands. All only read. */
export function questions(home: string, profile: string) {
  const get = (...what: string[]) => [
    "kubectl",
    `--kubeconfig=${join(home, "kubeconfig")}`,
    `--context=${profile}`,
    "--request-timeout=15s",
    "get",
    ...what,
    "--output=json",
  ];
  const kinds =
    "gitrepositories.source.toolkit.fluxcd.io,kustomizations.kustomize.toolkit.fluxcd.io";
  return {
    flux: get(`--namespace=${FOLLOWED.namespace}`, `${kinds},deployments.apps`),
    // Without --show-managed-fields kubectl leaves out who holds which field.
    workloads: get(
      "--all-namespaces",
      `--selector=${STEP_LABEL}`,
      "--show-managed-fields",
      "deployments.apps,jobs.batch"
    ),
    migrationPods: get(
      `--namespace=${MIGRATION_NAMESPACE}`,
      `--selector=${FLUX_MIGRATION_LABEL}`,
      "pods"
    ),
  };
}

// Everything below only runs as a program.

/** One question to the cluster, ended after a time limit. */
async function ask(command: string[]) {
  try {
    const child = Bun.spawn(command, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: KUBECTL_TIMEOUT,
      killSignal: "SIGKILL",
    });
    const [answer, complaint, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0)
      return { failure: complaint.trim().split("\n")[0] || `kubectl ended with ${code}` };
    const read: unknown = JSON.parse(answer);
    return { answer: read };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}

async function look(home: string, profile: string, standIn: string | undefined) {
  const directory = join(home, "alarm");
  const stateFile = join(directory, "gitops.json");
  const stored = (await readJson(stateFile)) as Partial<FollowState> | undefined;
  const before: FollowState = { ...FRESH, ...stored };
  const commands = questions(home, profile);
  const [flux, workloads] = await Promise.all([ask(commands.flux), ask(commands.workloads)]);
  const baseReading: Reading = {
    flux: flux.answer,
    workloads: workloads.answer,
    failure: flux.failure ?? workloads.failure,
  };
  let migrationPods: unknown;
  if (!baseReading.failure && needsMigrationPodQuery(baseReading, FOLLOWED, commitOf)) {
    const pods = await ask(commands.migrationPods);
    migrationPods = pods.answer;
  }
  const reading: Reading = { ...baseReading, migrationPods };
  const now = Date.now();
  const state = note(before, judge(reading, before.given), now);
  // Before the cluster has ever followed a repository, the job does nothing.
  if (!state.started) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const found = (one: FollowState) => Object.keys(one.watch).sort().join(" ");
  if (found(state) !== found(before)) say(`Found: ${found(state) || "nothing wrong"}`);
  const keep = keeper<FollowState>(stateFile);
  await keep(state);
  await deliver(state, now, sender(standIn), keep);
}

if (import.meta.main) {
  const [command, home, profile, flag, standIn] = Bun.argv.slice(2);
  if (command === "look" && home && profile)
    await look(home, profile, flag === "--stand-in" ? standIn : undefined);
  else throw Error("Use look <home> <profile> [--stand-in FILE]");
}
