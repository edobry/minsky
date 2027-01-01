import { describe, expect, test } from "bun:test";
import {
  carrierCommands,
  carrierPlan,
  generationPaths,
  cleanEnvironment,
  collectCommandOutput,
  checkConfig,
  checkGolden,
  checkLink,
  checkToolchain,
  checkTree,
  CLOVE_SHA256,
  NAME,
  SEED_FILE,
} from "./seed";

const MAIN = "a".repeat(40);
const HOME = "/private/image/home";
const REPO = "/private/image/source";
const BUN = "/tools/bun";
const PLAN = carrierPlan(REPO, MAIN, BUN, HOME);
const ENV = cleanEnvironment(HOME);
const CONFIG = {
  base: "main",
  fetch: false,
  spare: false,
  exec: "none",
  env: {},
  copy: [],
  refresh: { auto: false },
  prune: { auto: false },
  trash: { keep_secs: 0 },
  steps: [{ name: NAME, warm: PLAN.warm, watch: [SEED_FILE] }],
};
const GOLDEN = {
  generation: 1,
  commit: MAIN,
  dirty: false,
  copied: [],
  failed_steps: [],
  steps: [NAME],
};
const TOOLS = {
  platform: "darwin",
  arch: "arm64",
  version: "clove 0.1.67",
  digest: CLOVE_SHA256,
  bun: "1.5.0",
};

describe("Clove seed policy", () => {
  test("waits for carrier creation before staging any seed metadata", async () => {
    const started: string[] = [];
    const first = Promise.withResolvers<string>();
    const commands = carrierCommands(
      generationPaths(HOME, "a".repeat(32), "93a1fb52-60b6-497d-8585-5a24bab952ea"),
      "/tools/clove",
      async ({ args }) => {
        started.push(args[0] ?? "");
        return started.length === 1 ? first.promise : "";
      }
    );

    const building = commands.initialize();
    expect(started).toEqual(["init"]);
    first.resolve("");
    await building;
    expect(started).toEqual(["init", "add", "-c"]);
  });

  test("accepts only the pinned platform and release", () => {
    checkToolchain(TOOLS);
    for (const change of [
      { arch: "x64" },
      { platform: "linux" },
      { digest: "unknown" },
      { version: "clove 0.1.68" },
      { bun: "1.4.0" },
    ]) {
      expect(() => checkToolchain({ ...TOOLS, ...change })).toThrow("toolchain");
    }
  });

  test("the isolated carrier warms only a pinned commit with a controlled install", () => {
    const parsed = Bun.TOML.parse(PLAN.toml);

    expect(parsed).toMatchObject({
      base: "main",
      spare: false,
      copy: [],
      refresh: { auto: false },
      step: CONFIG.steps,
    });
    expect(PLAN.warm).toContain(MAIN);
    expect(PLAN.warm).toContain("fetch --depth=1 --no-tags");
    expect(PLAN.warm).toContain("--no-env-file");
    expect(PLAN.warm).toContain("--ignore-scripts");
    expect(PLAN.warm).toContain("--frozen-lockfile");
    expect(PLAN.warm).toContain("--backend=copyfile");
    expect(ENV).toMatchObject({ HOME, GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" });
    expect(ENV.CLOVE_NO_SERVICE).toBe("1");
    expect(ENV.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
    expect(Object.keys(ENV).filter((k) => /TOKEN|PASSWORD|SSH|AUTH|PROXY/.test(k))).toEqual([]);
  });

  test("rejects noncanonical or shell-active source paths and unpinned revisions", () => {
    for (const unsafe of ["../checkout", "/tmp/../source", "/tmp/x;touch", "/tmp/$(id)"]) {
      expect(() => carrierPlan(unsafe, MAIN, BUN, HOME)).toThrow();
    }
    expect(() => carrierPlan(REPO, "main", BUN, HOME)).toThrow();
  });

  test("rejects inherited steps, copied files, enabled refresh and injected variables", () => {
    checkConfig(CONFIG, PLAN.warm);
    for (const change of [
      { steps: [...CONFIG.steps, CONFIG.steps[0]] },
      { steps: [{ ...CONFIG.steps[0], teardown: "unapproved" }] },
      { copy: [".env"] },
      { spare: true },
      { refresh: { auto: true } },
      { env: { PATH: "/tmp" } },
      { trash: { keep_secs: 3600 } },
    ]) {
      expect(() => checkConfig({ ...CONFIG, ...change }, PLAN.warm)).toThrow("configuration");
    }
  });

  test("requires a complete, clean warm of the exact carrier commit", () => {
    checkGolden(GOLDEN, MAIN);
    for (const change of [
      { commit: "b".repeat(40) },
      { dirty: true },
      { copied: ["data"] },
      { failed_steps: [NAME] },
      { steps: [] },
      { generation: 2 },
    ]) {
      expect(() => checkGolden({ ...GOLDEN, ...change }, MAIN)).toThrow("incomplete");
    }
  });

  test("rejects credential files and malformed tree records before installation", () => {
    const row = (name: string) => `100644 blob ${MAIN}\t${name}\0`;
    checkTree(row("package.json") + row("services/reviewer/.env.local.example"));
    for (const name of [".env", "apps/.env.local", ".npmrc", ".netrc", ".mcp.json", "key.pem"]) {
      expect(() => checkTree(row(name))).toThrow("unsafe");
    }
    expect(() => checkTree("truncated")).toThrow("unsafe");
  });

  test("rejects all tracked links and pre-populated dependency directories before warming", () => {
    const row = (path: string, mode: string) => `${mode} blob ${MAIN}\t${path}\0`;
    for (const name of ["src/file", "node_modules", "packages/x/node_modules/pkg"]) {
      expect(() => checkTree(row(name, "120000"))).toThrow("unsafe");
    }
    for (const name of ["Node_Modules", "packages/x/NODE_MODULES/pkg", "node_modules/pkg"]) {
      expect(() => checkTree(row(name, "100644"))).toThrow("unsafe");
    }
    expect(() => checkTree(row("src/node_modules.ts", "100644"))).not.toThrow();
  });

  test("requires relative links whose lexical and resolved targets stay in this checkout", () => {
    const link = `${REPO}/node_modules/@minsky/shared`;
    const local = `${REPO}/packages/shared`;
    const relative = "../../packages/shared";

    checkLink(REPO, link, relative, local);
    for (const [to, resolved] of [
      [local, local],
      ["../../../outside", local],
      [relative, `${REPO}-other/packages/shared`],
      [relative, ""],
    ] as const) {
      expect(() => checkLink(REPO, link, to, resolved)).toThrow("link");
    }
  });
});

const COMMAND = "/tools/inspect";
const LIMIT = 4;
const REFUSAL = new Error("Unconfirmed Clove operation (inspect)");

function output(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function child(stdout: string, stderr = "", code = 0) {
  return {
    stdout: output(Buffer.from(stdout)),
    stderr: output(Buffer.from(stderr)),
    exited: Promise.resolve(code),
    kill() {},
  };
}

describe("Clove command output", () => {
  test("accepts split UTF-8 at the byte limit without retaining diagnostic output", async () => {
    const process = child("", "ok");
    process.stdout = output(Uint8Array.of(0xc3), Uint8Array.of(0xa9));

    expect(await collectCommandOutput(process, COMMAND, LIMIT)).toBe("é");
  });

  test("counts bytes rather than characters on stdout", async () => {
    await expect(collectCommandOutput(child("ééé"), COMMAND, LIMIT)).rejects.toEqual(REFUSAL);
  });

  test("bounds stderr even when diagnostics are permitted", async () => {
    await expect(collectCommandOutput(child("", "private"), COMMAND, LIMIT)).rejects.toEqual(
      REFUSAL
    );
  });

  test("shares the output budget across both pipes", async () => {
    await expect(collectCommandOutput(child("abc", "de"), COMMAND, LIMIT)).rejects.toEqual(REFUSAL);
  });

  for (const overflow of ["stdout", "stderr"]) {
    test(`terminates and reaps the child with a pending peer read on ${overflow} overflow`, async () => {
      const exit = Promise.withResolvers<number>();
      const signals: string[] = [];
      const cancelled = new Set<string>();
      let exited = false;
      const pipe = (name: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (name === overflow) {
              controller.enqueue(new Uint8Array(LIMIT));
              controller.enqueue(Uint8Array.of(1));
            }
          },
          cancel() {
            cancelled.add(name);
          },
        });
      const process = {
        stdout: pipe("stdout"),
        stderr: pipe("stderr"),
        exited: exit.promise.then((code) => {
          exited = true;
          return code;
        }),
        kill(signal: string) {
          signals.push(signal);
          exit.resolve(137);
        },
      };

      await expect(collectCommandOutput(process, COMMAND, LIMIT)).rejects.toEqual(REFUSAL);

      expect(signals).toEqual(["SIGKILL"]);
      expect(cancelled).toEqual(new Set(["stdout", "stderr"]));
      expect(exited).toBe(true);
    });
  }

  test("refuses nonzero exit, diagnostic output in quiet mode and pipe errors safely", async () => {
    const broken = child("");
    broken.stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("private diagnostic"));
      },
    });

    await expect(collectCommandOutput(child("", "", 1), COMMAND, LIMIT)).rejects.toEqual(REFUSAL);
    await expect(collectCommandOutput(child("", "x"), COMMAND, LIMIT, true)).rejects.toEqual(
      REFUSAL
    );
    await expect(collectCommandOutput(broken, COMMAND, LIMIT)).rejects.toEqual(REFUSAL);
  });
});
