import { describe, expect, test } from "bun:test";
import {
  carrierPlan,
  cleanEnvironment,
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
