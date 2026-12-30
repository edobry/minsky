import { describe, expect, test } from "bun:test";
import type { TokenProvider } from "@minsky/domain/auth";
import {
  createEnrollmentState,
  ENROLL_SWEEP_MS,
  ENROLL_TOKEN_LIMIT_MS,
} from "@minsky/domain/session/cloud/enrollment";
import {
  createExchangeId,
  createHandoverKeyPair,
  enrollBranch,
  writeEnrollRequest,
} from "@minsky/domain/session/cloud/key-handover";
import { createEnrollmentPass, type EnrollmentEnvironment } from "./claude-enrollment-deps";
import {
  createEnrollmentTick,
  type EnrollmentSweeperDeps,
  startClaudeEnrollmentSweeper,
} from "./claude-enrollment-sweeper";

const SECRET = "tskey-auth-kMadeUp-InventedForThisTestOnly";
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const SUFFIX = "ab12cd34";
const TAG = "tag:invented-worker";
/** What a pass says first when no Tailscale credential is stored. */
const NOT_STORED = "No Tailscale credential";

type Config = Awaited<ReturnType<EnrollmentEnvironment["loadConfig"]>>;
const CONFIG: Config = {
  github: { token: "invented-token" },
  tailscale: { oauthClientSecret: "invented-secret" },
  claudeCloud: { workerTag: TAG, enrollment: { enabled: true } },
} as Config;
const OFF: Config = { ...CONFIG, claudeCloud: { workerTag: TAG } };
const NO_CREDENTIAL: Config = { ...CONFIG, tailscale: {} };

/** A GitHub with these branches, and a Tailscale that makes the keys asked for. */
function environment(options: { config?: () => Config; origin?: string; creator?: string } = {}) {
  const branches = new Map<string, string>();
  const tailscale: { url: string; signal: unknown }[] = [];
  const providers: unknown[] = [];
  let gitHubCalls = 0;
  let originReads = 0;
  const connect = (() => ({
    ...((gitHubCalls += 1), {}),
    rest: {
      git: {
        listMatchingRefs: async () => ({
          data: [...branches.keys()].map((name) => ({ ref: `refs/heads/${name}` })),
          headers: {},
        }),
        createCommit: async ({ message }: { message: string }) => ({ data: { sha: message } }),
        createRef: async ({ ref, sha }: { ref: string; sha: string }) =>
          void branches.set(ref.replace("refs/heads/", ""), sha),
        deleteRef: async ({ ref }: { ref: string }) =>
          void branches.delete(ref.replace("heads/", "")),
      },
      repos: {
        getBranch: async ({ branch }: { branch: string }) => ({
          data: {
            commit: { sha: "c", commit: { message: branches.get(branch), tree: { sha: "t" } } },
          },
        }),
        listActivities: async () => ({
          data: [{ actor: { login: options.creator ?? "invented-owner" }, after: "c" }],
        }),
      },
    },
  })) as unknown as EnrollmentEnvironment["connect"];

  const env: EnrollmentEnvironment = {
    loadConfig: async () => (options.config ?? (() => CONFIG))(),
    originUrl: async () => {
      originReads += 1;
      return options.origin ?? "https://github.com/invented-owner/invented-repo.git";
    },
    tokens: (github) => {
      providers.push(github);
      return {
        getToken: async () => "service",
        getUserToken: async () => "user",
      } as unknown as TokenProvider;
    },
    fetch: async (url, init) => {
      tailscale.push({ url, signal: init.signal });
      if (url.endsWith("/oauth/token")) return Response.json({ access_token: "access" });
      return Response.json({
        id: "kMadeUp",
        key: SECRET,
        created: new Date(NOW).toISOString(),
        expires: new Date(NOW + 900_000).toISOString(),
        capabilities: {
          devices: {
            create: { ephemeral: true, preauthorized: true, tags: [TAG] },
          },
        },
      });
    },
    connect,
    now: () => NOW,
  };

  const ask = () => {
    const exchangeId = createExchangeId();
    const name = { suffix: SUFFIX, exchangeId };
    branches.set(
      enrollBranch({ ...name, kind: "request" }),
      writeEnrollRequest({
        exchangeId,
        suffix: SUFFIX,
        publicKey: createHandoverKeyPair().publicKey,
        createdAt: new Date(NOW).toISOString(),
      })
    );
    return enrollBranch({ ...name, kind: "answer" });
  };
  return {
    env,
    branches,
    tailscale,
    providers,
    ask,
    gitHubCalls: () => gitHubCalls,
    originReads: () => originReads,
  };
}

const run = (pass: ReturnType<typeof createEnrollmentPass>) =>
  pass({ state: createEnrollmentState() });

describe("the real dependencies of a pass", () => {
  test("answer a request of the repository owner, each Tailscale call with a limit", async () => {
    const w = environment();
    const answer = w.ask();
    const outcome = await run(createEnrollmentPass(w.env));
    expect(outcome).toMatchObject({ ran: true, report: { failed: [] } });
    expect([...w.branches.keys()]).toEqual([answer]);
    expect(w.tailscale).toHaveLength(2);
    expect(w.tailscale.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
    expect(JSON.stringify(outcome)).not.toContain(SECRET);
  });

  test("the address of origin is read once per process", async () => {
    const w = environment();
    const pass = createEnrollmentPass(w.env);
    await run(pass);
    await run(pass);
    expect(w.originReads()).toBe(1);
  });

  test("a GitHub token that does not come is given up at the declared limit", async () => {
    const w = environment();
    w.env.tokens = () =>
      ({
        getToken: () => new Promise<string>(() => {}),
        getUserToken: () => new Promise<string>(() => {}),
      }) as unknown as TokenProvider;
    const started = performance.now();
    const outcome = await run(createEnrollmentPass(w.env));
    expect(performance.now() - started).toBeLessThan(ENROLL_TOKEN_LIMIT_MS + 2_000);
    expect(JSON.stringify(outcome)).toContain("in time");
  });

  test("by default only the owner of origin may ask", async () => {
    const w = environment({ creator: "stranger" });
    w.ask();
    const outcome = await run(createEnrollmentPass(w.env));
    expect(outcome.ran && outcome.report.refused).toHaveLength(1);
    expect(w.tailscale).toEqual([]);
  });

  test.each<[string, Parameters<typeof environment>[0], string]>([
    ["a tag", { config: () => ({ ...CONFIG, claudeCloud: {} }) }, "claudeCloud.workerTag"],
    ["a credential", { config: () => NO_CREDENTIAL }, NOT_STORED],
    ["a GitHub origin", { origin: "" }, "origin"],
  ])("without %s the pass says which one is missing", async (_name, options, words) => {
    const w = environment(options);
    w.ask();
    const outcome = await run(createEnrollmentPass(w.env));
    expect(outcome.ran === false && outcome.problem).toContain(words);
    expect(w.tailscale).toEqual([]);
  });

  test("a credential stored later is found by a later pass of the same process", async () => {
    let config: Config = NO_CREDENTIAL;
    const w = environment({ config: () => config });
    const pass = createEnrollmentPass(w.env);
    expect((await run(pass)).ran).toBe(false);
    config = CONFIG;
    expect((await run(pass)).ran).toBe(true);
    await run(pass);
    // One token provider for both passes, so its token is not minted again each time.
    expect(w.providers).toHaveLength(1);
  });

  test("a dry run lists without the credential, and says that a pass would need it", async () => {
    const w = environment({ config: () => NO_CREDENTIAL });
    w.ask();
    const pass = createEnrollmentPass(w.env);
    const outcome = await pass({ state: createEnrollmentState(), dryRun: true });
    expect(outcome.ran && outcome.report.planned).toHaveLength(1);
    expect(outcome.ran && outcome.warning).toContain(NOT_STORED);
    expect(w.tailscale).toEqual([]);
  });

  test("a configuration that cannot be loaded is told in fixed words", async () => {
    const w = environment({
      config: () => {
        throw new Error(`bad value ${SECRET}`);
      },
    });
    const outcome = await run(createEnrollmentPass(w.env));
    expect(outcome).toEqual({ ran: false, problem: "The configuration could not be loaded" });
  });
});

/** A sweeper's surroundings that record what it does. */
function sweeper(pass: EnrollmentSweeperDeps["pass"]) {
  const said: string[] = [];
  const warned: string[] = [];
  const registered: Parameters<EnrollmentSweeperDeps["register"]>[0][] = [];
  let stopped = 0;
  const deps: EnrollmentSweeperDeps = {
    pass,
    say: (line) => void said.push(line),
    warn: (line) => void warned.push(line),
    register: (options) => {
      registered.push(options);
      return () => void (stopped += 1);
    },
  };
  return { deps, said, warned, registered, stopped: () => stopped };
}

const ON_LINE = "claude enrollment is on (claudeCloud.enrollment.enabled)";
const OFF_LINE = "claude enrollment is off (claudeCloud.enrollment.enabled)";

describe("the cockpit's sweeper", () => {
  test("always runs a pass at the sweep interval and can be stopped", () => {
    const s = sweeper(async () => ({ ran: false, off: true, problem: "off" }));
    const stop = startClaudeEnrollmentSweeper(s.deps);
    expect(s.registered).toMatchObject([
      { name: "claude enrollment", intervalMs: ENROLL_SWEEP_MS },
    ]);
    stop();
    expect(s.stopped()).toBe(1);
  });

  test("switched off, a pass makes no call to GitHub, counts as fine and says so once", async () => {
    const w = environment({ config: () => OFF });
    w.ask();
    const s = sweeper(createEnrollmentPass(w.env));
    const tick = createEnrollmentTick(s.deps);
    expect(await tick()).toEqual({ ok: true });
    expect(await tick()).toEqual({ ok: true });
    expect(w.gitHubCalls()).toBe(0);
    expect(w.tailscale).toEqual([]);
    expect(s.said).toEqual([OFF_LINE]);
    expect(s.warned).toEqual([]);
  });

  test("the switch takes effect at the next pass, each time it changes", async () => {
    let config = CONFIG;
    const w = environment({ config: () => config });
    const s = sweeper(createEnrollmentPass(w.env));
    const tick = createEnrollmentTick(s.deps);
    await tick();
    const whileOn = w.gitHubCalls();
    expect(whileOn).toBeGreaterThan(0);

    config = OFF;
    w.ask();
    await tick();
    expect(w.gitHubCalls()).toBe(whileOn);
    expect(w.tailscale).toEqual([]);

    config = CONFIG;
    await tick();
    expect(w.tailscale).toHaveLength(2);
    expect(s.said.filter((line) => line === ON_LINE || line === OFF_LINE)).toEqual([
      ON_LINE,
      OFF_LINE,
      ON_LINE,
    ]);
  });

  test("what is missing is logged once, and again after it came back", async () => {
    let config = NO_CREDENTIAL;
    const w = environment({ config: () => config });
    const s = sweeper(createEnrollmentPass(w.env));
    const tick = createEnrollmentTick(s.deps);
    expect(await tick()).toEqual({ ok: false });
    await tick();
    expect(s.warned).toHaveLength(1);
    expect(s.warned[0]).toContain(NOT_STORED);
    config = CONFIG;
    expect(await tick()).toEqual({ ok: true });
    config = NO_CREDENTIAL;
    await tick();
    expect(s.warned).toHaveLength(2);
  });

  test("the report of a pass is logged, without the key", async () => {
    const w = environment();
    w.ask();
    const s = sweeper(createEnrollmentPass(w.env));
    expect(await createEnrollmentTick(s.deps)()).toEqual({ ok: true });
    expect(s.said).toHaveLength(2);
    expect(s.said[1]).toContain("claude enrollment: answered:");
    expect(s.said.join()).not.toContain(SECRET);
  });
});
