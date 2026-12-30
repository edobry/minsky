import { describe, expect, test } from "bun:test";
import type { TokenProvider } from "@minsky/domain/auth";
import { createEnrollmentState, ENROLL_SWEEP_MS } from "@minsky/domain/session/cloud/enrollment";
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

type Config = Awaited<ReturnType<EnrollmentEnvironment["loadConfig"]>>;
const CONFIG: Config = {
  github: { token: "invented-token" },
  tailscale: { oauthClientSecret: "invented-secret", claudeWorkerTag: TAG },
} as Config;

/** A GitHub with these branches, and a Tailscale that makes the keys asked for. */
function environment(options: { config?: () => Config; origin?: string; creator?: string } = {}) {
  const branches = new Map<string, string>();
  const tailscale: { url: string; signal: unknown }[] = [];
  const providers: unknown[] = [];
  const connect = (() => ({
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
          data: { commit: { commit: { message: branches.get(branch), tree: { sha: "t" } } } },
        }),
        listActivities: async () => ({
          data: [{ actor: { login: options.creator ?? "invented-owner" } }],
        }),
      },
    },
  })) as unknown as EnrollmentEnvironment["connect"];

  const env: EnrollmentEnvironment = {
    loadConfig: async () => (options.config ?? (() => CONFIG))(),
    originUrl: async () => options.origin ?? "https://github.com/invented-owner/invented-repo.git",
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
  return { env, branches, tailscale, providers, ask };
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

  test("by default only the owner of origin may ask", async () => {
    const w = environment({ creator: "stranger" });
    w.ask();
    const outcome = await run(createEnrollmentPass(w.env));
    expect(outcome.ran && outcome.report.refused).toHaveLength(1);
    expect(w.tailscale).toEqual([]);
  });

  test.each<[string, Parameters<typeof environment>[0], string]>([
    ["a tag", { config: () => ({ ...CONFIG, tailscale: {} }) }, "claudeWorkerTag"],
    [
      "a credential",
      { config: () => ({ ...CONFIG, tailscale: { claudeWorkerTag: "tag:x" } }) },
      "No Tailscale credential",
    ],
    ["a GitHub origin", { origin: "" }, "origin"],
  ])("without %s the pass says which one is missing", async (_name, options, words) => {
    const w = environment(options);
    w.ask();
    const outcome = await run(createEnrollmentPass(w.env));
    expect(outcome.ran === false && outcome.problem).toContain(words);
    expect(w.tailscale).toEqual([]);
  });

  test("a credential stored later is found by a later pass of the same process", async () => {
    let config: Config = { ...CONFIG, tailscale: { claudeWorkerTag: TAG } };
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
    const w = environment({
      config: () => ({ ...CONFIG, tailscale: { claudeWorkerTag: TAG } }),
    });
    w.ask();
    const pass = createEnrollmentPass(w.env);
    const outcome = await pass({ state: createEnrollmentState(), dryRun: true });
    expect(outcome.ran && outcome.report.planned).toHaveLength(1);
    expect(outcome.ran && outcome.warning).toContain("No Tailscale credential");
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
function sweeper(enabled: boolean, pass: EnrollmentSweeperDeps["pass"]) {
  const said: string[] = [];
  const warned: string[] = [];
  const registered: Parameters<EnrollmentSweeperDeps["register"]>[0][] = [];
  let stopped = 0;
  const deps: EnrollmentSweeperDeps = {
    enabled: () => enabled,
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

describe("the cockpit's sweeper", () => {
  test("switched off, it says so once and registers nothing", () => {
    const s = sweeper(false, async () => {
      throw new Error("no pass is expected");
    });
    startClaudeEnrollmentSweeper(s.deps)();
    expect(s.registered).toEqual([]);
    expect(s.said).toEqual(["claude enrollment is off (tailscale.claudeEnrollment.enabled)"]);
  });

  test("switched on, it runs a pass at the sweep interval and can be stopped", () => {
    const s = sweeper(true, async () => ({ ran: false, problem: "unused" }));
    const stop = startClaudeEnrollmentSweeper(s.deps);
    expect(s.registered).toMatchObject([
      { name: "claude enrollment", intervalMs: ENROLL_SWEEP_MS },
    ]);
    stop();
    expect(s.stopped()).toBe(1);
  });

  test("what is missing is logged once, and again after it came back", async () => {
    let problem: string | null = "No credential";
    const w = environment();
    const real = createEnrollmentPass(w.env);
    const s = sweeper(true, async (options) =>
      problem === null ? real(options) : { ran: false, problem }
    );
    const tick = createEnrollmentTick(s.deps);
    expect(await tick()).toEqual({ ok: false });
    await tick();
    expect(s.warned).toEqual(["cockpit: claude enrollment: No credential"]);
    problem = null;
    expect(await tick()).toEqual({ ok: true });
    problem = "No credential";
    await tick();
    expect(s.warned).toHaveLength(2);
  });

  test("the report of a pass is logged, without the key", async () => {
    const w = environment();
    w.ask();
    const s = sweeper(true, createEnrollmentPass(w.env));
    expect(await createEnrollmentTick(s.deps)()).toEqual({ ok: true });
    expect(s.said).toHaveLength(1);
    expect(s.said[0]).toContain("claude enrollment: answered:");
    expect(s.said.join()).not.toContain(SECRET);
  });
});
