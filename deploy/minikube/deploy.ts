#!/usr/bin/env bun
/**
 * Brings one image of the Reviewer or of Ops into the cluster:
 *
 *   bun deploy.ts --home DIR --profile NAME --service reviewer --image IMAGE [--execute]
 *
 * Without `--execute` it says what would change. With it:
 *
 * 1. A trial pod downloads the image and starts it beside the running version (`trial.ts`).
 *    If it does not come up, the command ends here and nothing has changed.
 * 2. A Job applies the version's pending database changes (`migration-job.ts`). If it fails, for
 *    example because a change lacks the operator's yes, the command ends here and the running
 *    version goes on.
 * 3. The manifest from `service.ts` replaces the live one. Kubernetes stops the old pod first
 *    (`Recreate`), because two Reviewers must not hold the same sign-in. The old Reviewer
 *    records new requests for its successor and finishes its running reviews.
 * 4. If the new version does not answer within {@link START_MS}, the old one is put back.
 *
 * It can be cut off and repeated at any point: what a swap replaced is written down before
 * it. It exits with 0 only when the image runs.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { MIGRATION_LABEL, migrationJob } from "./migration-job";
import { ReleaseAttempt, type Receipt } from "./release-attempt";
import {
  NAMESPACE,
  renderService,
  serviceName,
  type Deployment,
  type PodSpec,
  type ServiceName,
} from "./service";
import { databasePolicies, HEALTH, trialPod } from "./trial";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const POLL_MS = 2 * SECOND;
/** How long a started version may take until it answers. Usually 5 to 20 seconds. */
export const START_MS = 3 * MINUTE;
/**
 * For the download of an image, 800 to 900 MB, and for the claude program with its 350 MB,
 * which gives up after five and a half minutes.
 */
const PREPARE_MS = 20 * MINUTE;

export interface Result {
  code: number;
  out: string;
  err: string;
}
/** A swap that began and has not been judged yet. */
export interface Swap {
  image: string;
  /** Older notes have no rollout identity. They can still finish a healthy retry. */
  rollout?: { uid: string; generation: number; revision: string };
  /** The unverified image still selected if the next replace never reached Kubernetes. */
  replacing?: { image: string; generation: number };
  /** What ran before: its image, and the revision of the Deployment to go back to. */
  before: string;
  revision: string;
}
function isDeleting({ metadata }: Deployment): boolean {
  return "deletionTimestamp" in metadata && metadata.deletionTimestamp != null;
}

interface ReplicaSet {
  metadata: {
    annotations?: Record<string, string>;
    ownerReferences?: { uid: string; controller?: boolean }[];
    deletionTimestamp?: string;
  };
  spec: {
    template: {
      metadata?: { labels?: Record<string, string> };
      spec: PodSpec;
    };
  };
}

export interface World {
  attemptId(): string;
  shell(argv: string[], input?: string): Promise<Result>;
  /** The swap of this service that an earlier run did not finish. */
  unfinished(): Swap | undefined;
  remember(swap: Swap | undefined): void;
  say(text: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}
export interface Target {
  home: string;
  profile: string;
  service: ServiceName;
  image: string;
}
interface ContainerStatus {
  restartCount?: number;
  state?: { waiting?: { reason?: string; message?: string }; running?: object };
}
interface Pod extends Receipt {
  status?: {
    phase?: string;
    conditions?: { type: string; status: string }[];
    initContainerStatuses?: ContainerStatus[];
    containerStatuses?: ContainerStatus[];
  };
}
interface Job extends Receipt {
  status?: { conditions?: { type: string; status: string; reason?: string }[] };
}
/** Reasons that waiting does not cure: the image, or a setting or Secret that is missing. */
const CANNOT_START = /^(ErrImage|ImagePull|InvalidImage|CreateContainer(Config)?Error)/;
const REVISION = "deployment.kubernetes.io/revision";
/** A new version that has ended this often will not come up. */
const RESTARTS = 3;

const imageOf = (spec: PodSpec) => spec.containers[0].image;

function stillPending(note: Swap, live: Deployment): boolean {
  const { uid, generation, annotations } = live.metadata;
  const running = imageOf(live.spec.template.spec);
  const { rollout, replacing } = note;
  if (!rollout) return note.image === running;
  if (uid !== rollout.uid || !generation) return false;
  if (replacing?.image === running && replacing.generation === generation) return true;
  // A controller write of the revision annotation can advance generation again.
  return (
    note.image === running &&
    (generation === rollout.generation ||
      (generation === rollout.generation + 1 && annotations?.[REVISION] === rollout.revision))
  );
}

/** Where two manifests differ, by path. Lists of settings are compared by name. */
export function differences(live: unknown, next: unknown, path = ""): string[] {
  if (Bun.deepEquals(live, next)) return [];
  const byName = (value: unknown) =>
    Array.isArray(value) && value.every((item) => typeof item?.name === "string")
      ? Object.fromEntries(value.map((item) => [item.name, item]))
      : value;
  const [a, b] = [byName(live), byName(next)];
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(a) || !isObject(b)) return [path];
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return keys.flatMap((key) => differences(a[key], b[key], path ? `${path}.${key}` : key));
}

export class Deploy {
  constructor(
    private readonly world: World,
    private readonly target: Target
  ) {}

  private kubectl(...args: string[]): string[] {
    const { home, profile } = this.target;
    const place = [`--kubeconfig=${home}/kubeconfig`, `--context=${profile}`];
    return ["kubectl", ...place, `--namespace=${NAMESPACE}`, ...args];
  }
  private async run(argv: string[], input?: string): Promise<string> {
    const { code, out, err } = await this.world.shell(argv, input);
    if (code !== 0) throw new Error(`${argv.slice(4, 8).join(" ")} failed: ${err.trim()}`);
    return out;
  }
  private async read<T>(...args: string[]): Promise<T | undefined> {
    const out = await this.run(this.kubectl("get", ...args, "--ignore-not-found", "-o", "json"));
    return out.trim() ? (JSON.parse(out) as T) : undefined;
  }

  /** Whether a pod answers as this service. */
  private async answers(pod: string): Promise<{ commit?: string } | undefined> {
    const { service } = this.target;
    const { port, name } = HEALTH[service];
    const code = `const r=await fetch("http://127.0.0.1:${port}/health");console.log(JSON.stringify(await r.json()))`;
    const { code: exit, out } = await this.world.shell(
      this.kubectl("exec", pod, `--container=${service}`, "--", "bun", "-e", code)
    );
    if (exit !== 0) return undefined;
    try {
      const body = JSON.parse(out) as { service?: string; commit?: string };
      return body.service === name ? body : undefined;
    } catch {
      // intentional-swallow: an answer that is not JSON means "not this service yet".
      return undefined;
    }
  }

  private async sayLastLines(pod: string): Promise<void> {
    // A refused database change says in some 25 lines why, and how to get the operator's yes.
    const logs = this.kubectl("logs", pod, "--all-containers", "--tail=40");
    const { out, err } = await this.world.shell(logs);
    this.world.say(`Its last lines:\n${out || err}`);
  }

  private attempt(phase: "trial" | "migrate") {
    const attempt = new ReleaseAttempt(
      this.target.service,
      phase,
      this.world.attemptId(),
      NAMESPACE,
      (args, body) => this.world.shell(this.kubectl(...args), body),
      (line) => this.world.say(line)
    );
    this.world.say(`${phase === "trial" ? "Trial Pod" : "Migration Job"} ${attempt.name}`);
    return attempt;
  }

  /** Start the new version beside the running one. Returns what is wrong with it, or nothing. */
  private async trial(manifest: Deployment): Promise<string | undefined> {
    const attempt = this.attempt("trial");
    const pod = trialPod(this.target.service, manifest);
    const { name } = attempt;
    const labels = { ...pod.metadata.labels, ...attempt.labels };
    try {
      for (const rule of databasePolicies(name, labels).items) await attempt.create(rule);
      const owns = await attempt.create({
        ...pod,
        metadata: { name, labels },
        spec: { ...pod.spec, activeDeadlineSeconds: (PREPARE_MS + START_MS) / SECOND },
      });
      const readTrial = async () => {
        const current = await this.read<Pod>("pod", name);
        if (!current || !owns(current))
          throw new Error(`Cannot confirm trial identity for ${name}`);
        return current;
      };
      let deadline = this.world.now() + PREPARE_MS;
      let started = false;
      while (this.world.now() < deadline) {
        const { status } = await readTrial();
        const state = status?.containerStatuses?.[0]?.state;
        const { reason = "", message = "" } = state?.waiting ?? {};
        if (CANNOT_START.test(reason)) return `it cannot start (${reason}: ${message})`;
        const ended = status?.phase === "Failed" || status?.phase === "Succeeded";
        if ((state?.running || ended) && !started) {
          started = true;
          deadline = this.world.now() + START_MS;
        }
        if (ended) break;
        if (started && (await this.answers(name))) {
          await readTrial();
          return undefined;
        }
        await this.world.sleep(POLL_MS);
      }
      await this.sayLastLines(name);
      return started ? "it does not come up" : "it did not start";
    } finally {
      await attempt.cleanup();
    }
  }

  /**
   * Apply the new version's database changes while the old one runs. Returns what went wrong, or
   * nothing. Each retry starts its own Job. The database still serializes migrations.
   */
  private async migrate(manifest: Deployment): Promise<string | undefined> {
    const { service } = this.target;
    const job = migrationJob(service, manifest);
    const attempt = this.attempt("migrate");
    const { name } = attempt;
    const labels = { ...job.metadata.labels, ...attempt.labels };
    const own = `--selector=${MIGRATION_LABEL}=${service},${attempt.selector}`;
    try {
      for (const rule of databasePolicies(name, labels).items) await attempt.create(rule);
      job.metadata = { name, labels };
      job.spec.template.metadata.labels = labels;
      const owns = await attempt.create(job);
      const deadline = this.world.now() + job.spec.activeDeadlineSeconds * SECOND + MINUTE;
      for (; this.world.now() < deadline; await this.world.sleep(POLL_MS)) {
        // Asked again when the cluster does not answer: the Job goes on meanwhile.
        const live = await this.read<Job>("job", job.metadata.name).catch(() => undefined);
        if (live && !owns(live))
          throw new Error(
            `Cannot confirm Job identity for ${name}. Check the database before retrying.`
          );
        const over = live?.status?.conditions?.find(
          ({ type, status }) => status === "True" && (type === "Complete" || type === "Failed")
        );
        if (over?.type === "Complete") return undefined;
        if (over) {
          await this.sayLastLines(own);
          return `the Job for its database changes failed (${over.reason})`;
        }
        const pods = await this.read<{ items: Pod[] }>("pods", own).catch(() => undefined);
        const { reason = "", message = "" } =
          pods?.items[0]?.status?.containerStatuses?.[0]?.state?.waiting ?? {};
        if (CANNOT_START.test(reason))
          return `the Job for its database changes cannot start (${reason}: ${message})`;
      }
      await this.sayLastLines(own);
      return "the Job for its database changes did not end with a confirmed result. Check the schema";
    } finally {
      await attempt.cleanup();
    }
  }

  /**
   * Wait until the old pod has finished its work and the new one answers. The new pod does not
   * exist before the old one is gone, so `updatedReplicas` tells the two apart.
   *
   * This can take half an hour. A question that the cluster does not answer is asked again
   * until the time is up, because giving up here would leave a bad version in place.
   */
  private async arrives(grace: number): Promise<{ commit?: string } | false> {
    const { service } = this.target;
    const { world } = this;
    const oldEnds = world.now() + grace * SECOND + MINUTE;
    let deadline: number | undefined;
    let prepared = false;
    for (; world.now() < (deadline ?? oldEnds); await world.sleep(POLL_MS)) {
      const live = await this.read<Deployment>("deployment", service).catch(() => undefined);
      const { status = {}, metadata } = live ?? {};
      const isNew = (status.observedGeneration ?? 0) >= (metadata?.generation ?? Infinity);
      if (!isNew || !status.updatedReplicas) continue;
      deadline ??= world.now() + PREPARE_MS;
      const answer = status.readyReplicas && (await this.answers(`deployment/${service}`));
      if (answer) return answer;
      const pods = this.read<{ items: Pod[] }>("pods", `--selector=app=${service}`);
      const { items } = (await pods.catch(() => undefined)) ?? { items: [] };
      const states = items.flatMap(({ status: pod }) => [
        ...(pod?.initContainerStatuses ?? []),
        ...(pod?.containerStatuses ?? []),
      ]);
      if (states.some(({ restartCount = 0 }) => restartCount >= RESTARTS)) return false;
      if (states.some(({ state }) => CANNOT_START.test(state?.waiting?.reason ?? ""))) return false;
      // Its init container fetches claude. The time to start begins when that is done.
      const done = items.some(({ status: pod }) =>
        pod?.conditions?.some((c) => c.type === "Initialized" && c.status === "True")
      );
      if (done && !prepared) {
        prepared = true;
        deadline = world.now() + START_MS;
      }
    }
    return false;
  }

  /** Remove this service's images in the cluster, except the running one and the one before. */
  private async removeOldImages(keep: string[]): Promise<void> {
    const { home, profile, image } = this.target;
    const minikube = (...args: string[]) => [
      ...["env", `MINIKUBE_HOME=${home}/minikube`, "minikube"],
      ...[...args, `--profile=${profile}`],
    ];
    const listed = JSON.parse(await this.run(minikube("image", "ls", "--format=json"))) as {
      id: string;
      repoTags?: string[];
    }[];
    const name = (tag: string) => tag.replace("docker.io/library/", "");
    const kept = new Set(keep.map(name));
    // Removing one name removes the image itself, also when it has a second name.
    const keptIds = new Set(
      listed.filter(({ repoTags = [] }) => repoTags.some((t) => kept.has(name(t)))).map((i) => i.id)
    );
    const repository = image.slice(0, image.lastIndexOf(":") + 1);
    for (const { id, repoTags = [] } of listed)
      if (!keptIds.has(id) && repoTags.length && repoTags.every((t) => t.startsWith(repository)))
        await this.world.shell(minikube("image", "rm", repoTags[0]));
  }

  /** A revision number alone is not enough. An undo can renumber a ReplicaSet. */
  private async verifyPredecessor(uid: string, revision: string, before: string) {
    const history = await this.read<{ items: ReplicaSet[] }>("replicasets");
    const matches = history?.items.filter(
      ({ metadata }) =>
        metadata.annotations?.[REVISION] === revision &&
        metadata.ownerReferences?.some((owner) => owner.controller && owner.uid === uid)
    );
    if (
      matches?.length !== 1 ||
      matches[0].metadata.deletionTimestamp ||
      imageOf(matches[0].spec.template.spec) !== before
    )
      throw new Error(`Cannot verify rollback revision ${revision} for ${this.target.service}`);
    const { template } = matches[0].spec;
    // The ReplicaSet controller adds this label. The Deployment template must not inherit it.
    delete template.metadata?.labels?.["pod-template-hash"];
    return template;
  }

  async once(execute: boolean): Promise<boolean> {
    const { world, target } = this;
    const { service, image } = target;
    const manifest = renderService(service, image);
    // Left out of the printed manifest. `replace` would fill in the same.
    manifest.spec.replicas = 1;
    const live = await this.read<Deployment>("deployment", service);
    if (!live) throw new Error(`There is no Deployment ${service} in this cluster`);
    if (live.spec.replicas === 0)
      throw new Error(`${service} is switched off in this cluster, so it is not deployed`);
    const text = JSON.stringify(manifest);
    // What the cluster would make of it, with every default filled in.
    const next = JSON.parse(
      await this.run(this.kubectl("replace", "--dry-run=server", "-o", "json", "-f", "-"), text)
    ) as Deployment;
    const running = imageOf(live.spec.template.spec);
    const changes = differences(live.spec, next.spec);
    const unfinished = world.unfinished();
    world.say(`${service}: ${running} -> ${image}`);
    for (const path of changes) world.say(`  changes ${path}`);
    if (!execute) {
      world.say(changes.length ? "Nothing was changed. Add --execute." : "Nothing to change.");
      return true;
    }
    // An unfinished image has not proved itself. If someone restored another image
    // instead, its ReplicaSet now has a new revision and the old note is stale.
    const pending = unfinished && stillPending(unfinished, live) ? unfinished : undefined;
    if (!changes.length && !pending) {
      const answer = await this.answers(`deployment/${service}`);
      world.say(answer ? `It runs already.` : `It is in use, but does not answer.`);
      return Boolean(answer);
    }
    const before = pending ? pending.before : running;
    let active = pending;
    let expectedNote = pending;
    // Zero asks kubectl to choose a previous version, possibly an untested one.
    const rollbackRevision = (revision: string | undefined) => {
      if (!revision || !/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision)))
        throw new Error(`Cannot determine a safe rollback revision for ${service}`);
      return revision;
    };
    const began = world.now();
    const seconds = (from: number) => Math.round((world.now() - from) / SECOND);
    if (changes.length > 0) {
      const fault = await this.trial(manifest);
      if (fault) {
        world.say(`Not deployed: ${fault}. ${running} stays in use, nothing was changed.`);
        return false;
      }
      world.say(`The trial start worked after ${seconds(began)} s.`);
      // A migration can commit even if the swap is refused. Check both boundaries.
      const verifySwap = async () => {
        const current = await this.read<Deployment>("deployment", service);
        if (current && isDeleting(current))
          throw new Error(`Cannot deploy ${service} while its Deployment is being deleted`);
        const uid = current?.metadata.uid;
        const generation = current?.metadata.generation;
        const resourceVersion = current?.metadata.resourceVersion;
        if (
          !current ||
          typeof uid !== "string" ||
          !uid ||
          uid !== live.metadata.uid ||
          !generation ||
          generation !== live.metadata.generation ||
          current.status?.observedGeneration !== generation ||
          !Bun.deepEquals(current.spec, live.spec) ||
          typeof resourceVersion !== "string" ||
          !resourceVersion
        )
          throw new Error(`Cannot confirm the current generation of ${service} after the trial`);
        const selected = rollbackRevision(current.metadata.annotations?.[REVISION]);
        const back = pending ? rollbackRevision(pending.revision) : selected;
        if (pending && !pending.rollout)
          throw new Error("Cannot verify a legacy rollback revision");
        await this.verifyPredecessor(uid, back, before);
        return { uid, generation, resourceVersion, selected, back };
      };
      await verifySwap();
      const migrating = world.now();
      const refused = await this.migrate(manifest);
      if (refused) {
        world.say(`Not deployed: ${refused}. ${running} stays in use.`);
        return false;
      }
      world.say(`The database is ready for it after ${seconds(migrating)} s.`);
      const { uid, generation, resourceVersion, selected, back } = await verifySwap();
      active = {
        before,
        revision: back,
        image,
        rollout: { uid, generation: generation + 1, revision: String(Number(selected) + 1) },
      };
      // Bind replace to the object just checked. Until it succeeds either image can be live.
      manifest.metadata.resourceVersion = resourceVersion;
      world.say(`Swapping now.`);
      expectedNote = pending ? { ...active, replacing: { image: running, generation } } : active;
      world.remember(expectedNote);
      await this.run(this.kubectl("replace", "-f", "-"), JSON.stringify(manifest));
    }
    const swapped = world.now();
    const grace = live.spec.template.spec.terminationGracePeriodSeconds ?? 30;
    const answer = await this.arrives(grace);
    if (answer) {
      // Health is answered by service name. An independent replacement can answer too.
      // For a legacy note the only identity we can pin is the one at retry start.
      const healthy = await this.read<Deployment>("deployment", service);
      const generation = healthy?.metadata.generation;
      if (
        !active ||
        !healthy ||
        isDeleting(healthy) ||
        !Bun.deepEquals(world.unfinished(), expectedNote) ||
        differences(healthy.spec, next.spec).length > 0 ||
        !live.metadata.uid ||
        healthy.metadata.uid !== live.metadata.uid ||
        !generation ||
        (!active.rollout && generation !== live.metadata.generation) ||
        healthy.status?.observedGeneration !== generation ||
        healthy.status.updatedReplicas !== 1 ||
        healthy.status.readyReplicas !== 1 ||
        imageOf(healthy.spec.template.spec) !== image ||
        !stillPending(active, healthy)
      )
        throw new Error(
          `Cannot confirm the healthy rollout of ${service}. Keeping the note and images.`
        );
      world.remember(undefined);
      world.say(
        `${service} runs ${image} (commit ${answer.commit ?? "unknown"}) after ` +
          `${seconds(began)} s, ${seconds(swapped)} s of them for the swap.`
      );
      await this.removeOldImages([before, image]).catch((error: Error) =>
        world.say(`Older images could not be removed: ${error.message}`)
      );
      return true;
    }
    await this.sayLastLines(`deployment/${service}`);
    const targetRevision = rollbackRevision(active?.revision);
    const failed = await this.read<Deployment>("deployment", service);
    const failedVersion = failed?.metadata.resourceVersion;
    if (
      typeof failedVersion !== "string" ||
      !failedVersion ||
      !active?.rollout ||
      !failed ||
      imageOf(failed.spec.template.spec) !== image ||
      !stillPending(active, failed) ||
      failed.status?.observedGeneration !== failed.metadata.generation
    )
      throw new Error(`Cannot verify the failed rollout of ${service} before undo`);
    const failedUid = active.rollout.uid;
    const template = await this.verifyPredecessor(failedUid, targetRevision, before);
    world.say(`${image} does not answer. Going back to ${before}.`);
    // The API server tests both fields in the same operation that restores the template.
    const patch = [
      { op: "test", path: "/metadata/uid", value: failedUid },
      { op: "test", path: "/metadata/resourceVersion", value: failedVersion },
      { op: "replace", path: "/spec/template", value: template },
    ];
    const command = this.kubectl(
      "patch",
      `deployment/${service}`,
      "--type=json",
      "--patch-file=/dev/stdin"
    );
    // kubectl errors can echo the patch. Keep the template out of argv and diagnostics.
    const result = await world.shell(command, JSON.stringify(patch));
    if (result.code !== 0) throw new Error(`Rollback of ${service} failed`);
    world.remember(undefined);
    const stop = manifest.spec.template.spec.terminationGracePeriodSeconds ?? 30;
    const returned = await this.arrives(stop);
    world.say(returned ? "The old version runs again." : "The old version does not answer either.");
    return false;
  }
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { values } = parseArgs({
    options: {
      ...{ home: text, profile: text, service: text, image: text },
      execute: { type: "boolean", default: false },
    },
  });
  const { home, profile, image } = values;
  if (!home || !profile || !image) throw new Error("--home, --profile and --image are required");
  const target = { home: resolve(home), profile, image, service: serviceName(values.service) };
  const note = `${target.home}/deploy-${target.service}.json`;
  const world: World = {
    attemptId: () => crypto.randomUUID(),
    unfinished: () =>
      existsSync(note) ? (JSON.parse(readFileSync(note, "utf8")) as Swap) : undefined,
    remember: (swap) => (swap ? writeFileSync(note, JSON.stringify(swap)) : rmSync(note)),
    async shell(argv, input) {
      const child = Bun.spawn(argv, {
        stdin: input === undefined ? "ignore" : new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: MINUTE,
      });
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code: await child.exited, out, err };
    },
    say: (line) => void process.stdout.write(`${line}\n`),
    now: Date.now,
    sleep: Bun.sleep,
  };
  process.exitCode = (await new Deploy(world, target).once(values.execute)) ? 0 : 1;
}
