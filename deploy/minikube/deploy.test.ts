import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Deploy, differences, START_MS, type World } from "./deploy";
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
    cannotDownload: false,
    crashesLater: false,
    /** Cut off this command, as when the Mac goes down. */
    cutOffAt: "",
    trialStarted: false,
    swaps: [] as string[],
    said: [] as string[],
    commands: [] as string[],
  };
  s.live.spec.replicas = options.replicas ?? 1;
  let before: Deployment = s.live;
  const swap = (next: Deployment) => {
    before = s.live;
    s.live = next;
    s.generation++;
    s.oldGone = Math.max(s.time + 1000, s.reviewEnds);
    s.swaps.push(imageOf(next.spec.template.spec));
  };
  const runs = () => s.time >= s.oldGone;
  const works = () => runs() && !(s.crashesLater && imageOf(s.live.spec.template.spec) === NEW);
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
      if (verb === "get" && kind === "deployment")
        return ok({
          ...s.live,
          metadata: { name: "reviewer", generation: s.generation },
          status: {
            observedGeneration: s.generation,
            updatedReplicas: runs() ? 1 : 0,
            readyReplicas: works() ? 1 : 0,
          },
        });
      if (verb === "get") {
        const state = s.cannotDownload ? { waiting: { reason: "ErrImagePull" } } : { running: {} };
        const phase = s.crashesInTrial ? "Failed" : "Running";
        return ok({ status: { phase, containerStatuses: [{ state }] } });
      }
      if (verb === "replace" && line.includes("--dry-run")) return ok(input);
      if (verb === "replace") swap(JSON.parse(input));
      if (verb === "rollout") swap(before);
      if (verb === "create") s.trialStarted = true;
      if (verb === "exec") {
        const up = kind === "reviewer-trial" ? !s.crashesInTrial : works();
        return up ? ok({ service: "minsky-reviewer", commit: "abc" }) : bad;
      }
      return ok();
    },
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

test.each([["crashesInTrial"], ["cannotDownload"]] as const)(
  "a version that %s never touches the running one",
  async (fault) => {
    const lab = cluster();
    lab[fault] = true;
    expect(await lab.deploy()).toBe(false);
    expect(lab.swaps).toEqual([]);
    expect(lab.said.at(-1)).toContain("keeps running, nothing was changed");
    expect(lab.commands.filter((line) => line.includes("delete"))).toHaveLength(3);
  }
);

test("a version that fails only after the swap is taken back", async () => {
  const lab = cluster();
  lab.crashesLater = true;
  expect(await lab.deploy()).toBe(false);
  expect(lab.swaps).toEqual([NEW, OLD]);
  expect(lab.said.at(-1)).toBe("The old version runs again.");
  expect(lab.time).toBeLessThan(START_MS + MINUTE);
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
  await Bun.sleep(0);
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
  expect([manifest.kind, manifest.metadata.name, manifest.spec.replicas]).toEqual([
    ...["Deployment", "ops", 1],
  ]);
  expect(imageOf(manifest.spec.template.spec)).toBe("ghcr.io/edobry/minsky:main-1");
});

test("only the init container of the Reviewer gets the login for migrations", () => {
  const pod = renderService("reviewer", NEW).spec.template.spec;
  const [migrate] = pod.initContainers ?? [];
  expect(JSON.stringify(migrate)).toContain('"name":"migrate-env"');
  expect(JSON.stringify(pod.containers)).not.toContain("migrate");
  expect(renderService("ops", NEW).spec.template.spec.initContainers).toBeUndefined();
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
