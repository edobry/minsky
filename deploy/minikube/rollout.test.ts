import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { handoff } from "./handoff";
import { CHECK_LABEL, TRIAL_SETTINGS, trialPod, type PodSpec } from "./rollout-check";
import { imageFor, Rollout, rolloutJob, type Status, type World } from "./rollout";

const MINUTE = 60_000;
const [A, B, C] = ["a", "b", "c"].map((letter) => letter.repeat(40));
const SOURCE = "services/reviewer/src/server.ts";
const ROOT = resolve(import.meta.dir, "../..");

/**
 * A cluster with one Reviewer at commit A, as far as the rollout can see it. Every command
 * goes through `shell`; time passes only while something waits.
 */
function lab(options: { image?: string; replicas?: number; settings?: object[] } = {}) {
  const image = options.image ?? imageFor("reviewer", A);
  const s = {
    time: 0,
    main: A,
    /** The files that each commit changed. */
    files: { [A]: [], [B]: [SOURCE], [C]: ["docs/readme.md"] } as Record<string, string[]>,
    image,
    annotations: {} as Record<string, string>,
    images: new Set([image]),
    builds: [] as string[],
    /** Commits whose image does not build, does not start, or fails after the swap. */
    unbuildable: "",
    crashes: "",
    failsLater: "",
    reachable: true,
    log: "",
    trial: undefined as { image: string } | undefined,
    /** When the old pod is done, and which image it runs. */
    old: undefined as { image: string; until: number } | undefined,
    reviewEndsAt: 0,
    /** Every image that ran, and how many pods of the service ran at once at most. */
    ran: [image],
    messages: [] as string[],
    said: [] as string[],
    status: { apps: {} } as Status,
    stopAt: "",
  };
  const ok = (out = "") => ({ code: 0, out, err: "" });
  const bad = { code: 1, out: "", err: "failed" };
  const commit = (name: string) => name.slice(-40);
  const spec = (name: string): PodSpec => ({
    containers: [
      {
        name: "reviewer",
        image: name,
        command: ["bun"],
        env: [{ name: "MINSKY_REVIEWER_MIGRATIONS", value: "verify" }],
        ...(options.settings ? { env: options.settings as never } : {}),
      },
    ],
    terminationGracePeriodSeconds: 2160,
  });
  const pods = () => {
    if (s.old && s.time < s.old.until)
      return [{ metadata: { name: "old" }, spec: spec(s.old.image) }];
    const broken = commit(s.image) === s.failsLater;
    if (broken && !s.old) return [];
    if (!s.ran.includes(s.image)) s.ran.push(s.image);
    const status = {
      conditions: [{ type: "Ready", status: broken ? "False" : "True" }],
      containerStatuses: [{ restartCount: broken ? 3 : 0 }],
    };
    return [{ metadata: { name: "pod" }, spec: spec(s.image), status }];
  };
  const kubectl = (args: string[], input?: string) => {
    if (!s.reachable) return bad;
    const [verb, kind, name] = args;
    if (verb === "get" && kind === "deployment") {
      if (name !== "reviewer") return ok();
      return ok(
        JSON.stringify({
          metadata: { resourceVersion: "1", annotations: s.annotations },
          spec: {
            replicas: options.replicas ?? 1,
            selector: { matchLabels: { app: "reviewer" } },
            template: { spec: spec(s.image) },
          },
        })
      );
    }
    if (verb === "get" && kind === "pods") return ok(JSON.stringify({ items: pods() }));
    if (verb === "get")
      return ok(
        JSON.stringify({
          status: { phase: s.crashes === commit(s.trial?.image ?? "") ? "Failed" : "Running" },
        })
      );
    if (verb === "create") {
      s.trial = { image: JSON.parse(input ?? "").spec.containers[0].image };
      return ok();
    }
    if (verb === "delete" && kind === "pod") s.trial = undefined;
    if (verb === "logs") return ok(s.log);
    if (verb === "exec") {
      const asked = kind.endsWith("-check") ? s.trial?.image : s.image;
      if (!asked || (s.trial && commit(asked) === s.crashes)) return bad;
      const running = commit(asked).length === 40 && /^[a-f]+$/.test(commit(asked));
      return ok(
        JSON.stringify({ service: "minsky-reviewer", commit: running ? commit(asked) : A })
      );
    }
    if (verb === "patch") {
      const patch = JSON.parse(args.at(-1) ?? "");
      for (const [key, value] of Object.entries(patch.metadata.annotations ?? {}))
        if (value === null) delete s.annotations[key];
        else s.annotations[key] = value as string;
      const next = patch.spec?.template.spec.containers[0].image;
      if (next) {
        s.old = { image: s.image, until: Math.max(s.time + 1000, s.reviewEndsAt) };
        s.image = next;
      }
      if (next && s.stopAt === "after the swap") throw new Error("cut off");
    }
    return ok();
  };
  const world: World = {
    async shell(argv, { input } = {}) {
      const line = argv.join(" ");
      if (argv[0] === "kubectl") return kubectl(argv.slice(4), input);
      if (argv[0] === "env") {
        const [, , , , action, name] = argv;
        if (action === "load") s.images.add(name);
        if (action === "rm") s.images.delete(name);
        return ok([...s.images].join("\n"));
      }
      if (argv[0] === "/bin/sh") {
        s.builds.push(argv[5]);
        return argv[5] === s.unbuildable ? bad : ok();
      }
      if (line.includes("rev-parse")) return ok(`${s.main}\n`);
      if (line.includes("diff")) {
        const order = [A, B, C];
        const range = order.slice(order.indexOf(argv[7]) + 1, order.indexOf(argv[8]) + 1);
        return ok(range.flatMap((each) => s.files[each]).join("\0"));
      }
      return ok();
    },
    restartsFor: {
      reviewer: (files) => files.filter((file) => file.startsWith("services/reviewer/src/")),
      ops: () => [],
    },
    say: (text) => void s.said.push(text),
    tell: async (text) => s.messages.push(text) > 0,
    now: () => s.time,
    sleep: async (ms) => void (s.time += ms),
    load: () => structuredClone(s.status),
    save: (status) => void (s.status = structuredClone(status)),
  };
  const target = {
    ...{ home: "/lab", profile: "lab", namespace: "local-minsky", repo: "/repo" },
    ...{ branch: "main", execute: true },
  };
  const tick = (execute = true) => new Rollout(world, { ...target, execute }).once();
  return Object.assign(s, { tick });
}

test("a merge that changes the Reviewer is built, tried and swapped in", async () => {
  const cluster = lab();
  cluster.main = B;
  await cluster.tick();
  expect(cluster.image).toBe(imageFor("reviewer", B));
  expect(cluster.annotations).toEqual({ "minsky.dev/previous-image": imageFor("reviewer", A) });
  expect(cluster.status.apps.reviewer).toEqual({ state: "current", running: B });
  expect(cluster.trial).toBeUndefined();
  expect(cluster.messages).toEqual([]);
  await cluster.tick();
  expect(cluster.builds).toEqual([B]);
});

test("a merge that changes nothing in the image builds nothing", async () => {
  const cluster = lab({ image: imageFor("reviewer", B) });
  cluster.main = C;
  await cluster.tick();
  expect(cluster.builds).toEqual([]);
  expect(cluster.status.apps.reviewer?.state).toBe("current");
});

test("a changed Dockerfile or lock file counts, although no running process reads it", async () => {
  for (const file of ["services/reviewer/Dockerfile", "bun.lock", "packages/shared/package.json"]) {
    const cluster = lab();
    cluster.main = B;
    cluster.files[B] = [file];
    await cluster.tick();
    expect(cluster.builds).toEqual([B]);
  }
});

test("without --execute nothing is built or changed", async () => {
  const cluster = lab();
  cluster.main = B;
  const { apps } = await cluster.tick(false);
  expect(apps.reviewer?.state).toBe("would update");
  expect([cluster.builds, cluster.image, cluster.status.lastRun]).toEqual([
    [],
    imageFor("reviewer", A),
    undefined,
  ]);
});

test("a cluster that does not run the services yet is left alone", async () => {
  const cluster = lab({ replicas: 0 });
  cluster.main = B;
  await cluster.tick();
  expect(cluster.builds).toEqual([]);
  expect(cluster.status.problem).toBeUndefined();
});

test("a version that crashes at its start never reaches the running pod, and is told once", async () => {
  const cluster = lab();
  Object.assign(cluster, { main: B, crashes: B });
  await cluster.tick();
  expect(cluster.ran).toEqual([imageFor("reviewer", A)]);
  expect(cluster.messages).toHaveLength(1);
  expect(cluster.messages[0]).toContain("The old one keeps running");
  await cluster.tick();
  expect(cluster.builds).toEqual([B]);
  cluster.time += 31 * MINUTE;
  await cluster.tick();
  expect(cluster.messages).toHaveLength(1);
});

test("a build that fails leaves the running pod alone", async () => {
  const cluster = lab();
  Object.assign(cluster, { main: B, unbuildable: B });
  await cluster.tick();
  expect(cluster.image).toBe(imageFor("reviewer", A));
  expect(cluster.messages[0]).toContain("could not be built");
});

test("a missing migration holds the version back until it is applied", async () => {
  const cluster = lab();
  Object.assign(cluster, { main: B, crashes: B, log: "FAILED: 1 pending migration(s)" });
  await cluster.tick();
  expect(cluster.messages[0]).toContain("the database still lacks 1 migration(s)");
  cluster.crashes = "";
  cluster.time += 31 * MINUTE;
  await cluster.tick();
  expect(cluster.image).toBe(imageFor("reviewer", B));
  expect(cluster.status.apps.reviewer?.failure).toBeUndefined();
});

test("a version that fails after the swap is taken back and not tried again", async () => {
  const cluster = lab();
  Object.assign(cluster, { main: B, failsLater: B });
  await cluster.tick();
  expect(cluster.image).toBe(imageFor("reviewer", A));
  expect(cluster.messages[0]).toContain("The old one runs again");
  cluster.time += 60 * MINUTE;
  cluster.main = C;
  await cluster.tick();
  expect(cluster.builds).toEqual([B]);
  expect(cluster.messages).toHaveLength(1);
});

test("the old pod may finish a review of 30 minutes, and the new one waits for its end", async () => {
  const cluster = lab();
  Object.assign(cluster, { main: B, reviewEndsAt: 31 * MINUTE });
  await cluster.tick();
  expect(cluster.time).toBeGreaterThanOrEqual(31 * MINUTE);
  expect(cluster.status.apps.reviewer?.state).toBe("current");
});

test("a swap that was cut off is finished by the next run", async () => {
  const cluster = lab();
  Object.assign(cluster, { main: B, stopAt: "after the swap", failsLater: B });
  await cluster.tick();
  expect(cluster.image).toBe(imageFor("reviewer", B));
  cluster.stopAt = "";
  await cluster.tick();
  expect(cluster.image).toBe(imageFor("reviewer", A));
});

test("the running image and the one before it are kept, older ones are removed", async () => {
  const cluster = lab();
  const older = imageFor("reviewer", "0".repeat(40));
  const others = ["docker.io/library/postgres:17", "docker.io/library/minsky-ops:1"];
  for (const image of [older, ...others]) cluster.images.add(image);
  cluster.main = B;
  await cluster.tick();
  const kept = [imageFor("reviewer", A), ...others, imageFor("reviewer", B)];
  expect([...cluster.images]).toEqual(kept);
});

test("the first image after the installation says its commit itself", async () => {
  const cluster = lab({ image: "docker.io/library/minsky-reviewer:0123456789ab" });
  await cluster.tick();
  expect(cluster.builds).toEqual([]);
  expect(cluster.status.apps.reviewer?.running).toBe(A);
});

test("a Reviewer that applies migrations itself is not updated", async () => {
  const cluster = lab({ settings: [] });
  cluster.main = B;
  await cluster.tick();
  expect(cluster.builds).toEqual([]);
  expect(cluster.status.problem?.reason).toContain("verify");
});

test("a cluster that cannot be reached is told after half an hour, once", async () => {
  const cluster = lab();
  cluster.reachable = false;
  await cluster.tick();
  expect(cluster.messages).toEqual([]);
  for (let i = 0; i < 2; i++) {
    cluster.time += 31 * MINUTE;
    await cluster.tick();
  }
  expect(cluster.messages).toHaveLength(1);
  cluster.reachable = true;
  await cluster.tick();
  expect(cluster.status.problem).toBeUndefined();
});

const chart = handoff([
  ...["--mode", "inactive", "--profile", "minsky-handoff", "--namespace", "minsky-handoff"],
  ...["--egress", "cilium", "--db-host", "db.example.test", "--db-port", "6543"],
  ...["--db-tls", "verify-full", "--ops-image", "ops:x", "--reviewer-image", "reviewer:x"],
]).items as { kind: string; metadata: { name: string }; spec: { template: { spec: PodSpec } } }[];

test.each(["reviewer", "ops"] as const)(
  "the trial start of %s cannot act as the service",
  (app) => {
    const live = chart.find((item) => item.kind === "Deployment" && item.metadata.name === app);
    const pod = trialPod(
      app,
      `${app}-check`,
      live?.spec.template.spec as PodSpec,
      imageFor(app, B)
    );
    expect(pod.metadata.labels).toEqual({ [CHECK_LABEL]: app });
    const [container] = pod.spec.containers;
    // The real start command, without the guard that demands the service's own state.
    expect(container.command.slice(0, 2)).toEqual(["bun", "run"]);
    expect(container.image).toBe(imageFor(app, B));
    expect(pod.spec.volumes?.some((volume) => "persistentVolumeClaim" in volume)).toBe(false);
    const names = container.env.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const [name, value] of Object.entries(TRIAL_SETTINGS[app]))
      expect(container.env).toContainEqual({ name, value });
  }
);

/** Switches that change how a review is written. They start no job. */
const NOT_JOBS = /^(REVIEWER_(?!BOOT_RECOVERY)\w+_ENABLED|LOCAL_DEFAULT_ENABLED)$/;
test.each([
  ["reviewer", "services/reviewer/src"],
  ["ops", "src/commands/ops"],
] as const)("every job of %s has its switch in the trial settings", async (app, folder) => {
  const found = new Set<string>();
  for await (const file of new Bun.Glob(`${folder}/**/*.ts`).scan(ROOT)) {
    if (file.endsWith(".test.ts")) continue;
    const source = await Bun.file(`${ROOT}/${file}`).text();
    for (const name of source.match(/\b[A-Z][A-Z_]*_ENABLED\b/g) ?? []) found.add(name);
    for (const [, prefix] of source.matchAll(/envPrefix: "([A-Z_]+)"/g))
      found.add(`${prefix}_ENABLED`);
  }
  expect(found.size).toBeGreaterThan(3);
  const missing = [...found].filter((name) => !NOT_JOBS.test(name) && !TRIAL_SETTINGS[app][name]);
  expect(missing).toEqual([]);
});

test("the Mac job names its programs by absolute paths", () => {
  const { program, everySeconds } = rolloutJob({ home: "/private/cluster", profile: "minsky" });
  expect(program[0].startsWith("/") && program[1].endsWith("/deploy/minikube/rollout.ts")).toBe(
    true
  );
  expect(everySeconds).toBe(60);
});
