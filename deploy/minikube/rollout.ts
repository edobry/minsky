#!/usr/bin/env bun
/**
 * Brings merged code into the cluster: `bun rollout.ts --home DIR --profile NAME`.
 *
 * A Mac job runs this every minute ({@link rolloutJob}). For the Reviewer and for Ops it
 * compares the commit that runs with the main branch. When the merges in between change what
 * is in the image, it builds the image, starts it once beside the running one, and only then
 * swaps. Without `--execute` it says what it would do and changes nothing.
 *
 * - The image tag is the commit. What is running, what comes next and what to go back to are
 *   read from the Deployment, so a run that was cut off is continued by the next one.
 * - The build runs in Docker outside the cluster. Inside, it would share the memory limit of
 *   the node on which the database runs.
 * - The Deployment ends the old pod before it starts the new one (`Recreate`), because two
 *   Reviewers must not hold the same sign-in. The old one finishes its running reviews first.
 * - Nothing here applies a database migration. A version whose migration is missing fails its
 *   trial start and is tried again later.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { filesThatStaleTheReviewer } from "../../packages/domain/src/deployment/reviewer-restart-rule";
import { filesThatStaleTheOpsDaemon } from "../../src/commands/ops/staleness-exit";
import { CHECK_POLICY, trialPod, trialPolicies, type AppName, type PodSpec } from "./rollout-check";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const POLL_MS = 2 * SECOND;
/** How long a new version may take until it answers. Starts take 5 to 20 seconds. */
const START_MS = 3 * MINUTE;
/** A failed trial start is repeated: a missing migration may have been applied since. */
const RETRY_MS = 30 * MINUTE;
/** A cluster or network that cannot be reached is reported once it has lasted this long. */
const PATIENCE_MS = 30 * MINUTE;
const PREVIOUS = "minsky.dev/previous-image";
const PENDING = "minsky.dev/rollout-pending";
const COMMIT = /^[0-9a-f]{40}$/;
const MANIFESTS = String.raw`\.dockerignore|package\.json|bun\.lock|(?:packages|services)/[^/]+/package\.json`;

export const APPS = {
  reviewer: {
    title: "Reviewer",
    dockerfile: "services/reviewer/Dockerfile",
    port: 3000,
    service: "minsky-reviewer",
    imageInputs: new RegExp(`^(?:services/reviewer/Dockerfile|${MANIFESTS})$`),
  },
  ops: {
    title: "Ops",
    dockerfile: "Dockerfile",
    port: 48767,
    service: "minsky-ops",
    imageInputs: new RegExp(`^(?:Dockerfile|${MANIFESTS})$`),
  },
} as const;
const NAMES = Object.keys(APPS) as AppName[];

export interface Result {
  code: number;
  out: string;
  err: string;
}
export type Shell = (
  argv: string[],
  options?: { input?: string; timeoutMs?: number }
) => Promise<Result>;

export interface Failure {
  commit: string;
  at: number;
  reason: string;
  /** Failed after the swap. It would interrupt the service again, so it is not repeated. */
  final: boolean;
  told: boolean;
}
export interface Status {
  lastRun?: string;
  /** Something that keeps every service from being updated. */
  problem?: { since: number; reason: string; told: boolean };
  apps: Partial<Record<AppName, { state: string; running?: string; failure?: Failure }>>;
}

export interface World {
  shell: Shell;
  /** The changed files that a service restarts for, by the same rule as outside the cluster. */
  restartsFor: Record<AppName, (files: readonly string[]) => string[]>;
  say(text: string): void;
  /** Sends a message to the phone. False when it did not arrive. */
  tell(text: string): Promise<boolean>;
  now(): number;
  sleep(ms: number): Promise<void>;
  load(): Status;
  save(status: Status): void;
}
export interface Target {
  home: string;
  profile: string;
  namespace: string;
  repo: string;
  branch: string;
  execute: boolean;
}

interface Deployment {
  metadata: { resourceVersion: string; annotations?: Record<string, string> };
  spec: {
    replicas: number;
    selector: { matchLabels: Record<string, string> };
    template: { spec: PodSpec };
  };
}
interface Pod {
  metadata: { name: string };
  spec: PodSpec;
  status?: {
    phase?: string;
    conditions?: { type: string; status: string }[];
    containerStatuses?: { restartCount: number }[];
  };
}

/** The new version is at fault, as opposed to the cluster, the network or this program. */
class BadVersion extends Error {}

export const imageFor = (app: AppName, commit: string) =>
  `docker.io/library/minsky-${app}:${commit}`;
export function commitOf(image: string): string | undefined {
  const tag = image.slice(image.lastIndexOf(":") + 1);
  return COMMIT.test(tag) ? tag : undefined;
}
const lastLines = (text: string, count: number) => text.trim().split("\n").slice(-count).join("\n");
const short = (commit: string) => commit.slice(0, 9);
const imageOf = (spec: PodSpec) => spec.containers[0].image;

export class Rollout {
  constructor(
    private readonly world: World,
    private readonly target: Target
  ) {}

  private async run(argv: string[], options?: Parameters<Shell>[1]): Promise<string> {
    const { code, out, err } = await this.world.shell(argv, options);
    if (code !== 0)
      throw new Error(`${argv.slice(0, 6).join(" ")} failed (${code}): ${lastLines(err, 6)}`);
    return out;
  }
  private kubectl(...args: string[]): string[] {
    const { home, profile, namespace } = this.target;
    const place = [`--kubeconfig=${home}/kubeconfig`, `--context=${profile}`];
    return ["kubectl", ...place, `--namespace=${namespace}`, ...args];
  }
  private minikube(...args: string[]): string[] {
    const { home, profile } = this.target;
    return ["env", `MINIKUBE_HOME=${home}/minikube`, "minikube", ...args, `--profile=${profile}`];
  }
  private git(...args: string[]): string[] {
    return ["git", "-C", this.target.repo, ...args];
  }

  private async deployment(app: AppName): Promise<Deployment | undefined> {
    const out = await this.run(
      this.kubectl("get", "deployment", app, "--ignore-not-found", "-o", "json")
    );
    return out.trim() ? (JSON.parse(out) as Deployment) : undefined;
  }
  private async pods(live: Deployment): Promise<Pod[]> {
    const labels = Object.entries(live.spec.selector.matchLabels).map((pair) => pair.join("="));
    const out = await this.run(
      this.kubectl("get", "pods", `--selector=${labels.join(",")}`, "-o", "json")
    );
    return (JSON.parse(out) as { items: Pod[] }).items;
  }

  /** The commit a pod reports, or undefined while it does not answer as this service. */
  private async reportedCommit(app: AppName, pod: string): Promise<string | undefined> {
    const { port, service } = APPS[app];
    const code = `const r=await fetch("http://127.0.0.1:${port}/health");console.log(JSON.stringify(await r.json()))`;
    const { code: exit, out } = await this.world.shell(
      this.kubectl("exec", pod, "-c", app, "--", "bun", "-e", code),
      { timeoutMs: 20 * SECOND }
    );
    if (exit !== 0) return undefined;
    try {
      const body = JSON.parse(out) as { service?: string; commit?: string };
      return body.service === service ? body.commit : undefined;
    } catch {
      // intentional-swallow: an answer that is not JSON means "not this service yet".
      return undefined;
    }
  }

  /** What changed in the image between two commits. Undefined: git cannot tell. */
  private async changes(app: AppName, from: string, to: string): Promise<string[] | undefined> {
    const { code, out } = await this.world.shell(
      this.git("diff", "--name-only", "--no-renames", "-z", from, to, "--")
    );
    if (code !== 0) return undefined;
    const files = out.split("\0").filter(Boolean);
    const restarts = new Set(this.world.restartsFor[app](files));
    return files.filter((file) => restarts.has(file) || APPS[app].imageInputs.test(file));
  }

  private async build(app: AppName, commit: string): Promise<void> {
    const image = imageFor(app, commit);
    const loaded = await this.run(this.minikube("image", "ls"));
    if (loaded.split("\n").includes(image)) return;
    const script = `git -C "$1" archive "$2" | docker build --file "$3" --build-arg "MINSKY_BUILD_COMMIT=$2" --tag "$4" -`;
    const names = [this.target.repo, commit, APPS[app].dockerfile, image];
    const result = await this.world.shell(["/bin/sh", "-c", script, "build", ...names], {
      timeoutMs: 20 * MINUTE,
    });
    if (result.code !== 0) {
      this.world.say(lastLines(result.err, 40));
      throw new BadVersion("the image could not be built");
    }
    try {
      await this.run(this.minikube("image", "load", image), { timeoutMs: 10 * MINUTE });
    } finally {
      // The cluster has its own copy. Docker's build cache keeps the next build short.
      await this.world.shell(["docker", "image", "rm", image]);
    }
  }

  /** Start the new image beside the running one. Throws when it does not come up. */
  private async trial(app: AppName, live: Deployment, commit: string): Promise<void> {
    const name = `${app}-check`;
    const remove = this.kubectl("delete", "pod", name, "--ignore-not-found", "--wait=true");
    await this.run(remove);
    await this.run(this.kubectl("apply", "-f", "-"), { input: JSON.stringify(trialPolicies()) });
    try {
      const pod = trialPod(app, name, live.spec.template.spec, imageFor(app, commit));
      await this.run(this.kubectl("create", "-f", "-"), { input: JSON.stringify(pod) });
      const deadline = this.world.now() + START_MS;
      while (this.world.now() < deadline) {
        if ((await this.reportedCommit(app, name)) === commit) return;
        const state = JSON.parse(
          await this.run(this.kubectl("get", "pod", name, "-o", "json"))
        ) as Pod;
        if (state.status?.phase === "Failed" || state.status?.phase === "Succeeded") break;
        await this.world.sleep(POLL_MS);
      }
      const { out } = await this.world.shell(this.kubectl("logs", name, "--tail=40"));
      this.world.say(`Log of the trial start:\n${out}`);
      const pending = /(\d+) pending migration/.exec(out);
      throw new BadVersion(
        pending
          ? `the database still lacks ${pending[1]} migration(s) that it needs`
          : "it did not come up in its trial start"
      );
    } finally {
      await this.world.shell(remove);
      await this.world.shell(
        this.kubectl("delete", "networkpolicy", CHECK_POLICY, `${CHECK_POLICY}-db`)
      );
    }
  }

  private async setImage(app: AppName, live: Deployment, image: string, notes: object) {
    const patch = {
      // Refused when somebody else changed the Deployment since it was read.
      metadata: { resourceVersion: live.metadata.resourceVersion, annotations: notes },
      spec: { template: { spec: { containers: [{ name: app, image }] } } },
    };
    await this.run(this.kubectl("patch", "deployment", app, "-p", JSON.stringify(patch)));
  }

  /** Wait until the old pod has finished its work and the new one answers. */
  private async arrives(app: AppName, live: Deployment, image: string): Promise<boolean> {
    const commit = commitOf(image);
    const grace = (live.spec.template.spec.terminationGracePeriodSeconds ?? 30) * SECOND;
    const oldEnds = this.world.now() + grace + MINUTE;
    let deadline: number | undefined;
    for (;;) {
      const pods = await this.pods(live);
      const leaving = pods.some((pod) => imageOf(pod.spec) !== image);
      if (leaving && this.world.now() < oldEnds) {
        await this.world.sleep(POLL_MS);
        continue;
      }
      deadline ??= this.world.now() + START_MS;
      const pod = pods.find((candidate) => imageOf(candidate.spec) === image);
      const ready = pod?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
      if (pod && ready) {
        const reported = await this.reportedCommit(app, pod.metadata.name);
        if (commit === undefined || reported === commit) return true;
      }
      const restarts = pod?.status?.containerStatuses?.[0]?.restartCount ?? 0;
      if (restarts > 2 || this.world.now() > deadline) return false;
      await this.world.sleep(POLL_MS);
    }
  }

  /** The end of a swap, also of one that an earlier run began. */
  private async finish(app: AppName, status: Status): Promise<string> {
    const live = await this.deployment(app);
    if (!live) throw new Error(`Deployment ${app} is gone`);
    const image = imageOf(live.spec.template.spec);
    const previous = live.metadata.annotations?.[PREVIOUS];
    if (await this.arrives(app, live, image)) {
      const done = JSON.stringify({ metadata: { annotations: { [PENDING]: null } } });
      await this.run(this.kubectl("patch", "deployment", app, "-p", done));
      await this.removeOldImages(app, [image, previous]);
      return "current";
    }
    const commit = commitOf(image) ?? image;
    if (!previous) throw new Error(`${app} does not answer, and there is no older image`);
    // Written down first, so that a run cut off here does not try this version again.
    this.failed(app, status, commit, "it did not answer after the swap", true);
    const latest = (await this.deployment(app)) ?? live;
    await this.setImage(app, latest, previous, { [PENDING]: null });
    const back = await this.arrives(app, live, previous);
    await this.report(app, status, back ? "The old one runs again." : "The old one is not back.");
    return back ? "went back" : "down";
  }

  private failed(app: AppName, status: Status, commit: string, reason: string, final: boolean) {
    const entry = (status.apps[app] ??= { state: "" });
    const told = entry.failure?.commit === commit && entry.failure.told;
    entry.failure = { commit, at: this.world.now(), reason, final, told };
    this.world.say(`${app}: ${short(commit)}: ${reason}`);
    this.world.save(status);
  }
  private async report(app: AppName, status: Status, now: string): Promise<void> {
    const failure = status.apps[app]?.failure;
    if (!failure || failure.told) return;
    failure.told = await this.world.tell(
      `The new version of the Minsky ${APPS[app].title} (${short(failure.commit)}) is not in use: ` +
        `${failure.reason}. ${now}`
    );
    this.world.save(status);
  }

  private async removeOldImages(app: AppName, keep: (string | undefined)[]): Promise<void> {
    const listed = (await this.run(this.minikube("image", "ls"))).split("\n");
    for (const image of listed)
      if (image.startsWith(imageFor(app, "")) && !keep.includes(image))
        await this.run(this.minikube("image", "rm", image));
  }

  private async update(app: AppName, live: Deployment, status: Status): Promise<string> {
    const { execute, branch } = this.target;
    const image = imageOf(live.spec.template.spec);
    if (live.metadata.annotations?.[PENDING]) return execute ? this.finish(app, status) : "pending";

    const main = (await this.run(this.git("rev-parse", `refs/remotes/origin/${branch}`))).trim();
    // The install command names its images differently. Those say their commit when asked.
    const [pod] = await this.pods(live);
    const running = commitOf(image) ?? (pod && (await this.reportedCommit(app, pod.metadata.name)));
    const entry = (status.apps[app] ??= { state: "" });
    entry.running = running;
    const changed = running ? await this.changes(app, running, main) : undefined;
    if (changed?.length === 0) return "current";

    const failure = entry.failure;
    if (failure) {
      const since = await this.changes(app, failure.commit, main);
      const waiting = failure.final || this.world.now() - failure.at < RETRY_MS;
      if (since?.length === 0 && waiting) {
        await this.report(app, status, "The old one keeps running.");
        return "waiting for a fix";
      }
      // The same fault under a newer commit is not news.
      if (since?.length === 0) failure.commit = main;
    }
    const settings = live.spec.template.spec.containers[0].env;
    const verifies = settings.some(
      ({ name, value }) => name === "MINSKY_REVIEWER_MIGRATIONS" && value === "verify"
    );
    if (app === "reviewer" && !verifies)
      throw new Error("the Reviewer would apply migrations itself; set it to verify them only");

    this.world.say(
      `${app}: ${running ? short(running) : "unknown"} -> ${short(main)}, ` +
        `${changed?.length ?? "unknown"} changed file(s)`
    );
    if (!execute) return "would update";
    const started = this.world.now();
    try {
      await this.build(app, main);
      await this.trial(app, live, main);
    } catch (error) {
      if (!(error instanceof BadVersion)) throw error;
      this.failed(app, status, main, error.message, false);
      await this.report(app, status, "The old one keeps running.");
      return "waiting for a fix";
    }
    const checked = this.world.now();
    await this.setImage(app, live, imageFor(app, main), { [PREVIOUS]: image, [PENDING]: main });
    const state = await this.finish(app, status);
    if (state === "current") {
      delete entry.failure;
      entry.running = main;
      const seconds = (from: number) => Math.round((this.world.now() - from) / SECOND);
      this.world.say(
        `${app}: runs ${short(main)} after ${seconds(started)} s, ${seconds(checked)} s of them for the swap`
      );
    }
    return state;
  }

  async once(): Promise<Status> {
    const { world, target } = this;
    const status = world.load();
    const troubles: string[] = [];
    const attempt = async (what: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        const reason = `${what}: ${error instanceof Error ? error.message : String(error)}`;
        world.say(reason);
        troubles.push(reason);
      }
    };
    const live: Partial<Record<AppName, Deployment>> = {};
    for (const app of NAMES)
      await attempt(app, async () => {
        const found = await this.deployment(app);
        if (found && found.spec.replicas > 0) live[app] = found;
        else status.apps[app] = { ...status.apps[app], state: "not in this cluster" };
      });
    // Without the newest commit an older one that is already here may still be due.
    if (Object.keys(live).length > 0)
      await attempt("Fetching the main branch", async () => {
        const quiet = ["fetch", "--quiet", "--no-write-fetch-head"];
        await this.run(this.git(...quiet, "origin", target.branch), { timeoutMs: 2 * MINUTE });
      });
    for (const app of NAMES)
      await attempt(app, async () => {
        const found = live[app];
        if (!found) return;
        const state = await this.update(app, found, status);
        status.apps[app] = { ...status.apps[app], state };
      });
    await this.lastingProblem(status, troubles);
    status.lastRun = new Date(world.now()).toISOString();
    if (target.execute) world.save(status);
    return status;
  }

  private async lastingProblem(status: Status, troubles: string[]): Promise<void> {
    if (troubles.length === 0) {
      delete status.problem;
      return;
    }
    const reason = troubles.join("\n").slice(0, 600);
    status.problem = { since: this.world.now(), told: false, ...status.problem, reason };
    const lasted = this.world.now() - status.problem.since;
    if (!this.target.execute || status.problem.told || lasted < PATIENCE_MS) return;
    status.problem.told = await this.world.tell(
      "New Minsky versions have not reached the cluster on this Mac for half an hour. What runs " +
        `keeps running. Details: ${this.target.home}/rollout.json`
    );
  }
}

const shell: Shell = async (argv, { input, timeoutMs = MINUTE } = {}) => {
  const child = Bun.spawn(argv, {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
};

async function phone(text: string): Promise<boolean> {
  const channel = await import("../../packages/domain/src/notify/principal-channel");
  const deps = channel.createRealPrincipalChannelDeps();
  return (await channel.notifyPrincipal({ message: text, deps })).delivered;
}

/** The Mac job that keeps the cluster up to date. The install command sets it up. */
export const rolloutJob = (settings: { home: string; profile: string }) => ({
  label: "dev.minsky.rollout",
  program: [
    ...[process.execPath, import.meta.path, "--execute", "--phone"],
    ...["--home", settings.home, "--profile", settings.profile],
  ],
  everySeconds: 60,
  // For git, docker, minikube and kubectl, and for pulumi, which knows the phone's address.
  environment: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" },
});

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      profile: { type: "string" },
      namespace: { type: "string", default: "local-minsky" },
      repo: { type: "string", default: resolve(import.meta.dir, "../..") },
      branch: { type: "string", default: "main" },
      phone: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
    },
  });
  if (!values.home || !values.profile) throw new Error("--home and --profile are required");
  const target = { ...values, home: resolve(values.home), profile: values.profile };
  const file = `${target.home}/rollout.json`;
  const say = (text: string) => void process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const world: World = {
    shell,
    restartsFor: { reviewer: filesThatStaleTheReviewer, ops: filesThatStaleTheOpsDaemon },
    say,
    tell: async (text) => {
      say(`Message: ${text}`);
      return values.phone ? phone(text) : true;
    },
    now: Date.now,
    sleep: Bun.sleep,
    load: () =>
      existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Status) : { apps: {} },
    save: (status) => {
      writeFileSync(`${file}.new`, `${JSON.stringify(status, null, 2)}\n`);
      renameSync(`${file}.new`, file);
    },
  };
  // Without a cluster there is nothing to do, and nothing wrong.
  if (existsSync(`${target.home}/kubeconfig`)) {
    const { apps } = await new Rollout(world, target).once();
    for (const [app, { state, running }] of Object.entries(apps))
      if (!target.execute) say(`${app}: ${state}${running ? `, runs ${running}` : ""}`);
  }
}
