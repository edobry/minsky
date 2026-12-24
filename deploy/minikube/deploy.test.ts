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
function cluster(options: { replicas?: number } = {}) {
  const s = {
    time: 0,
    live: renderService("reviewer", OLD),
    generation: 1,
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
  /** Every version that was in use. Its place is the revision, as Kubernetes counts it. */
  const revisions: Deployment[] = [s.live];
  const swap = (next: Deployment) => {
    revisions.push(next);
    s.live = next;
    s.generation++;
    s.oldGone = Math.max(s.time + 1000, s.reviewEnds);
    s.swaps.push(imageOf(next.spec.template.spec));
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
            ...{ name: "reviewer", generation: s.generation },
            annotations: { "deployment.kubernetes.io/revision": String(revisions.length) },
          },
          status: {
            observedGeneration: s.generation,
            updatedReplicas: runs() ? 1 : 0,
            readyReplicas: works() ? 1 : 0,
          },
        });
      if (verb === "get" && kind === "job") {
        const ends = s.jobs[argv[6]];
        if (ends === undefined) return ok();
        const conditions = [{ type: s.jobEnds, status: "True", reason: "PodFailurePolicy" }];
        return ok({ status: s.time >= ends ? { conditions } : {} });
      }
      if (verb === "get" && line.includes(MIGRATION_LABEL)) {
        const state = s.jobWaits ? { waiting: { reason: s.jobWaits, message: "no key X" } } : {};
        return ok({ items: [{ status: { containerStatuses: [{ state }] } }] });
      }
      if (verb === "delete" && kind === "jobs") s.jobs = {};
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
        return ok({ status: { phase, containerStatuses: [{ state }] } });
      }
      if (verb === "replace" && line.includes("--dry-run")) return ok(input);
      if (verb === "replace") swap(JSON.parse(input));
      if (verb === "rollout") swap(revisions[Number(argv.at(-1)?.split("=")[1]) - 1]);
      if (verb === "logs" && line.includes(MIGRATION_LABEL)) return ok("needs the operator's yes");
      if (verb === "create") {
        const made = JSON.parse(input);
        if (made.kind === "Pod") s.trialStarted = true;
        else {
          // As Kubernetes does: a Job of that name must be gone first.
          if (made.metadata.name in s.jobs) return bad;
          s.jobs[made.metadata.name] = s.time + s.jobTakes;
          const inUse = imageOf(s.live.spec.template.spec);
          s.migrated.push({ image: imageOf(made.spec.template.spec), inUse });
        }
      }
      if (verb === "exec") {
        const up = kind === "reviewer-trial" ? !s.crashesInTrial : works();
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
  return Object.assign(s, { deploy });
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
  expect(lab.commands.filter((line) => line.includes("delete"))).toHaveLength(3);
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
  const steps = lab.commands.map((line) => line.split(" ").slice(4, 6).join(" "));
  expect(steps.lastIndexOf("delete jobs")).toBeLessThan(steps.lastIndexOf("replace -f"));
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
  expect(lab.jobs).toEqual({});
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

test("a second version after an unfinished one goes back to the last that worked", async () => {
  const lab = cluster();
  lab.cutOffAt = "exec deployment/reviewer";
  await expect(lab.deploy(true, OLDER)).rejects.toThrow("cut off");
  Object.assign(lab, { cutOffAt: "", crashesLater: true });
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([OLDER, NEW, OLD]);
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
  const lab = cluster();
  lab.cutOffAt = "exec deployment/reviewer";
  await expect(lab.deploy()).rejects.toThrow("cut off");
  Object.assign(lab, { cutOffAt: "", crashesLater: true, trialStarted: false });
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
