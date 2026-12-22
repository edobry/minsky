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
 * 2. The manifest from `service.ts` replaces the live one. Kubernetes stops the old pod first
 *    (`Recreate`), because two Reviewers must not hold the same sign-in. The old Reviewer
 *    records new requests for its successor and finishes its running reviews.
 * 3. If the new version does not answer within {@link START_MS}, the old one is put back.
 *
 * It can be cut off and repeated at any point. It exits with 0 only when the image runs.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  NAMESPACE,
  renderService,
  serviceName,
  type Deployment,
  type PodSpec,
  type ServiceName,
} from "./service";
import { trialPod, trialPolicies } from "./trial";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const POLL_MS = 2 * SECOND;
/** How long a started version may take until it answers. Usually 5 to 20 seconds. */
export const START_MS = 3 * MINUTE;
/** An image is 800 to 900 MB. */
const DOWNLOAD_MS = 20 * MINUTE;
const HEALTH = {
  reviewer: { port: 3000, name: "minsky-reviewer" },
  ops: { port: 48767, name: "minsky-ops" },
};

export interface Result {
  code: number;
  out: string;
  err: string;
}
export interface World {
  shell(argv: string[], input?: string): Promise<Result>;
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
interface Pod {
  status?: {
    phase?: string;
    containerStatuses?: { state?: { waiting?: { reason?: string }; running?: object } }[];
  };
}

const imageOf = (spec: PodSpec) => spec.containers[0].image;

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

  /** Start the new version beside the running one. Returns what is wrong with it, or nothing. */
  private async trial(manifest: Deployment): Promise<string | undefined> {
    const pod = trialPod(this.target.service, manifest);
    const { name } = pod.metadata;
    const removePod = this.kubectl("delete", "pod", name, "--ignore-not-found", "--wait=true");
    const policies = JSON.stringify(trialPolicies());
    await this.run(removePod);
    await this.run(this.kubectl("apply", "-f", "-"), policies);
    try {
      await this.run(this.kubectl("create", "-f", "-"), JSON.stringify(pod));
      let deadline = this.world.now() + DOWNLOAD_MS;
      let started = false;
      while (this.world.now() < deadline) {
        const { status } = (await this.read<Pod>("pod", name)) ?? {};
        const state = status?.containerStatuses?.[0]?.state;
        if (/^(ErrImage|ImagePull|InvalidImage)/.test(state?.waiting?.reason ?? ""))
          return "the image cannot be downloaded";
        if (status?.phase === "Failed" || status?.phase === "Succeeded") break;
        if (state?.running && !started) {
          started = true;
          deadline = this.world.now() + START_MS;
        }
        if (started && (await this.answers(name))) return undefined;
        await this.world.sleep(POLL_MS);
      }
      const { out } = await this.world.shell(this.kubectl("logs", name, "--tail=40"));
      this.world.say(`Its last lines:\n${out}`);
      return "it does not come up";
    } finally {
      await this.world.shell(removePod);
      await this.world.shell(this.kubectl("delete", "-f", "-", "--ignore-not-found"), policies);
    }
  }

  /**
   * Wait until the old pod has finished its work and the new one answers. The new pod does not
   * exist before the old one is gone, so `updatedReplicas` tells the two apart.
   */
  private async arrives(): Promise<{ commit?: string } | false> {
    const { service } = this.target;
    let deadline: number | undefined;
    for (const began = this.world.now(); ; await this.world.sleep(POLL_MS)) {
      const live = await this.read<Deployment>("deployment", service);
      if (!live) return false;
      const { status = {}, metadata, spec } = live;
      const isNew = (status.observedGeneration ?? 0) >= (metadata.generation ?? 0);
      if (!isNew || !status.updatedReplicas) {
        const grace = (spec.template.spec.terminationGracePeriodSeconds ?? 30) * SECOND;
        if (this.world.now() - began > grace + MINUTE) return false;
        continue;
      }
      deadline ??= this.world.now() + START_MS;
      const answer = status.readyReplicas && (await this.answers(`deployment/${service}`));
      if (answer) return answer;
      if (this.world.now() > deadline) return false;
    }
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

  async once(execute: boolean): Promise<boolean> {
    const { world, target } = this;
    const { service, image } = target;
    const manifest = renderService(service, image);
    const live = await this.read<Deployment>("deployment", service);
    if (!live) throw new Error(`There is no Deployment ${service} in this cluster`);
    if (live.spec.replicas === 0)
      throw new Error(`${service} is switched off in this cluster, so it is not deployed`);
    const text = JSON.stringify(manifest);
    // What the cluster would make of it, with every default filled in.
    const next = JSON.parse(
      await this.run(this.kubectl("replace", "--dry-run=server", "-o", "json", "-f", "-"), text)
    ) as Deployment;
    const before = imageOf(live.spec.template.spec);
    const changes = differences(live.spec, next.spec);
    world.say(`${service}: ${before} -> ${image}`);
    for (const path of changes) world.say(`  changes ${path}`);
    if (!execute) {
      world.say(changes.length ? "Nothing was changed. Add --execute." : "Nothing to change.");
      return true;
    }
    const began = world.now();
    const seconds = (from: number) => Math.round((world.now() - from) / SECOND);
    if (changes.length > 0) {
      const fault = await this.trial(manifest);
      if (fault) {
        world.say(`Not deployed: ${fault}. ${before} keeps running, nothing was changed.`);
        return false;
      }
      world.say(`The trial start worked after ${seconds(began)} s. Swapping now.`);
      await this.run(this.kubectl("replace", "-f", "-"), text);
    }
    const swapped = world.now();
    const answer = await this.arrives();
    if (answer) {
      world.say(
        `${service} runs ${image} (commit ${answer.commit ?? "unknown"}) after ` +
          `${seconds(began)} s, ${seconds(swapped)} s of them for the swap.`
      );
      if (before !== image) await this.removeOldImages([before, image]);
      return true;
    }
    world.say(`${image} does not answer. Going back to the version before it.`);
    await this.run(this.kubectl("rollout", "undo", `deployment/${service}`));
    const back = await this.arrives();
    world.say(back ? "The old version runs again." : "The old version does not answer either.");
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
  const world: World = {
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
  const target = { home: resolve(home), profile, image, service: serviceName(values.service) };
  process.exitCode = (await new Deploy(world, target).once(values.execute)) ? 0 : 1;
}
