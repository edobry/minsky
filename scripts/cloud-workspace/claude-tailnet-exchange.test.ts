/* eslint-disable custom/no-real-fs-in-tests -- one test pushes from a real temporary Git repository: only real Git shows that the checkout stays as it was */
import { describe, expect, test } from "bun:test";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  git,
  makeRepoWithOrigin,
  makeRoot,
} from "../../packages/domain/src/git/test-utils/odd-names-repo";
import {
  createExchangeId,
  createHandoverKeyPair,
  createOneTimeCode,
  readRequest,
  readResult,
  sealSecret,
} from "../../packages/domain/src/session/cloud/key-handover";
import { GitHubAppTokenProvider } from "../../packages/domain/src/auth";
import { WorkerKeyError } from "../../packages/domain/src/tailscale/worker-keys";
import type { ClaudeCommand } from "../../src/adapters/shared/commands/session/claude-cloud";
import {
  connectClaudeWorkspace,
  type ConnectDeps,
  deviceSuffix,
} from "../../src/adapters/shared/commands/session/claude-tailnet-connect";
import { type CommandResult, type TailnetDeps, type TailnetResult } from "./claude-tailnet";
import { type ExchangeDeps, gitIn, runTailnetExchange } from "./claude-tailnet-exchange";
import { type ConnectClaudeDeps, gitHubContext, runConnectClaude } from "./connect-claude";

const SECRET_PART = "InventedForThisTestOnly";
const SECRET = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SUFFIX = "ab12cd34";
const STATE_FILE = "/state/exchange.json";
const PUSHED = /^(\S+):refs\/heads\/(\S+)$/;
const JOINED: TailnetResult = {
  status: "ready",
  steps: ["key", "daemon", "join", "minsky"],
  message: "JOINED",
};
const REFUSED: TailnetResult = {
  status: "failed",
  steps: ["key", "daemon"],
  failedStep: "join",
  message: "Tailscale refused the key",
};
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const newExchange = () => ({ exchangeId: createExchangeId(), code: createOneTimeCode() });

interface Options {
  join?: () => Promise<TailnetResult>;
  /** The Git command that fails. */
  gitFails?: string;
  git?: ExchangeDeps["git"];
}

/** A cloud machine in memory: its files, its Git and what the join was given. */
function machine(options: Options = {}) {
  const files = new Map<string, string>();
  const branches = new Map<string, string>();
  const gitCalls: { args: string[]; env: TailnetDeps["env"]; input: string }[] = [];
  const joins: { key?: string; hostSuffix: string; filesThen: string }[] = [];
  const printed: string[] = [];
  let input = "";
  let message = "";

  const deps: ExchangeDeps = {
    tailnet: {
      env: { PATH: "/bin", TS_AUTHKEY: "tskey-auth-from-the-environment" },
      arch: "x64",
      stateDir: "/state",
      hostSuffix: "00000000",
      now: () => 0,
      sleep: async () => {},
      run: () => ok(),
      startDaemon: () => {},
      files: {
        exists: (path) => files.has(path),
        makePrivateDir: () => {},
        writePrivate: (path, text) => {
          if (files.has(path)) throw new Error("the file is already there");
          files.set(path, text);
        },
        rename: () => {},
        remove: (path) => void files.delete(path),
        sha256: () => "",
      },
    },
    joinTailnet: async ({ env, hostSuffix }) => {
      joins.push({ key: env["TS_AUTHKEY"], hostSuffix, filesThen: JSON.stringify([...files]) });
      return (options.join ?? (async () => JOINED))();
    },
    readFile: (path) => files.get(path) ?? null,
    readInput: async () => input,
    git:
      options.git ??
      (async (args, { env, input: text }) => {
        gitCalls.push({ args, env, input: text });
        if (args[0] === options.gitFails) {
          return { ...ok(), exitCode: 128, stderr: `fatal: ${SECRET}` };
        }
        if (args[0] === "commit-tree") message = text;
        const pushed = PUSHED.exec(args.at(-1) ?? "");
        if (args[0] === "push" && pushed) branches.set(pushed[2] ?? "", message);
        return ok(args[0] === "push" ? "" : "abc123\n");
      }),
    print: (line) => void printed.push(line),
  };
  const run = async (args: string[], stdin: string) => {
    input = stdin;
    const exitCode = await runTailnetExchange(args, deps);
    return { exitCode, ...JSON.parse(printed.at(-1) ?? "{}") };
  };
  const world = {
    files,
    branches,
    gitCalls,
    joins,
    printed,
    run,
    request: ({ exchangeId, code }: ReturnType<typeof newExchange>) =>
      run(["request", exchangeId, SUFFIX], `${code}\n`),
    accept: (exchangeId: string, sealed: { block: string; sha256: string }) =>
      run(["accept", exchangeId, SUFFIX, sealed.sha256], sealed.block),
    published: (kind: string, exchangeId: string) =>
      branches.get(`claude/tailnet-${SUFFIX}-${kind}-${exchangeId}`) ?? "",
  };
  return world;
}

/** A machine that has published its request, and the key sealed to it. */
async function asked(options: Options = {}) {
  const m = machine(options);
  const exchange = newExchange();
  expect(await m.request(exchange)).toMatchObject({ exitCode: 0, status: "published" });
  const publicKey = readRequest(m.published("request", exchange.exchangeId), exchange);
  return { m, exchange, publicKey, sealed: sealSecret(SECRET, publicKey, exchange.exchangeId) };
}

function expectSecretNowhere(m: ReturnType<typeof machine>): void {
  const seen = [m.printed, m.gitCalls, [...m.branches], [...m.files]];
  expect(JSON.stringify(seen)).not.toContain(SECRET_PART);
}

describe("request and accept", () => {
  test("the key that was sealed for this machine reaches the join, and nothing else", async () => {
    const { m, exchange, sealed } = await asked();
    expect(await m.accept(exchange.exchangeId, sealed)).toEqual({
      exitCode: 0,
      status: "ready",
      steps: JOINED.steps,
      message: "JOINED",
    });
    expect(m.joins).toEqual([{ key: SECRET, hostSuffix: SUFFIX, filesThen: "[]" }]);
    expect(m.published("result", exchange.exchangeId)).toBe("");
    expect(m.files.size).toBe(0);
    expectSecretNowhere(m);
  });

  test("the private key and the code are only in the private file", async () => {
    const { m, exchange } = await asked();
    const saved = JSON.parse(m.files.get(STATE_FILE) ?? "{}") as Record<string, string>;
    expect(saved["privateKey"]).toContain("PRIVATE KEY");
    const seen = JSON.stringify([m.printed, m.gitCalls, [...m.branches]]);
    expect(seen).not.toContain("PRIVATE KEY");
    expect(seen).not.toContain(exchange.code);
  });

  test("Git gets the push setting, no Tailnet key, and the message on its input only", async () => {
    const { m, publicKey } = await asked();
    for (const { env, args } of m.gitCalls) {
      expect(env["MINSKY_SKIP_PREPUSH_TESTS"]).toBe("1");
      expect(env["TS_AUTHKEY"]).toBeUndefined();
      expect(args.join(" ")).not.toContain(publicKey);
    }
  });

  test("a new request replaces what an earlier exchange left behind", async () => {
    const { m, sealed } = await asked();
    const next = newExchange();
    await m.request(next);
    expect(await m.accept(next.exchangeId, sealed)).toMatchObject({
      status: "failed",
      failedStep: "open",
    });
    expect(m.joins).toEqual([]);
  });

  test("a leftover of another exchange is not taken for this one, and is kept", async () => {
    const { m, sealed } = await asked();
    const result = await m.accept(createExchangeId(), sealed);
    expect(result).toMatchObject({ exitCode: 1, failedStep: "open" });
    expect(m.joins).toEqual([]);
    expect(m.files.has(STATE_FILE)).toBe(true);
    expect(m.branches.size).toBe(1);
  });

  test("the same request a second time publishes the same key, by a push of its own", async () => {
    const { m, exchange, sealed } = await asked();
    const first = m.published("request", exchange.exchangeId);
    m.branches.clear();
    expect(await m.request(exchange)).toMatchObject({ exitCode: 0, status: "published" });
    expect(m.published("request", exchange.exchangeId)).toBe(first);
    expect((await m.accept(exchange.exchangeId, sealed)).status).toBe("ready");
  });

  test("a wrong block is refused without a join, and reported to the Mac", async () => {
    const wrongBlocks: ((made: Awaited<ReturnType<typeof asked>>) => {
      block: string;
      sha256: string;
    })[] = [
      ({ sealed }) => ({
        ...sealed,
        block: (sealed.block.startsWith("0") ? "1" : "0") + sealed.block.slice(1),
      }),
      ({ publicKey }) => sealSecret(SECRET, publicKey, createExchangeId()),
      ({ exchange }) => sealSecret(SECRET, createHandoverKeyPair().publicKey, exchange.exchangeId),
    ];
    for (const wrong of wrongBlocks) {
      const made = await asked();
      const { m, exchange } = made;
      const result = await m.accept(exchange.exchangeId, wrong(made));
      expect(result).toMatchObject({ exitCode: 1, status: "failed", failedStep: "open" });
      expect(m.joins).toEqual([]);
      const report = readResult(m.published("result", exchange.exchangeId), exchange);
      expect(report).toMatchObject({ failedStep: "open", message: result.message });
      expectSecretNowhere(m);
    }
  });

  test("a failed join is reported with the code of this exchange", async () => {
    const { m, exchange, sealed } = await asked({ join: async () => REFUSED });
    expect(await m.accept(exchange.exchangeId, sealed)).toMatchObject({ exitCode: 1, ...REFUSED });
    expect(readResult(m.published("result", exchange.exchangeId), exchange)).toEqual(REFUSED);
    expect(m.files.size).toBe(0);
    expectSecretNowhere(m);
  });

  test("a machine that joined but did not hear from Minsky reports nothing", async () => {
    const steps: TailnetResult["steps"] = ["key", "daemon", "join"];
    const silent: TailnetResult = { ...REFUSED, steps, failedStep: "minsky" };
    const { m, exchange, sealed } = await asked({ join: async () => silent });
    expect(await m.accept(exchange.exchangeId, sealed)).toMatchObject({ failedStep: "minsky" });
    expect(m.published("result", exchange.exchangeId)).toBe("");
  });

  test("an error that quotes the key is not repeated", async () => {
    const { m, exchange, sealed } = await asked({
      join: async () => {
        throw new Error(`broke with ${SECRET}`);
      },
    });
    expect((await m.accept(exchange.exchangeId, sealed)).message).toContain("unexpected error");
    expectSecretNowhere(m);
  });

  test("a saved key pair is no proof of a push that never ran or failed", async () => {
    // The machine stopped after it had saved the pair: the file is there, the branch is not.
    const { m: stopped, exchange } = await asked();
    for (const gitFails of [undefined, "push"]) {
      const m = machine({ gitFails });
      m.files.set(STATE_FILE, stopped.files.get(STATE_FILE) ?? "");
      const result = await m.request(exchange);
      expect(result.status).toBe(gitFails ? "failed" : "published");
      expect(result.exitCode).toBe(gitFails ? 1 : 0);
      expect(m.branches.size).toBe(gitFails ? 0 : 1);
    }
  });

  test("a request whose push failed can be run again and then accepted", async () => {
    const options: Options = { gitFails: "push" };
    const m = machine(options);
    const exchange = newExchange();
    expect(await m.request(exchange)).toMatchObject({ exitCode: 1, failedStep: "publish" });
    options.gitFails = undefined;
    expect(await m.request(exchange)).toMatchObject({ exitCode: 0, status: "published" });
    const { exchangeId } = exchange;
    const publicKey = readRequest(m.published("request", exchangeId), exchange);
    const result = await m.accept(exchangeId, sealSecret(SECRET, publicKey, exchangeId));
    expect(result.status).toBe("ready");
  });

  test("a failed Git command names the step, not Git's output", async () => {
    for (const gitFails of ["mktree", "commit-tree", "push"]) {
      const m = machine({ gitFails });
      const result = await m.request(newExchange());
      expect(result).toMatchObject({ exitCode: 1, failedStep: "publish" });
      expect(result.message).toContain(`git ${gitFails} failed (exit code 128)`);
      expectSecretNowhere(m);
    }
  });

  test("arguments that are not in the right form are not repeated", async () => {
    const { exchangeId } = newExchange();
    for (const args of [
      [],
      ["join", exchangeId, SUFFIX],
      ["request", SECRET, SUFFIX],
      ["request", exchangeId, "../main"],
      ["accept", exchangeId, SUFFIX],
      ["accept", exchangeId, SUFFIX, SECRET],
    ]) {
      const m = machine();
      expect(await m.run(args, SECRET)).toMatchObject({ exitCode: 1, failedStep: "input" });
      expect(m.gitCalls).toEqual([]);
      expectSecretNowhere(m);
    }
    const m = machine();
    expect((await m.run(["request", exchangeId, SUFFIX], SECRET)).failedStep).toBe("input");
    expectSecretNowhere(m);
  });
});

test("a request in a real repository leaves branch, index and files as they were", async () => {
  const root = makeRoot();
  try {
    const { repo, origin } = makeRepoWithOrigin(root);
    appendFileSync(join(repo, "tracked.txt"), "staged\n");
    git(repo, "add", "tracked.txt");
    git(repo, "checkout", "--quiet", "-b", "task/not-main");
    appendFileSync(join(repo, "tracked.txt"), "not staged\n");
    writeFileSync(join(repo, "new.txt"), "untracked\n");
    const state = () => [
      git(repo, "status", "--porcelain=v2", "--branch"),
      git(repo, "diff"),
      git(repo, "diff", "--cached"),
      git(repo, "for-each-ref", "refs/heads"),
    ];
    const before = state();

    const { PATH, HOME } = process.env;
    const real = gitIn(repo);
    const m = machine({
      git: (args, options) => real(args, { ...options, env: { ...options.env, PATH, HOME } }),
    });
    const exchange = newExchange();
    expect(await m.request(exchange)).toMatchObject({ exitCode: 0, status: "published" });
    // The same commit again: Git has nothing to push, and that is a success.
    expect(await m.request(exchange)).toMatchObject({ exitCode: 0, status: "published" });

    expect(state()).toEqual(before);
    const branch = `claude/tailnet-${SUFFIX}-request-${exchange.exchangeId}`;
    const message = git(origin, "log", "-1", "--format=%B", branch);
    expect(readRequest(message, exchange)).toHaveLength(844);
    expect(git(origin, "rev-list", "--count", branch)).toBe("1");
    expect(git(origin, "ls-tree", branch)).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Minsky's messages, run by a worker as they are, bring the key to the join", async () => {
  const sessionId = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
  const worker = machine();
  const online: unknown[] = [];
  const messages: string[] = [];
  const exitCodes: number[] = [];

  /** The command line and its input, as a shell reads them from the message. */
  const runMessage = async (message: string) => {
    const command =
      /^bun scripts\/cloud-workspace\/claude-tailnet-exchange\.ts (.+) <<'(\w+)'\n([^]*?)\n\2$/m;
    const [, args = "", , stdin = ""] = command.exec(message) ?? [];
    exitCodes.push((await worker.run(args.split(" "), `${stdin}\n`)).exitCode);
    const joined = worker.joins.at(-1);
    if (!joined) return;
    online.push({
      HostName: `claude-cloud-${joined.hostSuffix}`,
      Online: true,
      Tags: ["tag:invented"],
      TailscaleIPs: ["100.64.0.9"],
    });
  };
  const deps: ConnectDeps = {
    claude: {
      now: () => 0,
      spawn: ({ stdin }) => {
        messages.push(stdin ?? "");
        const done = runMessage(stdin ?? "");
        const url = `https://claude.ai/code/${sessionId}`;
        return {
          output: (async function* () {
            await done;
            yield new TextEncoder().encode(
              JSON.stringify({ ok: true, session_id: sessionId, url })
            );
          })(),
          exited: Promise.resolve(0),
        };
      },
    },
    branches: {
      read: async (branch) => worker.branches.get(branch) ?? null,
      list: async (prefix) => [...worker.branches.keys()].filter((name) => name.startsWith(prefix)),
      remove: async (branch) => (worker.branches.delete(branch) ? "user" : "already-gone"),
    },
    keys: {
      create: async () => ({ id: "kMadeUp", authKey: SECRET, expiresAt: "2026-01-01T00:15:00Z" }),
      remove: async () => {},
    },
    tailscale: async (args) => ({
      exitCode: 1,
      stdout:
        args[0] === "status"
          ? JSON.stringify({ BackendState: "Running", Peer: { ...online } })
          : "pong from it (100.64.0.9) via DERP(nyc) in 54ms",
    }),
    now: () => 0,
    sleep: async () => {
      throw new Error("everything was there at once, so nothing has to be waited for");
    },
  };

  const result = await connectClaudeWorkspace(
    { sessionId, directory: "/project", workerTag: "tag:invented" },
    deps
  );
  expect(result).toMatchObject({ status: "connected", address: "100.64.0.9" });
  expect(exitCodes).toEqual([0, 0]);
  expect(worker.joins).toEqual([
    { key: SECRET, hostSuffix: deviceSuffix(sessionId), filesThen: "[]" },
  ]);
  expect(result.notes.join("\n")).toContain("with the user token");
  expect(worker.branches.size).toBe(0);
  expect(JSON.stringify([messages, result])).not.toContain(SECRET_PART);
  expectSecretNowhere(worker);
});

test("reading GitHub again and again creates one App token, not one for each read", async () => {
  let created = 0;
  const tokens = new GitHubAppTokenProvider({
    appId: 1,
    installationId: 2,
    userToken: "invented-user-token",
    privateKey: createHandoverKeyPair().privateKey,
    fetchImpl: (async () => {
      created += 1;
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      return Response.json({ token: `invented-${created}`, expires_at }, { status: 201 });
    }) as unknown as typeof fetch,
  });
  const context = gitHubContext({ owner: "o", repo: "r" }, tokens);
  for (let read = 0; read < 90; read += 1) expect(await context.getToken()).toBe("invented-1");
  expect(created).toBe(1);
});

describe("connect-claude", () => {
  const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
  const TAG = ["--tag", "tag:invented"];
  const START = ["start", ...TAG, "--environment", "env_015Nq", "--directory", "/project"];
  const RESUME = ["resume", ...TAG, "--session", SESSION, "--directory", "/project"];
  const NOW = Date.parse("2026-01-01T00:00:00Z");

  /** A Mac whose machine is already connected, so that no exchange is needed. */
  function mac(options: { removeKey?: () => Promise<void>; startOutput?: string } = {}) {
    const events: string[] = [];
    const claudeCommands: ClaudeCommand[] = [];
    const out: string[] = [];
    const keys: ConnectDeps["keys"] = {
      create: async (tag) => {
        events.push(`create ${tag}`);
        return { id: "kMadeUp", authKey: SECRET, expiresAt: "2026-01-01T00:15:00.000Z" };
      },
      remove: async ({ id }) => {
        events.push(`remove ${id}`);
        await options.removeKey?.();
      },
    };
    const peer = {
      HostName: `claude-cloud-${deviceSuffix(SESSION)}`,
      Online: true,
      Tags: ["tag:invented"],
      TailscaleIPs: ["100.64.0.9"],
    };
    const deps: ConnectClaudeDeps = {
      keys: async () => {
        events.push("credential");
        return keys;
      },
      connection: async (directory) => {
        events.push(`connection ${directory}`);
        return {
          keys,
          claude: {
            now: () => NOW,
            spawn: (command) => {
              claudeCommands.push(command);
              const text =
                options.startOutput ?? `View: https://claude.ai/code/${SESSION}?from=cli\r\n`;
              return {
                output: (async function* () {
                  yield new TextEncoder().encode(text);
                })(),
                exited: Promise.resolve(0),
              };
            },
          },
          branches: {
            read: async () => null,
            list: async () => [],
            remove: async () => "already-gone",
          },
          tailscale: async ([command]) => ({
            exitCode: 0,
            stdout:
              command === "status"
                ? JSON.stringify({ BackendState: "Running", Peer: { peer } })
                : "pong from it",
          }),
          now: () => NOW,
          sleep: async () => {},
        };
      },
      now: () => NOW,
      print: (line) => void out.push(line),
      printError: (line) => void out.push(line),
    };
    return { events, claudeCommands, out, run: (args: string[]) => runConnectClaude(args, deps) };
  }

  test("without --execute it reads no credential and calls nobody", async () => {
    for (const args of [START, RESUME, ["key-check", ...TAG]]) {
      const m = mac();
      expect(await m.run(args)).toBe(0);
      expect(m.events).toEqual([]);
      expect(m.claudeCommands).toEqual([]);
    }
  });

  test("wrong arguments are refused and not repeated", async () => {
    for (const args of [
      [],
      ["start", ...TAG],
      ["resume", ...TAG],
      ["key-check"],
      ["key-check", "--tag", SECRET],
      ["key-check", ...TAG, SECRET],
      ["key-check", ...TAG, `--${SECRET}`],
      ["start", ...TAG, "--environment", "ccpool_1"],
      [...RESUME, "--environment", "env_015Nq"],
    ]) {
      const m = mac();
      expect(await m.run([...args, "--execute"])).toBe(1);
      expect(m.events).toEqual([]);
      expect(m.out.join("\n")).not.toContain(SECRET_PART);
    }
  });

  test("key-check tells id, lifetime, flags and tag, and deletes the key", async () => {
    const m = mac();
    expect(await m.run(["key-check", ...TAG, "--execute"])).toBe(0);
    expect(m.events).toEqual(["credential", "create tag:invented", "remove kMadeUp"]);
    const text = m.out.join("\n");
    for (const fact of ["kMadeUp", "900 seconds", "single use", "ephemeral", "tag:invented"]) {
      expect(text).toContain(fact);
    }
    expect(text).not.toContain(SECRET_PART);
  });

  test("a key that key-check cannot delete ends with an error that names it", async () => {
    const known = mac({
      removeKey: async () => {
        throw new WorkerKeyError("delete", "Key kMadeUp could not be deleted");
      },
    });
    expect(await known.run(["key-check", ...TAG, "--execute"])).toBe(1);
    expect(known.out.at(-1)).toContain("kMadeUp");

    const unknown = mac({
      removeKey: async () => {
        throw new Error(`failed with ${SECRET}`);
      },
    });
    expect(await unknown.run(["key-check", ...TAG, "--execute"])).toBe(1);
    expect(unknown.out.join("\n")).toContain("kMadeUp");
    expect(unknown.out.join("\n")).not.toContain(SECRET_PART);
  });

  test("a start names its environment, tells the session and connects it", async () => {
    const m = mac();
    expect(await m.run([...START, "--execute"])).toBe(0);
    expect(m.events).toEqual(["credential", "connection /project"]);
    expect(m.claudeCommands).toHaveLength(1);
    expect(m.claudeCommands[0]?.args[1]).toContain("env_015Nq");
    expect(m.out).toContain(`Session: ${SESSION}`);
    expect(m.out.at(-1)).toContain("connected (100.64.0.9)");
  });

  test("a start that is not confirmed is not connected and not repeated", async () => {
    const m = mac({ startOutput: "something else" });
    expect(await m.run([...START, "--execute"])).toBe(1);
    expect(m.claudeCommands).toHaveLength(1);
    expect(m.out.at(-1)).toContain("not confirmed");
  });

  test("a resume starts nothing", async () => {
    const m = mac();
    expect(await m.run([...RESUME, "--execute"])).toBe(0);
    expect(m.claudeCommands).toEqual([]);
    expect(m.out.at(-1)).toContain("was already connected");
  });
});
