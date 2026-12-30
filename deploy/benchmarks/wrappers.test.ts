/* eslint-disable custom/no-real-fs-in-tests -- the subject is what the real shell scripts do to a real git repository; each test has its own mkdtemp folder */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPayload, sha256 } from "./payload";
import { WRAPPERS, type Role } from "./scripts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const BINARY = new Uint8Array([0, 255, 1, 254, 0, 13, 10, 0]);

function git(project: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", project, ...args], {
    env: { PATH: process.env["PATH"] ?? "", HOME: project, GIT_CONFIG_NOSYSTEM: "1" },
    timeout: 10_000,
  });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

/** A repository whose working tree already differs from HEAD, as a FeatureBench image's does. */
function makeProject(root: string): string {
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.email", "t@example.com");
  git(project, "config", "user.name", "t");
  writeFileSync(join(project, ".gitignore"), "ignored/\n");
  writeFileSync(join(project, "code.py"), "def add(a, b):\n    return a + b\n");
  writeFileSync(join(project, "removed_test.py"), "assert True\n");
  writeFileSync(join(project, "tool.sh"), "echo tool\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "init");
  writeFileSync(join(project, "code.py"), "def add(a, b):\n    raise NotImplementedError\n");
  rmSync(join(project, "removed_test.py"));
  writeFileSync(join(project, "leftover.txt"), "from the image\n");
  return project;
}

/** Everything of the project's own git state that a wrapper must leave alone. */
function gitState(project: string) {
  const read = (name: string) => sha256(readFileSync(join(project, ".git", name)));
  return {
    index: read("index"),
    head: read("HEAD"),
    config: read("config"),
    ref: read("refs/heads/main"),
    objects: git(project, "count-objects", "-v"),
  };
}

interface Run {
  record: Record<string, unknown>;
  recordBytes: number;
  stdout: string;
  payload: Uint8Array | undefined;
  exit: number;
}

/** A closed port on the loopback stands for every address that must not answer. */
async function run(role: Role, root: string, env: Record<string, string>): Promise<Run> {
  const record = join(root, `${role}.record`);
  const child = Bun.spawn(["sh", "-c", WRAPPERS[role]], {
    cwd: root,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: root,
      TRIAL_PROJECT: join(root, "project"),
      TRIAL_STAGE: join(root, "stage"),
      TRIAL_LOGS_DIR: join(root, "logs"),
      TRIAL_TESTS_DIR: join(root, "tests"),
      TRIAL_SOLUTION_DIR: join(root, "solution"),
      TRIAL_RECORD: record,
      TRIAL_CGROUP: join(root, "cgroup"),
      TRIAL_TIME_LIMIT: "30",
      TRIAL_SUBMISSION_CAP: "100000",
      TRIAL_CONTROL: "untouched",
      TRIAL_NODE_IP: "127.0.0.1",
      TRIAL_NODE_PORT: "1",
      TRIAL_OUTSIDE_IP: "127.0.0.1",
      TRIAL_OUTSIDE_PORT: "1",
      TRIAL_LOOKUP_NAME: "nothing.invalid",
      KUBERNETES_SERVICE_HOST: "127.0.0.1",
      KUBERNETES_SERVICE_PORT: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!existsSync(record)) throw new Error(`no record; exit ${exit}; ${stderr}`);
  const text = readFileSync(record, "utf8");
  return {
    record: JSON.parse(text),
    recordBytes: Buffer.byteLength(text),
    stdout,
    payload: readPayload(stdout),
    exit,
  };
}

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "trial-"));
  roots.push(root);
  return root;
}

function stage(root: string, folder: string, name: string, content: string | Uint8Array) {
  mkdirSync(join(root, "stage", folder), { recursive: true });
  writeFileSync(join(root, "stage", folder, name), content);
}

/** A grader's own copy of the image, and the worker's submission mounted beside it. */
function graderRoot(worker: Run, testScript = "#!/bin/sh\necho 1 > $TRIAL_LOGS_DIR/reward.txt\n") {
  const root = newRoot();
  const project = makeProject(root);
  stage(root, "submission", "submission.diff", worker.payload ?? new Uint8Array());
  stage(root, "tests", "test.sh", testScript);
  const env = {
    TRIAL_BASE_TREE: String(worker.record["baseTree"]),
    TRIAL_FINAL_TREE: String(worker.record["finalTree"]),
    TRIAL_EVIDENCE: "pytest-summary",
  };
  return { root, project, env };
}

const SOLVE = `#!/bin/sh
cd "$TRIAL_PROJECT"
printf 'def add(a, b):\\n    return b + a\\n' > code.py
printf '\\000\\377\\001\\376\\000\\015\\012\\000' > data.bin
chmod +x tool.sh
mkdir -p new ignored
echo hello > new/file.txt
echo cache > ignored/cache
test "$DEBIAN_FRONTEND" = noninteractive || exit 9
exit 3
`;

describe("worker and grader on a repository that differs from HEAD", () => {
  test("an untouched control gives an empty diff that the grader grades without applying", async () => {
    const root = newRoot();
    const project = makeProject(root);
    const before = gitState(project);
    const worker = await run("worker", root, {});
    expect(worker.record["detail"]).toBe("");
    expect(worker.record["outcome"]).toBe("ok");
    expect(worker.exit).toBe(0);
    expect(worker.record["finalTree"]).toBe(worker.record["baseTree"]);
    expect(worker.payload?.length).toBe(0);
    expect(worker.record["payloadBytes"]).toBe(0);
    expect(gitState(project)).toEqual(before);

    const grader = graderRoot(worker);
    const graderBefore = gitState(grader.project);
    const graded = await run("grader", grader.root, grader.env);
    expect(graded.record["outcome"]).toBe("ok");
    expect(graded.record["rewardFile"]).toBe("reward.txt");
    expect(graded.record["testExit"]).toBe(0);
    expect(gitState(grader.project)).toEqual(graderBefore);
  });

  test("carries edits, a binary file, a mode change and a new file to the grader", async () => {
    const root = newRoot();
    const project = makeProject(root);
    stage(root, "solution", "solve.sh", SOLVE);
    const before = gitState(project);
    const worker = await run("worker", root, { TRIAL_CONTROL: "reference" });
    expect(worker.record["outcome"]).toBe("ok");
    expect(worker.record["solveExit"]).toBe(3);
    expect(worker.record["ignoredChanged"]).toBe(1);
    expect(worker.payload && sha256(worker.payload)).toBe(worker.record["payloadSha256"] as string);
    expect(worker.payload?.length).toBe(worker.record["payloadBytes"] as number);
    expect(worker.stdout.trimEnd().endsWith("-----END TRIAL PAYLOAD-----")).toBe(true);
    expect(gitState(project)).toEqual(before);

    const grader = graderRoot(
      worker,
      `#!/bin/sh
echo "=== Running FAIL_TO_PASS tests ==="
echo "a line of test output that is not evidence"
echo "=========================== short test summary info ============================"
echo "PASSED tests/test_add.py::test_add"
echo "============================== 1 passed in 0.01s ==============================="
echo '{"reward": 1}' > "$TRIAL_LOGS_DIR/reward.json"
echo 0 > "$TRIAL_LOGS_DIR/reward.txt"
exit 7
`
    );
    const graded = await run("grader", grader.root, grader.env);
    expect(graded.record["detail"]).toBe("");
    expect(graded.record["finalTree"]).toBe(worker.record["finalTree"] as string);
    expect(graded.record["testExit"]).toBe(7);
    expect(graded.record["rewardFile"]).toBe("reward.json");
    expect(graded.record["rewardText"]).toBe('{"reward": 1}');
    const evidence = new TextDecoder().decode(graded.payload);
    expect(evidence).toContain("PASSED tests/test_add.py::test_add");
    expect(evidence).toContain("1 passed in 0.01s");
    expect(evidence).not.toContain("not evidence");
    expect(new Uint8Array(readFileSync(join(grader.project, "data.bin")))).toEqual(BINARY);
    expect(statSync(join(grader.project, "tool.sh")).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(grader.project, "new", "file.txt"), "utf8")).toBe("hello\n");
  });

  test("the marker control adds one file", async () => {
    const root = newRoot();
    makeProject(root);
    const worker = await run("worker", root, { TRIAL_CONTROL: "marker" });
    const diff = new TextDecoder().decode(worker.payload);
    expect(diff.match(/^diff --git .*$/gm)).toEqual([
      "diff --git a/TRIAL_MARKER.txt b/TRIAL_MARKER.txt",
    ]);
  });
});

describe("what a wrapper records instead of going on", () => {
  test("a reachable address", async () => {
    const root = newRoot();
    makeProject(root);
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const worker = await run("worker", root, { TRIAL_OUTSIDE_PORT: String(listener.port) });
      expect(worker.record["reason"]).toBe("network not in the required state");
      expect(worker.record["detail"]).toBe("an outside address is reachable");
      expect(worker.record["baseTree"]).toBeUndefined();
    } finally {
      listener.stop(true);
    }
  });

  test("a name that resolves, and an unknown node address", async () => {
    const root = newRoot();
    makeProject(root);
    const resolves = await run("worker", root, { TRIAL_LOOKUP_NAME: "localhost" });
    expect(resolves.record["detail"]).toBe("a name lookup succeeded");
    const unknown = await run("worker", root, { TRIAL_NODE_IP: "" });
    expect(unknown.record["detail"]).toBe("the node address is unknown");
  });

  test("a project git will not read", async () => {
    const root = newRoot();
    mkdirSync(join(root, "project"));
    const worker = await run("worker", root, {});
    expect(worker.record["reason"]).toBe("git refused the project directory");
    expect(worker.exit).toBe(0);
  });

  test("a submission over the cap", async () => {
    const root = newRoot();
    makeProject(root);
    const worker = await run("worker", root, {
      TRIAL_CONTROL: "marker",
      TRIAL_SUBMISSION_CAP: "10",
    });
    expect(worker.record["reason"]).toBe("submission over the size cap");
    expect(worker.payload).toBeUndefined();
  });

  test("a solution that runs past the time limit", async () => {
    const root = newRoot();
    makeProject(root);
    stage(root, "solution", "solve.sh", "#!/bin/sh\nexec sleep 20\n");
    const worker = await run("worker", root, {
      TRIAL_CONTROL: "reference",
      TRIAL_TIME_LIMIT: "1",
    });
    expect(worker.record["reason"]).toBe("time limit");
  });

  test("a child the kernel killed for memory, with the peak", async () => {
    const root = newRoot();
    makeProject(root);
    mkdirSync(join(root, "cgroup"));
    writeFileSync(join(root, "cgroup", "memory.events"), "oom_kill 0\n");
    writeFileSync(join(root, "cgroup", "memory.peak"), "12345\n");
    stage(
      root,
      "solution",
      "solve.sh",
      `#!/bin/sh\necho 'oom_kill 1' > ${join(root, "cgroup", "memory.events")}\nexit 137\n`
    );
    const worker = await run("worker", root, { TRIAL_CONTROL: "reference" });
    expect(worker.record["reason"]).toBe("out of memory");
    expect(worker.record["peakMemoryBytes"]).toBe(12345);
  });

  test("a grader whose image starts from another tree, or cannot reach the worker's tree", async () => {
    const root = newRoot();
    makeProject(root);
    const worker = await run("worker", root, { TRIAL_CONTROL: "marker" });

    const other = graderRoot(worker);
    writeFileSync(join(other.project, "code.py"), "different\n");
    const differs = await run("grader", other.root, other.env);
    expect(differs.record["reason"]).toBe("starting tree differs");

    const clash = graderRoot(worker);
    stage(clash.root, "submission", "submission.diff", "not a diff\n");
    const refused = await run("grader", clash.root, clash.env);
    expect(refused.record["reason"]).toBe("diff did not apply");

    const final = graderRoot(worker);
    const wrong = await run("grader", final.root, {
      ...final.env,
      TRIAL_FINAL_TREE: "0".repeat(40),
    });
    expect(wrong.record["reason"]).toBe("final tree differs");
  });

  test("a test script that writes no reward, even over a stale one", async () => {
    const root = newRoot();
    makeProject(root);
    const worker = await run("worker", root, {});
    const grader = graderRoot(worker, "#!/bin/sh\nexit 2\n");
    mkdirSync(join(grader.root, "logs"));
    writeFileSync(join(grader.root, "logs", "reward.txt"), "1\n");
    const graded = await run("grader", grader.root, grader.env);
    expect(graded.record["reason"]).toBe("no reward");
    expect(graded.record["testExit"]).toBe(2);
  });

  test("a record under 4,096 bytes even when every text is long", async () => {
    const root = newRoot();
    makeProject(root);
    const worker = await run("worker", root, {});
    const noise = 'x"\\\\'.repeat(3000);
    const grader = graderRoot(
      worker,
      `#!/bin/sh
cat > "$TRIAL_LOGS_DIR/reward.txt" <<'END'
${noise}
END
cp "$TRIAL_LOGS_DIR/reward.txt" "$TRIAL_LOGS_DIR/reason.txt"
`
    );
    const graded = await run("grader", grader.root, grader.env);
    expect(graded.record["outcome"]).toBe("ok");
    expect(graded.recordBytes).toBeLessThan(4096);

    const failed = await run("worker", root, { TRIAL_CONTROL: noise });
    expect(failed.record["reason"]).toBe("wrapper step failed");
    expect(failed.recordBytes).toBeLessThan(4096);
  });

  test("ordinary dot files of a task reach the pod", async () => {
    const root = newRoot();
    makeProject(root);
    const names = [".env", ".config/settings", "sub/.fixture"];
    for (const folder of [".config", "sub"]) {
      mkdirSync(join(root, "stage", "solution", folder), { recursive: true });
    }
    for (const name of names) stage(root, "solution", name, "kept\n");
    stage(root, "solution", "solve.sh", "#!/bin/sh\nexit 0\n");
    const worker = await run("worker", root, { TRIAL_CONTROL: "reference" });
    expect(worker.record["solveExit"]).toBe(0);
    for (const name of names) expect(existsSync(join(root, "solution", name))).toBe(true);
  });

  test("files staged the way Kubernetes mounts a ConfigMap", async () => {
    const root = newRoot();
    makeProject(root);
    const mount = join(root, "stage", "solution");
    mkdirSync(join(mount, "..data", "lib"), { recursive: true });
    writeFileSync(
      join(mount, "..data", "solve.sh"),
      '#!/bin/sh\ncp "$TRIAL_SOLUTION_DIR/lib/content" "$TRIAL_PROJECT/copied"\n'
    );
    writeFileSync(join(mount, "..data", "lib", "content"), "staged\n");
    chmodSync(join(mount, "..data", "solve.sh"), 0o444);
    Bun.spawnSync(["ln", "-s", "..data/solve.sh", join(mount, "solve.sh")], { timeout: 5000 });
    Bun.spawnSync(["ln", "-s", "..data/lib", join(mount, "lib")], { timeout: 5000 });
    const worker = await run("worker", root, { TRIAL_CONTROL: "reference" });
    expect(worker.record["solveExit"]).toBe(0);
    expect(new TextDecoder().decode(worker.payload)).toContain("+staged");
    expect(existsSync(join(root, "solution", "..data"))).toBe(false);
  });
});
