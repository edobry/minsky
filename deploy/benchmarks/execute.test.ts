import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runTrial, type Kubectl, type TrialDeps, type TrialInput } from "./execute";
import { BEGIN_PAYLOAD, END_PAYLOAD, sha256 } from "./payload";
import { checkSubmission, pathsInsideProject } from "./submission";
import { readTask } from "./task-folder";

const LAUNCH_FAILED = "launch failed";
const NO_RECORD = "record missing or unreadable";
const OURS = "bench-t1";
const task = readTask(join(import.meta.dir, "fixtures", "featurebench-shape"));

const INPUT: TrialInput = {
  task,
  suite: "featurebench",
  control: "reference",
  trialId: "t1",
  image: "example:tag",
  place: { imagesImported: true, backend: "fake", emulation: "none" },
  outDir: "/mock/out/t1",
  kubeconfig: "/mock/trials/kubeconfig",
  context: "trials",
  version: "0.1.0",
};

const bytes = (text: string) => new TextEncoder().encode(text);
const DIFF = bytes("diff --git a/x b/x\nnew file mode 100644\n");
const EVIDENCE = bytes("===== 1 passed in 0.01s =====\n");
const block = (payload: Uint8Array<ArrayBuffer>) =>
  `output\n${BEGIN_PAYLOAD}\n${Buffer.from(Bun.gzipSync(payload)).toString("base64")}\n${END_PAYLOAD}\n`;

const record = (role: string, payload: Uint8Array, extra: object) =>
  JSON.stringify({
    v: 1,
    role,
    outcome: "ok",
    reason: "",
    detail: "",
    baseTree: "a".repeat(40),
    finalTree: "b".repeat(40),
    payloadSha256: sha256(payload),
    payloadBytes: payload.length,
    ...extra,
  });

interface Metadata {
  name?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

interface Manifest {
  kind: string;
  metadata: Metadata;
}

interface Script {
  leftover?: string;
  createFails?: boolean;
  workerStaysAfterDelete?: boolean;
  namespaceStays?: boolean;
  /** Namespaces that appear right after the leftover check, as another launcher would make them. */
  arrives?: Record<string, Metadata>;
  /** The server creates the namespace, and the call still reports a failure. */
  namespaceCreateErrorsAfter?: boolean;
  namespaceUnreadable?: boolean;
  /** The worker pod is Pending until the first time, then Running until the second. */
  workerRunsFrom?: number;
  workerRunsUntil?: number;
  workerPodReason?: string;
  workerWaiting?: string;
  workerTerminated?: string;
  workerRecord?: string;
  workerLog?: string;
  graderRecord?: string;
  graderLog?: string;
}

function world(script: Script = {}) {
  const calls: string[][] = [];
  const inputs: string[] = [];
  const files = new Map<string, string>();
  const namespaces = new Map<string, Metadata>();
  let clock = 0;
  let tokens = 0;
  let listed = false;
  let podDeleted = false;

  const phaseOf = (role: "worker" | "grader") => {
    if (role === "worker" && script.workerPodReason) return "Failed";
    if (role === "worker" && script.workerWaiting) return "Pending";
    if (role === "worker" && clock < (script.workerRunsUntil ?? 0)) {
      return clock < (script.workerRunsFrom ?? 0) ? "Pending" : "Running";
    }
    return "Succeeded";
  };

  const pod = (role: "worker" | "grader") => {
    const waiting = role === "worker" ? script.workerWaiting : undefined;
    const message =
      role === "worker"
        ? (script.workerRecord ?? record("worker", DIFF, { solveExit: 0 }))
        : (script.graderRecord ??
          record("grader", EVIDENCE, { rewardFile: "reward.txt", rewardText: "1" }));
    const terminated = { reason: script.workerTerminated ?? "Completed", message };
    const phase = phaseOf(role);
    let state: object = phase === "Running" ? { running: {} } : { terminated };
    if (waiting) state = { waiting: { reason: waiting } };
    return JSON.stringify({
      metadata: { uid: `uid-${role}` },
      status: {
        phase,
        reason: role === "worker" ? script.workerPodReason : undefined,
        containerStatuses: [{ state }],
      },
    });
  };

  const selected = (selector: string) => {
    const [key = "", value] = selector.split("=");
    return [...namespaces]
      .filter(([, ns]) => (value === undefined ? ns.labels?.[key] : ns.labels?.[key] === value))
      .map(([name]) => name);
  };

  const kubectl: Kubectl = async (args, options) => {
    calls.push(args);
    if (options.input) inputs.push(options.input);
    const [verb, kind, name = ""] = args.slice(4);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
    const selector = args.includes("-l") ? args[args.indexOf("-l") + 1] : undefined;

    if (verb === "get" && kind === "namespaces") {
      const found = selected(selector ?? "").map((ns) => `namespace/${ns}`);
      if (listed) return ok(found.join("\n"));
      listed = true;
      for (const [ns, metadata] of Object.entries(script.arrives ?? {})) {
        namespaces.set(ns, metadata);
      }
      return ok(script.leftover ?? "");
    }
    if (verb === "get" && kind === "namespace") {
      if (script.namespaceUnreadable) return fail("connection refused");
      const found = namespaces.get(name);
      return ok(found ? JSON.stringify({ metadata: found }) : "");
    }
    if (verb === "delete" && kind?.startsWith("namespace")) {
      const doomed = selector ? selected(selector) : [name];
      if (!script.namespaceStays) doomed.forEach((ns) => namespaces.delete(ns));
      return ok();
    }
    if (verb === "create") {
      if (script.createFails) return fail("forbidden");
      // As with kubectl, a List goes on past an item that already exists.
      const made = (JSON.parse(options.input ?? "").items as Manifest[]).find(
        (item) => item.kind === "Namespace"
      );
      if (!made) return ok();
      const madeName = made.metadata.name ?? "";
      if (namespaces.has(madeName)) return fail("AlreadyExists");
      namespaces.set(madeName, made.metadata);
      return script.namespaceCreateErrorsAfter ? fail("timed out") : ok();
    }
    if (verb === "get" && kind === "pod") return ok(pod(name as "worker" | "grader"));
    if (verb === "get" && kind === "pods") {
      const there = !podDeleted || script.workerStaysAfterDelete;
      return ok(JSON.stringify({ items: there ? [{ metadata: { uid: "uid-worker" } }] : [] }));
    }
    if (verb === "delete" && kind === "pod") podDeleted = true;
    if (verb === "logs") {
      return ok(
        kind === "worker"
          ? (script.workerLog ?? block(DIFF))
          : (script.graderLog ?? block(EVIDENCE))
      );
    }
    return ok();
  };

  const deps: TrialDeps = {
    kubectl,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    home: "/mock/home",
    newToken: () => `token-${++tokens}`,
    realpath: (path) => (path === "/mock/link" ? "/mock/home/.kube/config" : path),
    exists: (path) => files.has(path),
    write: (path, content) => {
      files.set(path, typeof content === "string" ? content : new TextDecoder().decode(content));
    },
  };
  const created = () => inputs.map((body) => JSON.parse(body).items as Manifest[]);
  const graderPods = () =>
    created()
      .flat()
      .filter((item) => item.kind === "Pod" && item.metadata.name === "grader");
  const stopped = () => files.has("/mock/out/STOP");
  const namespaceDeletions = () =>
    calls.filter((args) => args[4] === "delete" && args[5] !== "pod");
  return { deps, calls, files, namespaces, created, graderPods, stopped, namespaceDeletions };
}

describe("runTrial", () => {
  test("goes worker, removal, grader, teardown, and writes the result", async () => {
    const w = world();
    const result = await runTrial(INPUT, w.deps);
    expect(result.outcome).toBe("scored");
    expect(result.reward).toEqual({ reward: 1 });
    expect(result.executor).toEqual({
      name: "benchmark-planner",
      version: "0.1.0",
      backend: "fake",
      emulation: "none",
    });
    expect(result.trees).toEqual({ base: "a".repeat(40), final: "b".repeat(40) });
    expect(result.hashes).toEqual({
      submissionSha256: sha256(DIFF),
      evidenceSha256: sha256(EVIDENCE),
    });
    expect(Object.keys(result.stepsMs)).toEqual([
      "createWorker",
      "worker",
      "removeWorker",
      "createGrader",
      "grader",
      "teardown",
    ]);
    for (const args of w.calls) {
      expect(args.slice(0, 4)).toEqual([
        "--kubeconfig",
        "/mock/trials/kubeconfig",
        "--context",
        "trials",
      ]);
      expect(args[4]).not.toBe("apply");
    }
    const order = w.calls.map((args) => `${args[4]} ${args[5]}`);
    expect(order.indexOf("delete pod")).toBeLessThan(order.lastIndexOf("create -f"));
    for (const name of ["worker.log", "grader.log", "worker-phase.json", "grader-phase.json"]) {
      expect(w.files.has(`/mock/out/t1/${name}`)).toBe(true);
    }
    expect(JSON.parse(w.files.get("/mock/out/t1/result.json") ?? "").outcome).toBe("scored");
    expect(w.stopped()).toBe(false);
  });

  test("creates no grader when the worker is still there after deletion", async () => {
    const w = world({ workerStaysAfterDelete: true });
    const result = await runTrial(INPUT, w.deps);
    expect(result.reason).toBe("worker removal unverified");
    expect(w.graderPods()).toHaveLength(0);
    expect(w.stopped()).toBe(true);
    expect(w.namespaceDeletions()).toHaveLength(1);
  });

  test("takes the place's own check of removal", async () => {
    const w = world();
    const result = await runTrial(INPUT, { ...w.deps, confirmRemoved: async () => false });
    expect(result.reason).toBe("worker removal unverified");
    expect(w.graderPods()).toHaveLength(0);
  });

  test("writes the stop marker when teardown cannot be confirmed", async () => {
    const w = world({ namespaceStays: true });
    const result = await runTrial(INPUT, w.deps);
    expect(result.outcome).toBe("unscored");
    expect(result.reason).toBe("teardown unverified");
    expect(result.reward).toEqual({ reward: 1 });
    expect(w.stopped()).toBe(true);
  });

  const unscored: [string, Script, string][] = [
    ["the image cannot start", { workerWaiting: "ErrImageNeverPull" }, "image did not start"],
    ["the pod stays pending", { workerWaiting: "ContainerCreating" }, "image did not start"],
    ["the pod is killed", { workerTerminated: "OOMKilled", workerRecord: "" }, "out of memory"],
    ["there is no record", { workerRecord: "" }, NO_RECORD],
    ["the log lost the submission", { workerLog: "cut" }, NO_RECORD],
    [
      "the submission is not the recorded one",
      { workerLog: block(bytes("diff --git a/y b/y\n")) },
      "submission failed its checks",
    ],
    ["the create is refused", { createFails: true }, LAUNCH_FAILED],
  ];
  for (const [name, script, reason] of unscored) {
    test(`creates no grader when ${name}`, async () => {
      const w = world(script);
      const result = await runTrial(INPUT, w.deps);
      expect(result.reason).toBe(reason as never);
      expect(w.graderPods()).toHaveLength(0);
      expect([...w.namespaces.keys()]).toEqual([]);
    });
  }

  test("does not score when the evidence differs from the grader's record", async () => {
    const w = world({ graderLog: block(bytes("===== 2 passed in 0.01s =====\n")) });
    expect((await runTrial(INPUT, w.deps)).reason).toBe(NO_RECORD);
  });
});

/** Another run's namespace for the same trial id: same label, another owner. */
const THEIRS: Metadata = {
  labels: { "benchmark-trial": "t1" },
  annotations: { "benchmark-planner/owner": "another-run" },
};

describe("cleanup touches only the namespace this run created", () => {
  test("leaves a namespace of the same name that another launcher made first", async () => {
    const w = world({ arrives: { [OURS]: THEIRS } });
    const result = await runTrial(INPUT, w.deps);
    expect([...w.namespaces.keys()]).toEqual([OURS]);
    expect(w.namespaceDeletions()).toHaveLength(0);
    expect(
      w
        .created()
        .flat()
        .map((item) => item.kind)
    ).toEqual(["Namespace"]);
    expect(result.reason).toBe(LAUNCH_FAILED);
    expect(w.stopped()).toBe(false);
  });

  test("leaves another namespace with the same label, and deletes its own by name", async () => {
    const w = world({ arrives: { "bench-other": THEIRS } });
    const result = await runTrial(INPUT, w.deps);
    expect([...w.namespaces.keys()]).toEqual(["bench-other"]);
    expect(w.namespaceDeletions().map((args) => args.slice(4, 7))).toEqual([
      ["delete", "namespace", OURS],
    ]);
    expect(result.outcome).toBe("scored");
  });

  test("removes its namespace when the create reports a failure after making it", async () => {
    const w = world({ namespaceCreateErrorsAfter: true });
    const result = await runTrial(INPUT, w.deps);
    expect(result.reason).toBe(LAUNCH_FAILED);
    expect([...w.namespaces.keys()]).toEqual([]);
    expect(w.stopped()).toBe(false);
  });

  test("deletes nothing and stops when it cannot read whose the namespace is", async () => {
    const w = world({ namespaceUnreadable: true });
    const result = await runTrial(INPUT, w.deps);
    expect(w.namespaceDeletions()).toHaveLength(0);
    expect(result.reason).toBe("teardown unverified");
    expect(w.stopped()).toBe(true);
  });
});

describe("waiting for a pod", () => {
  test("allows a slow start and the wrapper's time around the limited step", async () => {
    // 590s Pending, then 900s Running: the task's limit is 600s and the pod deadline adds 600s.
    const w = world({ workerRunsFrom: 590_000, workerRunsUntil: 1_490_000 });
    expect((await runTrial(INPUT, w.deps)).outcome).toBe("scored");
  });

  test("gives up on a pod that never ends", async () => {
    const w = world({ workerRunsUntil: Number.MAX_SAFE_INTEGER });
    const result = await runTrial(INPUT, w.deps);
    expect(result.reason).toBe("time limit");
    expect(result.stepsMs["worker"]).toBeLessThan(2_000_000);
  });

  test("records the pod deadline as the time limit when the wrapper left nothing", async () => {
    const w = world({ workerPodReason: "DeadlineExceeded", workerRecord: "" });
    expect((await runTrial(INPUT, w.deps)).reason).toBe("time limit");
  });
});

describe("runTrial refuses to start", () => {
  const refuses = async (input: Partial<TrialInput>, message: string, script: Script = {}) => {
    const w = world(script);
    await expect(runTrial({ ...INPUT, ...input }, w.deps)).rejects.toThrow(message);
    expect(w.created()).toHaveLength(0);
    return w;
  };

  test("with a stop marker in the output folder's parent", async () => {
    const w = world();
    w.files.set("/mock/out/STOP", "earlier");
    await expect(runTrial(INPUT, w.deps)).rejects.toThrow("stop marker");
    expect(w.calls).toHaveLength(0);
  });

  test("with a trial namespace left over", async () => {
    const w = await refuses({}, "left over", { leftover: "namespace/bench-old" });
    expect(w.calls).toHaveLength(1);
  });

  test("with no kubeconfig", async () => {
    await refuses({ kubeconfig: "" }, "explicit kubeconfig");
  });

  test("with no context", async () => {
    await refuses({ context: "" }, "explicit kubeconfig");
  });

  test("on the context local-minsky", async () => {
    await refuses({ context: "local-minsky" }, "live cluster");
  });

  test("with the default kubeconfig, however it is written", async () => {
    for (const kubeconfig of ["/mock/home/.kube/config", "~/.kube/config", "/mock/link"]) {
      await refuses({ kubeconfig }, "not a kubeconfig for trials");
    }
  });

  test("with a kubeconfig of the live cluster's folder", async () => {
    await refuses(
      { kubeconfig: "/mock/home/.local/share/minsky/cluster/x/kubeconfig" },
      "not a kubeconfig for trials"
    );
  });
});

describe("submission checks", () => {
  test("keeps every path inside the project", () => {
    const header = (path: string) => bytes(`diff --git a/${path} b/${path}\n`);
    expect(pathsInsideProject(header("src/a file.py"))).toBe(true);
    expect(pathsInsideProject(bytes('diff --git "a/\\303\\251" "b/\\303\\251"\n'))).toBe(true);
    expect(pathsInsideProject(new Uint8Array())).toBe(true);
    for (const path of ["../x", "a/../../x", "/etc/passwd", ".git/config", "a/.GIT/x"]) {
      expect(pathsInsideProject(header(path))).toBe(false);
    }
    expect(pathsInsideProject(bytes('diff --git "a/\\056\\056/x" "b/\\056\\056/x"\n'))).toBe(false);
    expect(pathsInsideProject(bytes("--- a/x\n+++ b/x\n"))).toBe(false);
  });

  test("refuses a submission over the cap", () => {
    const big = new Uint8Array(1024 * 1024);
    const parsed = JSON.parse(record("worker", big, {}));
    expect(checkSubmission(parsed, big)).toEqual({ failure: "submission over the size cap" });
  });
});
