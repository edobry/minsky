import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Deploy, differences, type Swap, type World } from "./deploy";
import { MIGRATION_LABEL, migrationJob } from "./migration-job";
import { renderService, type Deployment, type PodSpec } from "./service";
import { TRIAL_LABEL, TRIAL_SETTINGS, trialPod } from "./trial";

const MINUTE = 60_000;
const ROOT = resolve(import.meta.dir, "../..");
const image = (n: number) =>
  `ghcr.io/edobry/minsky-reviewer:main-20261222-20300${n}-${String(n).repeat(40)}`;
const [OLDER, OLD, NEW] = [0, 1, 2].map(image);
const imageOf = (spec: PodSpec) => spec.containers[0].image;

/** A cluster that runs one Reviewer, as far as the deploy command can see it. */
function cluster(options: { replicas?: number; revision?: string } = {}) {
  const s = {
    time: 0,
    live: renderService("reviewer", OLD),
    generation: 1,
    revision: 1,
    uid: "original",
    history: "normal" as "normal" | "foreign" | "missing" | "duplicate" | "wrong image",
    onHistory: undefined as (() => void) | undefined,
    restoredRevision: undefined as number | undefined,
    afterReplace: undefined as (() => void) | undefined,
    onAnswer: undefined as (() => void) | undefined,
    deleting: false,
    observed: undefined as number | undefined,
    version: "v1",
    onTrial: undefined as (() => void) | undefined,
    onMigration: undefined as (() => void) | undefined,
    /** When the old pod is gone. */
    oldGone: 0,
    reviewEnds: 0,
    images: [OLDER, OLD, NEW, "docker.io/library/minsky-ops:1"],
    crashesInTrial: false,
    /** Why the trial pod cannot start its container. */
    waits: "",
    crashesLater: false,
    /** When the init container has fetched claude. */
    preparedAt: 0,
    prepareFails: false,
    /** The migration Jobs in the cluster, by name, and how a new one ends after how long. */
    jobs: {} as Record<string, number>,
    identities: new Map<string, string>(),
    attempt: 0,
    failCleanup: false,
    failJobCreate: false,
    onJobRead: undefined as (() => Promise<void>) | undefined,
    replaceDuringHealth: false,
    selectors: [] as string[],
    staleJob: false,
    staleTrial: false,
    jobEnds: "Complete",
    jobTakes: 5000,
    /** Why the Job's pod cannot start its container. */
    jobWaits: "",
    /** The versions whose Job was created, each with what was in use then. */
    migrated: [] as { image: string; inUse: string }[],
    /** The database or the cluster is down, so nothing answers. */
    silent: false,
    /** This many questions after a swap get no answer from the cluster. */
    hiccups: 0,
    note: undefined as Swap | undefined,
    /** Cut off this command, as when the Mac goes down. */
    cutOffAt: "",
    trialStarted: false,
    swaps: [] as string[],
    said: [] as string[],
    commands: [] as string[],
  };
  s.live.spec.replicas = options.replicas ?? 1;
  const revisions = new Map([[s.revision, s.live]]);
  const swap = (next: Deployment) => {
    s.revision++;
    revisions.set(s.revision, next);
    s.live = next;
    s.generation++;
    s.oldGone = Math.max(s.time + 1000, s.reviewEnds);
    s.swaps.push(imageOf(next.spec.template.spec));
  };
  // Kubernetes assigns a fresh revision to the ReplicaSet it restores.
  const undo = (revision: number) => {
    const previous = revisions.get(revision);
    if (!previous) throw new Error(`Unknown revision ${revision}`);
    revisions.delete(revision);
    swap(previous);
  };
  const runs = () => s.time >= s.oldGone;
  const isNewVersion = () => imageOf(s.live.spec.template.spec) === NEW;
  const crashes = () => s.crashesLater && isNewVersion();
  const works = () =>
    runs() && (!isNewVersion() || s.time >= s.preparedAt) && !s.silent && !crashes();
  const ok = (value: unknown = "") => ({
    ...{ code: 0, err: "" },
    out: typeof value === "string" ? value : JSON.stringify(value),
  });
  const bad = { code: 1, out: "", err: "failed" };
  const world: World = {
    attemptId: () => String(++s.attempt),
    async shell(argv, input = "") {
      const line = argv.join(" ");
      s.commands.push(line);
      if (s.cutOffAt && line.includes(s.cutOffAt)) throw new Error("cut off");
      if (line.includes("minikube image ls"))
        return ok(s.images.map((tag) => ({ id: tag, repoTags: [tag] })));
      if (line.includes("minikube image rm")) {
        s.images = s.images.filter((tag) => tag !== argv[5]);
        return ok();
      }
      const [verb, kind] = argv.slice(4);
      if (verb === "get" && s.swaps.length > 0 && s.hiccups-- > 0) return bad;
      if (verb === "get" && kind === "deployment")
        return ok({
          ...s.live,
          metadata: {
            ...{
              name: "reviewer",
              uid: s.uid,
              generation: s.generation,
              deletionTimestamp: s.deleting ? "2026-12-25T12:00:00Z" : undefined,
              resourceVersion: `${s.version}-${s.generation}`,
            },
            annotations: {
              "deployment.kubernetes.io/revision":
                options.revision ?? String(s.observed ?? s.revision),
            },
          },
          status: {
            observedGeneration: s.observed ?? s.generation,
            updatedReplicas: runs() ? 1 : 0,
            readyReplicas: works() ? 1 : 0,
          },
        });
      if (verb === "get" && kind === "job") {
        const ends = s.jobs[argv[6]];
        if (ends === undefined) return ok();
        await s.onJobRead?.();
        const conditions = [{ type: s.jobEnds, status: "True", reason: "PodFailurePolicy" }];
        const uid = s.staleJob ? "other" : s.identities.get(`jobs/${argv[6]}`);
        return ok({
          metadata: { name: argv[6], uid },
          status: s.time >= ends ? { conditions } : {},
        });
      }
      if (verb === "get" && line.includes(MIGRATION_LABEL)) {
        const state = s.jobWaits ? { waiting: { reason: s.jobWaits, message: "no key X" } } : {};
        return ok({ items: [{ status: { containerStatuses: [{ state }] } }] });
      }
      if (verb === "delete" && kind === "--raw") {
        const key = argv[6].split("/").slice(-2).join("/");
        if (s.failCleanup || s.identities.get(key) !== JSON.parse(input).preconditions.uid)
          return bad;
        s.identities.delete(key);
        if (key.startsWith("jobs/")) delete s.jobs[key.slice(5)];
        return ok();
      }
      if (verb === "get" && kind === "replicasets") {
        const items = [...revisions].flatMap(([revision, deployment]) => {
          const fault = revision === 1 ? s.history : "normal";
          if (fault === "missing") return [];
          const uid = fault === "foreign" ? "other" : s.uid;
          const { template } = fault === "wrong image" ? s.live.spec : deployment.spec;
          const metadata = template.metadata as { labels: Record<string, string> };
          const labels = { ...metadata.labels, "pod-template-hash": "controller" };
          const replicaSet = {
            metadata: {
              ownerReferences: [{ controller: true, uid, kind: "Deployment", name: "reviewer" }],
              annotations: { "deployment.kubernetes.io/revision": String(revision) },
            },
            spec: { template: { ...template, metadata: { ...metadata, labels } } },
          };
          return fault === "duplicate" ? [replicaSet, replicaSet] : [replicaSet];
        });
        s.onHistory?.();
        return ok({ items });
      }
      if (verb === "get" && kind === "pods") {
        const failed = s.prepareFails && isNewVersion() ? 3 : 0;
        const initialized = s.time >= s.preparedAt ? "True" : "False";
        const status = {
          conditions: [{ type: "Initialized", status: initialized }],
          initContainerStatuses: [{ restartCount: failed }],
          containerStatuses: [{ restartCount: crashes() ? 3 : 0 }],
        };
        return ok({ items: runs() ? [{ status }] : [] });
      }
      if (verb === "get") {
        const state = s.waits
          ? { waiting: { reason: s.waits, message: "no key X" } }
          : { running: {} };
        const phase = s.crashesInTrial ? "Failed" : "Running";
        const uid = s.staleTrial ? "other" : s.identities.get(`pods/${argv[6]}`);
        return ok({
          metadata: { name: argv[6], uid },
          status: { phase, containerStatuses: [{ state }] },
        });
      }
      if (verb === "replace" && line.includes("--dry-run")) return ok(input);
      if (verb === "replace") {
        const next = JSON.parse(input);
        if (next.metadata.resourceVersion !== `${s.version}-${s.generation}`) return bad;
        swap(next);
        s.afterReplace?.();
      }
      if (verb === "rollout") {
        s.restoredRevision = Number(argv.at(-1)?.split("=")[1]);
        undo(s.restoredRevision);
      }
      if (verb === "patch") {
        if (!argv.includes("--type=json") || !argv.includes("--patch-file=/dev/stdin")) return bad;
        const [uid, version, template] = JSON.parse(input);
        if (
          uid.op !== "test" ||
          uid.path !== "/metadata/uid" ||
          uid.value !== s.uid ||
          version.op !== "test" ||
          version.path !== "/metadata/resourceVersion" ||
          version.value !== `${s.version}-${s.generation}` ||
          template.op !== "replace" ||
          template.path !== "/spec/template"
        )
          return { ...bad, err: `conflict ${input}` };
        const restored = [...revisions].find(([, prior]) =>
          Bun.deepEquals(prior.spec.template, template.value)
        );
        if (!restored) return bad;
        s.restoredRevision = restored[0];
        revisions.delete(restored[0]);
        swap({ ...s.live, spec: { ...s.live.spec, template: template.value } });
      }
      if (verb === "logs" && line.includes(MIGRATION_LABEL)) return ok("needs the operator's yes");
      if (verb === "create") {
        const made = JSON.parse(input);
        if (made.kind === "Job" && s.failJobCreate) return bad;
        if (made.kind === "NetworkPolicy") {
          const selector = made.spec.ingress?.[0].from[0].podSelector ?? made.spec.podSelector;
          s.selectors.push(selector.matchLabels["minsky.dev/attempt"]);
        }
        if (made.kind === "Pod" || made.kind === "Job") {
          const meta = made.kind === "Pod" ? made.metadata : made.spec.template.metadata;
          if (meta.labels["minsky.dev/attempt"] !== made.metadata.name) return bad;
        }
        const resource =
          made.kind === "Pod" ? "pods" : made.kind === "Job" ? "jobs" : "networkpolicies";
        const key = `${resource}/${made.metadata.name}`;
        if (s.identities.has(key)) return bad;
        const uid = `uid-${key}`;
        s.identities.set(key, uid);
        if (made.kind === "Pod") {
          s.trialStarted = true;
          s.onTrial?.();
        } else if (made.kind === "Job") {
          // As Kubernetes does: a Job of that name must be gone first.
          if (made.metadata.name in s.jobs) return bad;
          s.jobs[made.metadata.name] = s.time + s.jobTakes;
          const inUse = imageOf(s.live.spec.template.spec);
          s.migrated.push({ image: imageOf(made.spec.template.spec), inUse });
          s.onMigration?.();
        }
        return ok({ kind: made.kind, metadata: { ...made.metadata, uid } });
      }
      if (verb === "exec") {
        const up = kind.startsWith("reviewer-trial") ? !s.crashesInTrial : works();
        if (up && kind.startsWith("reviewer-trial") && s.replaceDuringHealth)
          s.identities.set(`pods/${kind}`, "replacement");
        if (up && kind === "deployment/reviewer") s.onAnswer?.();
        return up ? ok({ service: "minsky-reviewer", commit: "abc" }) : bad;
      }
      return ok();
    },
    unfinished: () => s.note,
    remember: (swapped) => void (s.note = swapped),
    say: (text) => void s.said.push(text),
    now: () => s.time,
    sleep: async (ms) => void (s.time += ms),
  };
  const deploy = (execute = true, to = NEW) =>
    new Deploy(world, { home: "/lab", profile: "lab", service: "reviewer", image: to }).once(
      execute
    );
  return Object.assign(s, { deploy, undo, swap });
}

test("an image that starts is swapped in, and the images before the last one are removed", async () => {
  const lab = cluster();
  expect(await lab.deploy()).toBe(true);
  expect(lab.swaps).toEqual([NEW]);
  expect(lab.images).toEqual([OLD, NEW, "docker.io/library/minsky-ops:1"]);
  expect(lab.said.at(-1)).toContain("(commit abc)");
});

test("without --execute it names the changes and changes nothing", async () => {
  const lab = cluster();
  expect(await lab.deploy(false)).toBe(true);
  expect(lab.said).toContain("  changes template.spec.containers.reviewer.image");
  expect(lab.commands.filter((line) => !/ get | --dry-run=server /.test(line))).toEqual([]);
});

test.each([
  ["crashes", { crashesInTrial: true }, "it does not come up"],
  ["cannot be downloaded", { waits: "ErrImagePull" }, "ErrImagePull: no key X"],
  ["lacks a setting", { waits: "CreateContainerConfigError" }, "ConfigError: no key X"],
])("a version that %s never touches the running one", async (_, fault, reason) => {
  const lab = cluster();
  Object.assign(lab, fault);
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([]);
  expect(lab.said.at(-1)).toContain("stays in use, nothing was changed");
  expect(lab.said.at(-1)).toContain(reason);
  expect(lab.time).toBeLessThan(MINUTE);
  // Count the three deletes independently of the three waits for deletion.
  expect(lab.commands.filter((line) => line.includes(" delete --raw "))).toHaveLength(3);
  expect(lab.commands.filter((line) => line.includes(" wait --for=delete "))).toHaveLength(3);
  expect(lab.identities.size).toBe(0);
});

test("a later failed create cannot remove an active migration or its network rules", async () => {
  const lab = cluster();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  lab.onJobRead = async () => {
    started.resolve();
    await resume.promise;
  };
  const first = lab.deploy();
  await Promise.race([started.promise, first]);
  try {
    const held = [...lab.identities];
    expect(held).toHaveLength(3);
    const [job] = Object.keys(lab.jobs);
    expect(lab.jobs[job]).toBeGreaterThan(lab.time);
    expect(lab.migrated).toEqual([{ image: NEW, inUse: OLD }]);
    expect(held.map(([key]) => key).sort()).toEqual([
      `jobs/${job}`,
      `networkpolicies/${job}`,
      `networkpolicies/${job}-database`,
    ]);
    const before = lab.commands.length;
    lab.failJobCreate = true;
    await expect(lab.deploy()).rejects.toThrow("create");
    const deletes = lab.commands.slice(before).filter((line) => line.includes(" delete "));
    expect(deletes).toHaveLength(5);
    expect(deletes.every((line) => line.includes(" --raw ") && !line.includes(job))).toBe(true);
    expect(Object.keys(lab.jobs)).toEqual([job]);
    expect([...lab.identities]).toEqual(held);
    expect(lab.swaps).toEqual([]);
    const [trial, , migration, , nextTrial, , nextMigration] = lab.selectors;
    expect(new Set(lab.selectors).size).toBe(4);
    expect(lab.selectors).toEqual([
      trial,
      trial,
      migration,
      migration,
      nextTrial,
      nextTrial,
      nextMigration,
      nextMigration,
    ]);
  } finally {
    resume.resolve();
  }
  expect(await first).toBe(true);
  expect(lab.identities.size).toBe(0);
});

test("a version that fails only after the swap is taken back", async () => {
  const lab = cluster();
  lab.crashesLater = true;
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([NEW, OLD]);
  expect(lab.said.at(-1)).toBe("The old version runs again.");
  expect(lab.note).toBeUndefined();
  // It ended three times, so nobody has to wait for the full three minutes.
  expect(lab.time).toBeLessThan(MINUTE);
});

test("the database changes go in after the trial, while the old version is in use", async () => {
  const lab = cluster();
  expect(await lab.deploy()).toBe(true);
  expect(lab.migrated).toEqual([{ image: NEW, inUse: OLD }]);
  // The Job and its network rules do not stay behind.
  expect(lab.jobs).toEqual({});
  expect(lab.identities.size).toBe(0);
  // A single UID-bound delete replaces the two service-wide deletes.
  const deletion = lab.commands.findIndex(
    (line) => line.includes("delete --raw") && line.includes("/jobs/")
  );
  expect(deletion).toBeGreaterThan(0);
  expect(deletion).toBeLessThan(lab.commands.findLastIndex((line) => line.includes("replace -f")));
});

test.each([
  ["is refused", { jobEnds: "Failed" }, "failed (PodFailurePolicy)"],
  ["lacks its login", { jobWaits: "CreateContainerConfigError" }, "ConfigError: no key X"],
  ["never ends", { jobTakes: Infinity }, "did not end"],
])("a version whose migration Job %s never touches the running one", async (_, fault, reason) => {
  const lab = cluster();
  Object.assign(lab, fault);
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([]);
  expect(lab.note).toBeUndefined();
  expect(lab.jobs).toEqual({});
  expect(lab.said.at(-1)).toContain(reason);
  expect(lab.said.at(-1)).toContain(`${OLD} stays in use`);
});

test.each([
  ["was refused", { jobEnds: "Failed" }],
  ["did not end", { jobTakes: Infinity }],
])("a change that %s is explained with the Job's last lines", async (_, fault) => {
  const lab = cluster();
  Object.assign(lab, fault);
  await lab.deploy();
  expect(lab.said.join("\n")).toContain("needs the operator's yes");
});

test("a Job that a cut-off deploy left behind does not stop the next one", async () => {
  const lab = cluster();
  const { name } = migrationJob("reviewer", renderService("reviewer", NEW)).metadata;
  lab.jobs = { [name]: Infinity, "reviewer-migrate-older": Infinity };
  expect(await lab.deploy()).toBe(true);
  expect(lab.swaps).toEqual([NEW]);
  // Unowned Jobs remain untouched. A retry creates and cleans up just its own Job.
  expect(lab.jobs).toEqual({ [name]: Infinity, "reviewer-migrate-older": Infinity });
  expect(lab.migrated).toEqual([{ image: NEW, inUse: OLD }]);
});

test.each(["staleTrial", "staleJob", "replaceDuringHealth"] as const)(
  "a replacement cannot supply success (%s)",
  async (fault) => {
    const lab = cluster();
    lab[fault] = true;
    // Return a foreign Complete=True on the first read, before any pending observation.
    if (fault === "staleJob") lab.jobTakes = 0;
    await expect(lab.deploy()).rejects.toThrow("identity");
    expect(lab.swaps).toEqual([]);
    expect(lab.note).toBeUndefined();
    expect(lab.migrated).toHaveLength(fault === "staleJob" ? 1 : 0);
    if (fault === "replaceDuringHealth")
      expect([...lab.identities.values()]).toEqual(["replacement"]);
  }
);

test("an incomplete cleanup names the resources without changing the migration verdict", async () => {
  const lab = cluster();
  lab.failCleanup = true;
  lab.jobEnds = "Failed";
  expect(await lab.deploy()).toBe(false);
  expect(lab.said.at(-1)).toContain("failed (PodFailurePolicy)");
  expect(lab.said.filter((line) => line.includes("Cleanup unconfirmed"))).toHaveLength(6);
  expect(lab.swaps).toEqual([]);
  lab.failCleanup = false;
  lab.jobEnds = "Complete";
  expect(await lab.deploy()).toBe(true);
  expect(lab.identities.size).toBe(6);
});

test("fetching claude may take longer than the start, and a failing pod is taken back at once", async () => {
  const slow = cluster();
  slow.preparedAt = 10 * MINUTE;
  expect(await slow.deploy()).toBe(true);
  const failing = cluster();
  Object.assign(failing, { prepareFails: true, preparedAt: Infinity });
  expect(await failing.deploy()).toBe(false);
  expect(failing.swaps).toEqual([NEW, OLD]);
});

test("a cluster that does not answer for a while does not stop the way back", async () => {
  const lab = cluster();
  Object.assign(lab, { crashesLater: true, hiccups: 5 });
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([NEW, OLD]);
});

test("a version in use that does not answer is reported, and nothing is swapped", async () => {
  const lab = cluster();
  lab.crashesLater = true;
  await lab.deploy();
  lab.silent = true;
  // The revision before OLD is now NEW, which is known to be bad.
  expect(await lab.deploy(true, OLD)).toBe(false);
  expect(lab.swaps).toEqual([NEW, OLD]);
  expect(lab.said.at(-1)).toBe("It is in use, but does not answer.");
});

async function interruptedSwap(to: string) {
  const lab = cluster();
  lab.cutOffAt = "exec deployment/reviewer";
  await expect(lab.deploy(true, to)).rejects.toThrow("cut off");
  lab.cutOffAt = "";
  return lab;
}

test("a refused migration preserves an interrupted rollout and its original way back", async () => {
  const lab = await interruptedSwap(NEW);
  const note = structuredClone(lab.note);
  lab.jobEnds = "Failed";

  expect(await lab.deploy(true, OLDER)).toBe(false);
  expect(lab.note).toEqual(note);
  expect(lab.swaps).toEqual([NEW]);

  lab.crashesLater = true;
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([NEW, OLD]);
  expect(lab.migrated).toEqual([
    { image: NEW, inUse: OLD },
    { image: OLDER, inUse: NEW },
  ]);
});

const HEALTHY_DRIFT = "healthy rollout";

test.each(["image", "uid"])("rejects a healthy replacement with a different %s", async (change) => {
  const lab = cluster();
  lab.afterReplace = () => {
    if (change === "image") lab.swap(renderService("reviewer", OLDER));
    else lab.uid = "replacement";
  };

  await expect(lab.deploy()).rejects.toThrow(HEALTHY_DRIFT);
  expect(lab.note?.image).toBe(NEW);
  expect(lab.commands.some((line) => line.includes("minikube image"))).toBe(false);
});

test.each(["image", "uid", "generation", "observed", "readiness", "spec", "note"])(
  "a healthy retry rechecks %s after the answer",
  async (change) => {
    const lab = await interruptedSwap(NEW);
    lab.onAnswer = () => {
      if (change === "image") lab.swap(renderService("reviewer", OLDER));
      if (change === "uid") lab.uid = "replacement";
      if (change === "generation") {
        lab.generation++;
        lab.revision++;
      }
      if (change === "observed") lab.observed = 1;
      if (change === "readiness") lab.silent = true;
      if (change === "spec") {
        lab.generation++;
        lab.live.spec.replicas = 2;
      }
      if (change === "note") lab.note = { image: OLDER, before: OLD, revision: "1" };
    };

    await expect(lab.deploy()).rejects.toThrow(HEALTHY_DRIFT);
    expect(lab.note?.image).toBe(change === "note" ? OLDER : NEW);
    expect(lab.commands.some((line) => line.includes("minikube image"))).toBe(false);
  }
);

test("a ready Deployment marked for deletion during health cannot authorize cleanup", async () => {
  const lab = cluster();
  lab.onAnswer = () => {
    lab.deleting = true;
  };

  await expect(lab.deploy()).rejects.toThrow(HEALTHY_DRIFT);
  expect(lab.note?.image).toBe(NEW);
  expect(lab.commands.some((line) => line.includes("minikube image"))).toBe(false);
});

test("a legacy retry must still belong to the original Deployment after health", async () => {
  const lab = await interruptedSwap(NEW);
  lab.note = { image: NEW, before: OLD, revision: "0" };
  lab.onAnswer = () => {
    lab.uid = "replacement";
  };
  await expect(lab.deploy()).rejects.toThrow(HEALTHY_DRIFT);
  expect(lab.note?.image).toBe(NEW);
  expect(lab.commands.some((line) => line.includes("minikube image"))).toBe(false);
});

test("the controller can advance generation without changing a healthy revision", async () => {
  const lab = await interruptedSwap(NEW);
  lab.onAnswer = () => {
    lab.generation++;
  };
  expect(await lab.deploy()).toBe(true);
  expect(lab.note).toBeUndefined();
  expect(lab.images).toContain(OLD);
});

test("a healthy retry can finish the earlier side of an interrupted replacement", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.cutOffAt = "replace -f";
  await expect(lab.deploy()).rejects.toThrow("cut off");
  lab.cutOffAt = "";
  expect(await lab.deploy(true, OLDER)).toBe(true);
  expect(lab.swaps).toEqual([OLDER]);
  expect(lab.images).toContain(OLD);
  expect(lab.images).toContain(OLDER);
  expect(lab.note).toBeUndefined();
});

test("a second version after an unfinished one goes back to the last that worked", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.crashesLater = true;
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([OLDER, NEW, OLD]);
});

test("after a manual undo the next failure restores the renumbered revision", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.undo(1);
  lab.time = lab.oldGone;
  lab.crashesLater = true;

  expect(await lab.deploy()).toBe(false);
  expect(lab.restoredRevision).toBe(3);
  expect(imageOf(lab.live.spec.template.spec)).toBe(OLD);
  expect(lab.note).toBeUndefined();
});

test("undoing twice restores the pending image as a new rollback target", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.undo(1);
  lab.undo(2);
  lab.crashesLater = true;

  expect(await lab.deploy()).toBe(false);
  expect(lab.restoredRevision).toBe(4);
  expect(imageOf(lab.live.spec.template.spec)).toBe(OLDER);
  expect(lab.note).toBeUndefined();
});

test("a recreated Deployment cannot inherit a pending note at the same generation", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.uid = "replacement";
  lab.crashesLater = true;

  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([OLDER, NEW, OLDER]);
});

const ROLLBACK_ERROR = "rollback revision";

test("a fresh swap checks the selected revision before changing anything", async () => {
  const lab = cluster();
  lab.history = "missing";

  await expect(lab.deploy()).rejects.toThrow(ROLLBACK_ERROR);
  expect(lab.migrated).toEqual([]);
  expect(lab.swaps).toEqual([]);
  expect(lab.note).toBeUndefined();
});

test.each(["foreign", "missing", "duplicate", "wrong image"] as const)(
  "a %s predecessor prevents replacing an unverified version",
  async (history) => {
    const lab = await interruptedSwap(OLDER);
    const note = lab.note;
    lab.history = history;

    await expect(lab.deploy()).rejects.toThrow(ROLLBACK_ERROR);
    expect(lab.swaps).toEqual([OLDER]);
    expect(lab.note).toEqual(note);
  }
);

test("losing the predecessor after replace stops the undo and retains the note", async () => {
  const lab = cluster();
  lab.crashesLater = true;
  lab.afterReplace = () => {
    lab.history = "foreign";
  };

  await expect(lab.deploy()).rejects.toThrow(ROLLBACK_ERROR);
  expect(lab.commands.some((line) => / rollout undo | patch /.test(line))).toBe(false);
  expect(lab.note?.before).toBe(OLD);
});

test("an operator restore during rollback verification wins and leaves the note intact", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.crashesLater = true;
  let saved: Swap | undefined;
  lab.afterReplace = () => {
    saved = lab.note;
    lab.onHistory = () => lab.undo(2);
  };

  await expect(lab.deploy()).rejects.toThrow(/^Rollback of reviewer failed$/);
  expect(lab.swaps).toEqual([OLDER, NEW, OLDER]);
  expect(lab.note).toEqual(saved);
  expect(lab.note?.before).toBe(OLD);
});

test("rollback restores the full prior template without putting it in arguments or messages", async () => {
  const lab = cluster();
  const marker = "synthetic-prior-setting";
  const prior = lab.live.spec.template;
  prior.spec.containers[0].env.push({ name: "TEST_SETTING", value: marker });
  lab.crashesLater = true;

  expect(await lab.deploy()).toBe(false);
  expect(lab.live.spec.template).toEqual(prior);
  expect(lab.restoredRevision).toBe(1);
  expect([...lab.commands, ...lab.said].join("\n")).not.toContain(marker);
});

test("a controller generation bump keeps the same pending revision", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.generation++;
  lab.crashesLater = true;

  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([OLDER, NEW, OLD]);
});

test("a different Deployment selected after replace is never undone", async () => {
  const lab = cluster();
  lab.crashesLater = true;
  lab.afterReplace = () => {
    lab.uid = "recreated";
  };

  await expect(lab.deploy()).rejects.toThrow("failed rollout");
  expect(lab.commands.some((line) => / rollout undo | patch /.test(line))).toBe(false);
  expect(lab.note?.before).toBe(OLD);
});

test("cleanup preserves the version installed independently after an interrupted swap", async () => {
  const lab = await interruptedSwap(NEW);
  lab.swap(renderService("reviewer", OLDER));
  lab.time = lab.oldGone;

  expect(await lab.deploy()).toBe(true);
  expect(lab.images).toContain(OLDER);
  expect(lab.images).not.toContain(OLD);
  expect(lab.note).toBeUndefined();
});

test.each(["", "0", "invalid"])("refuses to swap with rollback revision %j", async (revision) => {
  const lab = cluster({ revision });

  await expect(lab.deploy()).rejects.toThrow(ROLLBACK_ERROR);
  expect(lab.swaps).toEqual([]);
  expect(lab.note).toBeUndefined();
});

test.each([true, false])(
  "cutting off the next replace preserves the verified baseline (crashes: %s)",
  async (crashesLater) => {
    const lab = await interruptedSwap(OLDER);
    lab.cutOffAt = "replace -f";
    await expect(lab.deploy()).rejects.toThrow("cut off");
    expect(lab.swaps).toEqual([OLDER]);
    Object.assign(lab, { cutOffAt: "", crashesLater });

    expect(await lab.deploy()).toBe(!crashesLater);
    if (crashesLater) expect(lab.swaps).toEqual([OLDER, NEW, OLD]);
    else {
      expect(lab.images).toContain(OLD);
      expect(lab.images).not.toContain(OLDER);
    }
    expect(lab.note).toBeUndefined();
  }
);

test("a later manual restore of the replaced image uses its new generation", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.cutOffAt = "exec deployment/reviewer";
  await expect(lab.deploy()).rejects.toThrow("cut off");
  lab.undo(2);
  Object.assign(lab, { cutOffAt: "", crashesLater: true });

  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([OLDER, NEW, OLDER, NEW, OLDER]);
  expect(lab.note).toBeUndefined();
});

test("an undo not yet observed by the controller prevents replacement", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.observed = lab.generation;
  lab.undo(1);
  const note = lab.note;

  await expect(lab.deploy()).rejects.toThrow("generation");
  expect(lab.swaps).toEqual([OLDER, OLD]);
  expect(lab.note).toEqual(note);
});

test("an undo reconciled during the trial supplies the new rollback revision", async () => {
  const lab = await interruptedSwap(OLDER);
  lab.observed = lab.generation;
  lab.undo(1);
  lab.onTrial = () => {
    lab.observed = undefined;
  };
  lab.crashesLater = true;

  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([OLDER, OLD, NEW, OLD]);
  expect(lab.note).toBeUndefined();
});

test("a status update during the trial binds the swap to the latest resource version", async () => {
  const lab = cluster();
  lab.onTrial = () => {
    lab.version = "v2";
  };

  expect(await lab.deploy()).toBe(true);
  expect(lab.swaps).toEqual([NEW]);
});

test.each(["onTrial", "onMigration"] as const)(
  "deletion at %s stops the release before any further changes",
  async (phase) => {
    const lab = cluster();
    lab[phase] = () => {
      lab.deleting = true;
    };

    await expect(lab.deploy()).rejects.toThrow("being deleted");
    expect(lab.migrated).toEqual(phase === "onTrial" ? [] : [{ image: NEW, inUse: OLD }]);
    expect(lab.swaps).toEqual([]);
    expect(lab.note).toBeUndefined();
  }
);

test("deletion during migration preserves an interrupted rollout's original note", async () => {
  const lab = await interruptedSwap(NEW);
  const note = structuredClone(lab.note);
  lab.onMigration = () => {
    lab.deleting = true;
  };

  await expect(lab.deploy(true, OLDER)).rejects.toThrow("being deleted");
  expect(lab.note).toEqual(note);
  expect(lab.swaps).toEqual([NEW]);
});

test("losing rollback history during migration stops the swap", async () => {
  const lab = cluster();
  lab.onMigration = () => {
    lab.history = "missing";
  };

  await expect(lab.deploy()).rejects.toThrow(ROLLBACK_ERROR);
  expect(lab.swaps).toEqual([]);
  expect(lab.note).toBeUndefined();
});

test("a status update during migration uses the latest resource version", async () => {
  const lab = cluster();
  lab.onMigration = () => {
    lab.version = "v2";
  };

  expect(await lab.deploy()).toBe(true);
  expect(lab.swaps).toEqual([NEW]);
});

test("a change during migration stops the swap without recording a rollback", async () => {
  const lab = cluster();
  lab.onMigration = () => lab.swap(renderService("reviewer", OLDER));

  await expect(lab.deploy()).rejects.toThrow("generation");
  expect(lab.migrated).toEqual([{ image: NEW, inUse: OLD }]);
  expect(lab.swaps).toEqual([OLDER]);
  expect(lab.note).toBeUndefined();
});

test("a change during the trial stops the swap", async () => {
  const lab = cluster();
  lab.onTrial = () => lab.swap(renderService("reviewer", OLDER));

  await expect(lab.deploy()).rejects.toThrow("generation");
  expect(lab.migrated).toEqual([]);
  expect(lab.swaps).toEqual([OLDER]);
  expect(lab.note).toBeUndefined();
});

test("a healthy retry clears a legacy note without needing its rollback revision", async () => {
  const lab = await interruptedSwap(NEW);
  lab.note = { image: NEW, before: OLD, revision: "0" };

  expect(await lab.deploy()).toBe(true);
  expect(lab.swaps).toEqual([NEW]);
  expect(lab.note).toBeUndefined();
});

test("a retry refuses an unspecified rollback target from an old note", async () => {
  const lab = await interruptedSwap(NEW);
  lab.note = { image: NEW, before: OLD, revision: "0" };
  lab.crashesLater = true;

  await expect(lab.deploy()).rejects.toThrow(ROLLBACK_ERROR);
  expect(lab.commands.some((line) => / rollout undo | patch /.test(line))).toBe(false);
  expect(lab.note).toEqual({ image: NEW, before: OLD, revision: "0" });
});

test("a deploy still counts when old images cannot be removed", async () => {
  const lab = cluster();
  lab.cutOffAt = "minikube image ls";
  expect(await lab.deploy()).toBe(true);
  expect(lab.said.at(-1)).toContain("could not be removed");
});

test("a review of 30 minutes may finish, and that is not taken for a failure", async () => {
  const lab = cluster();
  lab.reviewEnds = 31 * MINUTE;
  expect(await lab.deploy()).toBe(true);
  expect(lab.time).toBeGreaterThanOrEqual(31 * MINUTE);
  expect(lab.swaps).toEqual([NEW]);
});

test("a deploy that was cut off after the swap is finished by repeating it", async () => {
  const lab = await interruptedSwap(NEW);
  Object.assign(lab, { crashesLater: true, trialStarted: false });
  expect(await lab.deploy()).toBe(false);
  expect(lab.trialStarted).toBe(false);
  expect(lab.swaps).toEqual([NEW, OLD]);
});

test("a service that is switched off is not switched on by a deploy", async () => {
  const lab = cluster({ replicas: 0 });
  await expect(lab.deploy()).rejects.toThrow("switched off");
});

test("differences are named by setting, not by position", () => {
  const live = {
    env: [
      { name: "A", value: "1" },
      { name: "B", value: "2" },
    ],
    replicas: 1,
  };
  const next = {
    env: [
      { name: "B", value: "2" },
      { name: "A", value: "3" },
    ],
    replicas: 1,
  };
  expect(differences(live, next)).toEqual(["env.A.value"]);
  expect(differences(live, structuredClone(live))).toEqual([]);
});

test("the manifest holds one Deployment and nothing of the database", () => {
  const manifest = renderService("ops", "ghcr.io/edobry/minsky:main-1");
  expect([manifest.kind, manifest.metadata.name]).toEqual(["Deployment", "ops"]);
  // So that a service switched off by hand stays off.
  expect("replicas" in manifest.spec).toBe(false);
  expect(imageOf(manifest.spec.template.spec)).toBe("ghcr.io/edobry/minsky:main-1");
});

test.each(["reviewer", "ops"] as const)("the pod of %s has no login that changes tables", (app) => {
  expect(JSON.stringify(renderService(app, NEW))).not.toMatch(/migrate-env|migrate-db-tls/);
});

test("the Reviewer's pod fetches claude first and then only compares its schema", () => {
  const pod = renderService("reviewer", NEW).spec.template.spec;
  const [prepare, ...more] = pod.initContainers ?? [];
  expect([prepare.name, more.length]).toEqual(["prepare", 0]);
  const [reviewer] = pod.containers;
  const volumes = new Set(pod.volumes?.map(({ name }) => name));
  for (const container of [prepare, reviewer]) {
    expect(container).toMatchObject({ image: NEW, securityContext: reviewer.securityContext });
    for (const { name } of container.volumeMounts ?? []) expect(volumes).toContain(name);
  }
  expect(prepare.command).toContain("services/reviewer/src/pod-start.ts");
  expect(JSON.stringify(prepare)).not.toMatch(/secretKeyRef|-state|db-tls/);
  expect(reviewer.env).toContainEqual({ name: "MINSKY_REVIEWER_MIGRATIONS", value: "verify" });
});

test("the Reviewer goes on hold before it is stopped, and may finish a 30-minute review", () => {
  const manifest = renderService("reviewer", NEW);
  const { containers, terminationGracePeriodSeconds: grace = 0 } = manifest.spec.template.spec;
  expect(JSON.stringify(containers[0].lifecycle)).toContain("kill -USR2 1");
  const limit = containers[0].env.find(({ name }) => name === "REVIEWER_STOP_LIMIT_SECONDS");
  expect(Number(limit?.value)).toBeGreaterThan(30 * 60);
  expect(grace).toBeGreaterThan(Number(limit?.value));
  expect(manifest.spec.strategy).toEqual({ type: "Recreate" });
});

test.each(["reviewer", "ops"] as const)(
  "the trial start of %s cannot act as the service",
  (app) => {
    const pod = trialPod(app, renderService(app, NEW));
    expect(pod.metadata.labels).toEqual({ [TRIAL_LABEL]: app });
    const [container] = pod.spec.containers;
    // The real start command, without the guard that demands the service's own state.
    expect(container.command.slice(0, 2)).toEqual(["bun", "run"]);
    expect(JSON.stringify(pod)).not.toMatch(/persistentVolumeClaim|migrate-/);
    expect("initContainers" in pod.spec).toBe(false);
    // Optional secrets are sign-ins such as Claude's. The trial has no use for them.
    expect(JSON.stringify(container.env)).not.toMatch(/"optional":true|CLAUDE_CODE_OAUTH_TOKEN/);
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
    for (const [name] of source.matchAll(/\b[A-Z][A-Z_]*_ENABLED\b/g)) found.add(name);
    for (const [, prefix] of source.matchAll(/envPrefix: "([A-Z_]+)"/g))
      found.add(`${prefix}_ENABLED`);
  }
  expect(found.size).toBeGreaterThan(3);
  const missing = [...found].filter((name) => !NOT_JOBS.test(name) && !TRIAL_SETTINGS[app][name]);
  expect(missing).toEqual([]);
});
