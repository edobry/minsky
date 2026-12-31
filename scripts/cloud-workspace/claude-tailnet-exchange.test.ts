/* eslint-disable custom/no-real-fs-in-tests -- one test pushes from a real temporary Git repository: only real Git shows that the checkout stays as it was */
import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  git,
  identify,
  makeRepoWithOrigin,
  makeRoot,
} from "../../packages/domain/src/git/test-utils/odd-names-repo";
import {
  ANSWER_POLL_MS,
  ANSWER_WAIT_MS,
  createExchangeId,
  createHandoverKeyPair,
  deviceSuffix,
  ENROLL_PUSH_LIMIT_MS,
  ENROLL_PUSH_WINDOW_MS,
  ENROLL_REQUEST_MAX_AGE_MS,
  enrollBranch,
  type EnrollRequest,
  parseEnrollBranch,
  readEnrollRequest,
  sealSecret,
  writeEnrollAnswer,
} from "../../packages/domain/src/session/cloud/key-handover";
import {
  type CommandResult,
  joinTailnet,
  type TailnetDeps,
  type TailnetResult,
} from "./claude-tailnet";
import { type ExchangeDeps, gitIn, runTailnetExchange } from "./claude-tailnet-exchange";

const SECRET_PART = "InventedForThisTestOnly";
const SECRET = `tskey-auth-kMadeUp-${SECRET_PART}`;
const LOCK_FILE = "/state/join.lock";
const STATUS_FILE = "/state/enroll-status.json";
const CHAT_SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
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

interface Options {
  join?: () => Promise<TailnetResult>;
}

/** A cloud machine in memory: its files and what the join was given. Its Git does nothing. */
function machine(options: Options = {}) {
  const files = new Map<string, string>();
  const joins: { key?: string; hostSuffix: string }[] = [];
  const printed: string[] = [];

  const deps: ExchangeDeps = {
    tailnet: {
      env: { PATH: "/bin" },
      arch: "x64",
      stateDir: "/state",
      hostSuffix: "00000000",
      now: () => 0,
      sleep: async () => {},
      run: () => ok(),
      startDaemon: () => {},
      files: {
        exists: (path) => files.has(path),
        read: (path) => files.get(path) ?? null,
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
      joins.push({ key: env["TS_AUTHKEY"], hostSuffix });
      return (options.join ?? (async () => JOINED))();
    },
    git: async () => ok("abc123\n"),
    print: (line) => void printed.push(line),
  };
  const run = async (args: string[]) => {
    const exitCode = await runTailnetExchange(args, deps);
    return { exitCode, ...JSON.parse(printed.at(-1) ?? "{}") };
  };
  return { deps, files, joins, printed, run };
}

interface EnrollOptions extends Options {
  env?: Record<string, string>;
  /** How many pushes of the request fail before one works. */
  pushFailures?: number;
  /** The look for the answer branch that finds it; 0 for never. */
  answerOnLook?: number;
  /** The exchange that the answer names, when not the request's. */
  answerFor?: string;
  running?: boolean;
  deleteFails?: boolean;
}

/** A machine that asks by itself, with a Mac behind its Git and a clock that its waits move. */
function enrolling(options: EnrollOptions = {}) {
  const m = machine(options);
  const { tailnet } = m.deps;
  const answerOnLook = options.answerOnLook ?? 1;
  const branches = new Map<string, string>();
  const gitArgs: string[][] = [];
  const gitEnvs: TailnetDeps["env"][] = [];
  const gitInputs: string[] = [];
  const commands: string[][] = [];
  const commandEnvs: TailnetDeps["env"][] = [];
  /** Everything that was ever written to a file, also what was removed since. */
  const written: [string, string][] = [];
  const requests: EnrollRequest[] = [];
  let clock = 0;
  let message = "";
  let pushes = 0;
  let looks = 0;
  let block = "";

  tailnet.env = { PATH: "/bin", CLAUDE_CODE_REMOTE_SESSION_ID: CHAT_SESSION, ...options.env };
  tailnet.now = () => clock;
  tailnet.sleep = async (ms) => {
    clock += ms;
  };
  tailnet.run = (command, { env }) => {
    commands.push(command);
    commandEnvs.push(env);
    return ok(options.running ? JSON.stringify({ BackendState: "Running" }) : "");
  };
  const write = tailnet.files.writePrivate;
  tailnet.files.writePrivate = (path, text) => {
    written.push([path, text]);
    write(path, text);
  };
  const answerFor = (request: EnrollRequest) => {
    const exchangeId = options.answerFor ?? request.exchangeId;
    const sealed = sealSecret(SECRET, request.publicKey, exchangeId);
    block = sealed.block;
    return writeEnrollAnswer({ exchangeId, ...sealed, createdAt: request.createdAt });
  };
  m.deps.git = async (args, { env, input }) => {
    gitArgs.push(args);
    gitEnvs.push(env);
    gitInputs.push(input);
    const last = args.at(-1) ?? "";
    if (args[0] === "commit-tree") message = input;
    if (args[0] === "push" && last.startsWith(":")) {
      if (options.deleteFails) return { ...ok(), exitCode: 1 };
      branches.delete(last.replace(":refs/heads/", ""));
    } else if (args[0] === "push") {
      pushes += 1;
      if (pushes <= (options.pushFailures ?? 0)) return { ...ok(), exitCode: 1 };
      const branch = PUSHED.exec(last)?.[2] ?? "";
      branches.set(branch, message);
      const enrolment = parseEnrollBranch(branch);
      if (enrolment) requests.push(readEnrollRequest(message, enrolment.exchangeId));
    }
    if (args[0] === "ls-remote") {
      looks += 1;
      const request = requests[0];
      if (!request || answerOnLook === 0 || looks < answerOnLook) return ok("");
      const answer = enrollBranch({ ...request, kind: "answer" });
      branches.set(answer, answerFor(request));
      return ok(`${"a".repeat(40)}\t${last}\n`);
    }
    if (args[0] === "cat-file") {
      const answer = [...branches].find(([name]) => name.endsWith("-answer"))?.[1] ?? "";
      return ok(`tree 4b825dc\n\n${answer}\n`);
    }
    return ok("abc123\n");
  };

  const status = () => JSON.parse(m.files.get(STATUS_FILE) ?? "null");
  const deleted = () =>
    gitArgs.flatMap((args) => {
      const last = args.at(-1) ?? "";
      return last.startsWith(":")
        ? [parseEnrollBranch(last.replace(":refs/heads/", ""))?.kind]
        : [];
    });
  /** What leaves the process or stays on the disk. */
  const seen = () =>
    JSON.stringify([
      gitArgs,
      gitEnvs,
      gitInputs,
      commands,
      commandEnvs,
      m.printed,
      written,
      [...m.files],
    ]);
  return {
    ...m,
    branches,
    gitArgs,
    gitEnvs,
    requests,
    written,
    status,
    deleted,
    seen,
    clock: () => clock,
    block: () => block,
    enroll: () => m.run(["enroll"]),
  };
}

describe("enroll", () => {
  test("a push gets the limit that the Mac's age limit for requests counts on", async () => {
    const m = enrolling({ answerOnLook: 0 });
    const limits: number[] = [];
    const { git } = m.deps;
    m.deps.git = async (args, options) => {
      if (args[0] === "push") limits.push(options.timeoutMs);
      return git(args, options);
    };
    await m.enroll();
    expect(limits.length).toBeGreaterThan(0);
    expect(new Set(limits)).toEqual(new Set([ENROLL_PUSH_LIMIT_MS]));
    expect(ENROLL_REQUEST_MAX_AGE_MS).toBe(
      ENROLL_PUSH_WINDOW_MS + ENROLL_PUSH_LIMIT_MS + ANSWER_WAIT_MS
    );
  });

  test("after two failed pushes and two empty looks, the machine joins", async () => {
    const m = enrolling({ pushFailures: 2, answerOnLook: 3 });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 0, status: "ready", message: "JOINED" });
    expect(result.steps).toEqual(["key-pair", "publish", "answer", "open", ...JOINED.steps]);
    expect(m.status()).toEqual({ status: "ready", steps: result.steps, message: "JOINED" });
    // Two waits of five seconds for the push, then two for the answer.
    expect(m.clock()).toBe(2 * 5_000 + 2 * ANSWER_POLL_MS);
    expect(m.requests).toHaveLength(1);
    expect(m.requests[0]).toMatchObject({
      suffix: deviceSuffix(CHAT_SESSION),
      sessionId: CHAT_SESSION,
      createdAt: "1970-01-01T00:00:00.000Z",
    });
    expect(m.joins.map(({ key, hostSuffix }) => ({ key, hostSuffix }))).toEqual([
      { key: SECRET, hostSuffix: deviceSuffix(CHAT_SESSION) },
    ]);
    // The machine deletes nothing: the Mac does the cleaning up.
    expect(m.deleted()).toEqual([]);
    expect(m.files.has(LOCK_FILE)).toBe(false);
    expect(m.gitArgs.find(([command]) => command === "fetch")).toContain("--no-write-fetch-head");
  });

  test("neither the private key, the key nor the block is on any channel", async () => {
    const m = enrolling();
    await m.enroll();

    expect(m.block()).toHaveLength(768);
    for (const secret of ["PRIVATE KEY", SECRET_PART, m.block()]) {
      expect(m.seen()).not.toContain(secret);
    }
    // The join was handed the key and nothing else was; the private key was never written.
    expect(m.joins.map(({ key }) => key)).toEqual([SECRET]);
    expect(m.written.map(([path]) => path).filter((path) => path !== LOCK_FILE)).toEqual([
      STATUS_FILE,
    ]);
  });

  test.each([
    ["cse_01Abc", "session_01Abc"],
    ["session_01Abc", "session_01Abc"],
  ])("a session id of %s asks as %s", async (given, sessionId) => {
    const m = enrolling({ env: { CLAUDE_CODE_REMOTE_SESSION_ID: given } });
    await m.enroll();

    expect(m.requests[0]).toMatchObject({ sessionId, suffix: deviceSuffix(sessionId) });
  });

  test("without a session id the suffix is the random one, and no session id is sent", async () => {
    const m = enrolling({ env: { CLAUDE_CODE_REMOTE_SESSION_ID: "" } });
    await m.enroll();

    expect(m.requests[0]?.suffix).toBe(m.deps.tailnet.hostSuffix);
    expect(m.requests[0]).not.toHaveProperty("sessionId");
  });

  test("a connected machine asks for nothing", async () => {
    const m = enrolling({ running: true });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 0, status: "ready", steps: ["running"] });
    expect(result.message).toContain("already connected");
    expect(m.status()).toMatchObject({ status: "ready" });
    expect(m.gitArgs).toEqual([]);
    expect(m.written.map(([path]) => path)).toEqual([STATUS_FILE]);
  });

  test("with no answer it gives up, and leaves its request to the Mac", async () => {
    const m = enrolling({ answerOnLook: 0 });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 1, status: "failed", failedStep: "answer" });
    expect(m.status()).toMatchObject({ failedStep: "answer", steps: ["key-pair", "publish"] });
    expect(m.clock()).toBe(ANSWER_WAIT_MS);
    expect(m.deleted()).toEqual([]);
    expect(m.joins).toEqual([]);
  });

  test("an answer for another exchange is not opened", async () => {
    const m = enrolling({ answerFor: createExchangeId() });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 1, failedStep: "answer" });
    expect(result.message).toContain("another exchange");
    expect(m.joins).toEqual([]);
    expect(m.deleted()).toEqual([]);
  });

  test("a push that never works is given up after the window", async () => {
    const m = enrolling({ pushFailures: Number.POSITIVE_INFINITY });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 1, failedStep: "publish" });
    expect(m.clock()).toBe(ENROLL_PUSH_WINDOW_MS);
    expect(m.deleted()).toEqual([]);
  });

  test("Git calls that take time do not stretch the wait for the answer", async () => {
    const m = enrolling({ answerOnLook: 0 });
    const { git } = m.deps;
    const { sleep } = m.deps.tailnet;
    const looks: { at: number; timeoutMs: number }[] = [];
    m.deps.git = async (args, options) => {
      if (args[0] !== "ls-remote") return git(args, options);
      looks.push({ at: m.clock(), timeoutMs: options.timeoutMs });
      // Takes nearly all the time it is given.
      await sleep(Math.min(12_000, options.timeoutMs));
      return git(args, options);
    };
    expect(await m.enroll()).toMatchObject({ failedStep: "answer" });

    expect(m.clock()).toBe(ANSWER_WAIT_MS);
    const first = looks[0]?.at ?? 0;
    for (const { at, timeoutMs } of looks) {
      expect(at + timeoutMs).toBeLessThanOrEqual(first + ANSWER_WAIT_MS);
    }
    expect(looks.at(-1)?.timeoutMs).toBeLessThan(looks[0]?.timeoutMs ?? 0);
  });

  test("two runs side by side each open their own answer", async () => {
    const m = enrolling();
    const requests = new Map<string, EnrollRequest>();
    const answers = new Map<string, string>();
    const { git } = m.deps;
    let message = "";
    m.deps.git = async (args, options) => {
      const last = args.at(-1) ?? "";
      // Each request is its own commit, named by its exchange.
      if (args[0] === "commit-tree") {
        message = options.input;
        const id = /"exchangeId":"([0-9a-f]{32})"/.exec(message)?.[1] ?? "";
        requests.set(id, readEnrollRequest(message, id));
        return ok(`${id}\n`);
      }
      const id = /-([0-9a-f]{32})-answer$/.exec(last)?.[1] ?? "";
      if (args[0] === "ls-remote") {
        await new Promise((resolve) => setImmediate(resolve));
        const request = requests.get(id);
        if (!request) return ok("");
        const sealed = sealSecret(SECRET, request.publicKey, id);
        answers.set(
          id,
          writeEnrollAnswer({ exchangeId: id, ...sealed, createdAt: request.createdAt })
        );
        return ok(`${id}${"0".repeat(8)}\t${last}\n`);
      }
      if (args[0] === "cat-file") return ok(`tree 4b825dc\n\n${answers.get(last.slice(0, 32))}\n`);
      return args[0] === "push" ? ok("") : git(args, options);
    };
    const results = await Promise.all([m.enroll(), m.enroll()]);

    expect(results.map(({ message }) => message)).toEqual(["JOINED", "JOINED"]);
    expect(requests.size).toBe(2);
    expect(m.joins.map(({ key }) => key)).toEqual([SECRET, SECRET]);
  });

  test("a join that fails tells the join's step", async () => {
    const m = enrolling({ join: async () => REFUSED });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 1, status: "failed", failedStep: "join" });
    expect(m.deleted()).toEqual([]);
    expect(m.seen()).not.toContain(SECRET_PART);
  });

  test("an error that quotes the key is not repeated", async () => {
    const m = enrolling({
      join: async () => {
        throw new Error(`broke with ${SECRET}`);
      },
    });
    const result = await m.enroll();

    expect(result).toMatchObject({ exitCode: 1, failedStep: "join" });
    expect(m.seen()).not.toContain(SECRET_PART);
    expect(m.files.has(LOCK_FILE)).toBe(false);
  });

  test("any other arguments are refused and not repeated", async () => {
    for (const args of [[], ["join"], ["request", SECRET], ["enroll", SECRET], [SECRET]]) {
      const m = enrolling();
      expect(await m.run(args)).toMatchObject({ exitCode: 1, failedStep: "input" });
      expect(m.gitArgs).toEqual([]);
      expect(m.printed.join("\n")).not.toContain(SECRET_PART);
    }
  });

  test("Git gets the push setting, no Tailnet key, and the request on its input only", async () => {
    const m = enrolling({ answerOnLook: 0 });
    m.deps.tailnet.env["TS_AUTHKEY"] = "tskey-auth-from-the-environment";
    await m.enroll();

    const publicKey = m.requests[0]?.publicKey ?? "";
    expect(publicKey).not.toBe("");
    expect(m.gitEnvs.length).toBeGreaterThan(0);
    for (const env of m.gitEnvs) {
      expect(env["MINSKY_SKIP_PREPUSH_TESTS"]).toBe("1");
      expect(env["TS_AUTHKEY"]).toBeUndefined();
    }
    expect(m.gitArgs.flat().join(" ")).not.toContain(publicKey);
  });

  test("a failed Git command names the step, not Git's output", async () => {
    for (const failing of ["mktree", "commit-tree", "push"]) {
      const m = enrolling();
      const { git } = m.deps;
      m.deps.git = async (args, options) =>
        args[0] === failing ? { ...ok(), exitCode: 128 } : git(args, options);
      const result = await m.enroll();

      expect(result).toMatchObject({ exitCode: 1, failedStep: "publish" });
      expect(result.message).toContain(`git ${failing} failed (exit code 128)`);
      expect(m.seen()).not.toContain(SECRET_PART);
    }
  });

  test("an answer sealed for another key is not opened and joins nothing", async () => {
    const m = enrolling();
    const other = createHandoverKeyPair().publicKey;
    const { git } = m.deps;
    m.deps.git = async (args, options) => {
      const result = await git(args, options);
      const request = m.requests[0];
      if (args[0] !== "cat-file" || !request) return result;
      const { exchangeId, createdAt } = request;
      const sealed = sealSecret(SECRET, other, exchangeId);
      return ok(`tree 4b825dc\n\n${writeEnrollAnswer({ exchangeId, ...sealed, createdAt })}\n`);
    };

    expect(await m.enroll()).toMatchObject({ exitCode: 1, failedStep: "open" });
    expect(m.joins).toEqual([]);
    expect(m.seen()).not.toContain(SECRET_PART);
  });
});

describe("one join at a time", () => {
  test("enroll and another join share the lock, so only one of them joins", async () => {
    const m = enrolling();
    const commands: string[] = [];
    let daemon: "none" | "starting" | "waiting" | "running" = "none";
    // Looks at the status before the daemon answers, so the first join is under way for a while.
    let looksToStart = 5;
    m.files.set("/state/bin/tailscaled", "verified");
    m.deps.tailnet.env["MINSKY_CLOUD_COCKPIT_URL"] = "https://cockpit.example.invalid";
    m.deps.tailnet.startDaemon = () => {
      daemon = "starting";
    };
    m.deps.tailnet.run = (command) => {
      const line = command.join(" ");
      commands.push(line);
      if (line.includes(" up ")) daemon = "running";
      if (line.includes(" status ")) {
        if (daemon === "starting" && --looksToStart === 0) daemon = "waiting";
        if (daemon === "none" || daemon === "starting") return { ...ok(), exitCode: 1 };
        return ok(
          JSON.stringify({
            BackendState: daemon === "running" ? "Running" : "NeedsLogin",
            Self: { HostName: `claude-cloud-${deviceSuffix(CHAT_SESSION)}` },
          })
        );
      }
      return ok(JSON.stringify({ service: "minsky-cockpit" }));
    };
    const order: string[] = [];
    const tracked: ExchangeDeps["joinTailnet"] = async (deps, options) => {
      order.push("start");
      const result = await joinTailnet(deps, options);
      order.push("end");
      return result;
    };
    m.deps.joinTailnet = tracked;
    // A wait gives the other call its turn.
    const sleep = m.deps.tailnet.sleep;
    m.deps.tailnet.sleep = async (ms) => {
      await sleep(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    // The other join is the one for a key that came in a message.
    const env = { ...m.deps.tailnet.env, TS_AUTHKEY: SECRET };

    const [enrolled, byMessage] = await Promise.all([
      m.enroll(),
      tracked({ ...m.deps.tailnet, env }, { waitForLock: true }),
    ]);

    expect([enrolled.status, byMessage.status]).toEqual(["ready", "ready"]);
    // Both were under way at once, and only one of them brought the daemon up and joined.
    expect(order).toEqual(["start", "start", "end", "end"]);
    expect(commands.filter((line) => line.includes(" up "))).toHaveLength(1);
    expect(m.files.has(LOCK_FILE)).toBe(false);
  });
});

test("enroll in a real repository fetches the answer and leaves no ref or file of its own", async () => {
  const root = makeRoot();
  try {
    const { repo, origin } = makeRepoWithOrigin(root);
    // The Mac's part below commits in it, and a CI machine has no author name of its own.
    identify(origin);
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
    const m = enrolling();
    m.deps.git = async (args, options) => {
      const result = await real(args, { ...options, env: { ...options.env, PATH, HOME } });
      const branch = PUSHED.exec(args.at(-1) ?? "")?.[2];
      if (args[0] === "push" && branch && result.exitCode === 0) {
        // The Mac: an answer beside the request, with the request's tree and no parent.
        const found = parseEnrollBranch(branch);
        if (!found) throw new Error("not an enrolment branch");
        const request = readEnrollRequest(
          git(origin, "log", "-1", "--format=%B", branch),
          found.exchangeId
        );
        const sealed = sealSecret(SECRET, request.publicKey, found.exchangeId);
        const answer = writeEnrollAnswer({
          exchangeId: found.exchangeId,
          ...sealed,
          createdAt: request.createdAt,
        });
        const tree = git(origin, "rev-parse", `${branch}^{tree}`).trim();
        const commit = git(origin, "commit-tree", tree, "-m", answer).trim();
        const answerBranch = enrollBranch({ ...found, kind: "answer" });
        git(origin, "update-ref", `refs/heads/${answerBranch}`, commit);
        git(origin, "update-ref", "-d", `refs/heads/${branch}`);
      }
      return result;
    };

    expect(await m.enroll()).toMatchObject({ exitCode: 0, status: "ready", message: "JOINED" });
    expect(m.joins.map(({ key }) => key)).toEqual([SECRET]);
    // The answer stays for the Mac to delete; the machine may not.
    const left = git(origin, "for-each-ref", "--format=%(refname)", "refs/heads/claude").trim();
    expect(left).toEndWith("-answer");
    expect(left).not.toContain("\n");
    expect(state()).toEqual(before);
    // No ref of this checkout points at the answer, which holds the encrypted block.
    expect(git(repo, "for-each-ref")).not.toContain("-answer");
    expect(existsSync(join(repo, ".git", "FETCH_HEAD"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
