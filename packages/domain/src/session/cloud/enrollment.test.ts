import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { ENROLL_GITHUB_CALL_LIMIT_MS } from "../../repository/github-branch-message";
import { WorkerKeyError } from "../../tailscale/worker-keys";
import {
  createEnrollmentState,
  ENROLL_PER_PASS,
  ENROLL_KEY_CALL_LIMIT_MS,
  ENROLL_SWEEP_MS,
  ENROLL_TOKEN_LIMIT_MS,
  type EnrollmentDeps,
  type EnrollmentReport,
  type EnrollmentSettings,
  reportLines,
  sweepEnrollments,
} from "./enrollment";
import {
  ANSWER_WAIT_MS,
  createExchangeId,
  createHandoverKeyPair,
  deviceSuffix,
  enrollBranch,
  type EnrollRequest,
  openSecret,
  readEnrollAnswer,
  writeEnrollAnswer,
  writeEnrollRequest,
} from "./key-handover";

const SECRET_PART = "InventedForThisTestOnly";
const SECRET = `tskey-auth-kMadeUp-${SECRET_PART}`;
const TAG = "tag:invented-worker";
const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const SUFFIX = deviceSuffix(SESSION);
const OWNER = "edobry";
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const MINUTE = 60_000;
/** One pair for all tests: making one takes most of the time. */
const PAIR = createHandoverKeyPair();

const SETTINGS: EnrollmentSettings = {
  tag: TAG,
  actorCheck: "enforce",
  allowedActors: [OWNER],
  perDevicePerHour: 6,
  totalPerHour: 30,
};

interface Head {
  message: string;
  treeSha: string;
  sha: string;
}

/** GitHub, Tailscale and a clock in memory. */
function world() {
  const branches = new Map<string, Head>();
  const creators = new Map<string, string | null>();
  /** The commit each branch was created at. */
  const createdAt = new Map<string, string>();
  let commits = 0;
  const created: string[] = [];
  const deleted: string[] = [];
  const removed: string[] = [];
  const published: { branch: string; treeSha: string; message: string }[] = [];
  const reads: string[] = [];
  const creatorAsked: string[] = [];
  const listings: { prefix: string; etag: string | undefined }[] = [];
  let clock = NOW;
  let version = 0;

  const deps: EnrollmentDeps = {
    branches: {
      list: async (prefix, etag) => {
        listings.push({ prefix, etag });
        const current = `tag-${version}`;
        if (etag === current) return { unchanged: true };
        const names = [...branches.keys()].filter((name) => name.startsWith(prefix));
        return { unchanged: false, branches: names, etag: current };
      },
      read: async (branch) => {
        reads.push(branch);
        return branches.get(branch) ?? null;
      },
      creator: async (branch) => {
        creatorAsked.push(branch);
        const login = creators.has(branch) ? (creators.get(branch) ?? null) : OWNER;
        return login === null ? null : { login, sha: createdAt.get(branch) ?? "" };
      },
      publish: async (to) => {
        published.push(to);
        if (branches.has(to.branch)) return "exists";
        branches.set(to.branch, { message: to.message, treeSha: to.treeSha, sha: "answer" });
        version += 1;
        return "created";
      },
      remove: async (branch) => {
        removed.push(branch);
        const was = branches.delete(branch);
        version += 1;
        return was ? "service" : "already-gone";
      },
    },
    keys: {
      create: async (tag) => {
        created.push(tag);
        const id = `kMade${created.length}`;
        return { id, authKey: SECRET, expiresAt: new Date(clock + 900_000).toISOString() };
      },
      remove: async ({ id }) => void deleted.push(id),
    },
    now: () => clock,
  };
  const state = createEnrollmentState();

  const add = (branch: string, message: string) => {
    commits += 1;
    const sha = `commit-${commits}`;
    if (!createdAt.has(branch)) createdAt.set(branch, sha);
    branches.set(branch, { message, treeSha: "tree-sha", sha });
    version += 1;
  };

  /** A machine's request on its branch. */
  const ask = (over: Partial<EnrollRequest> = {}, inName?: string) => {
    const request: EnrollRequest = {
      exchangeId: createExchangeId(),
      suffix: SUFFIX,
      sessionId: SESSION,
      publicKey: PAIR.publicKey,
      createdAt: new Date(clock).toISOString(),
      ...over,
    };
    const name = { suffix: inName ?? request.suffix, exchangeId: request.exchangeId };
    const branch = enrollBranch({ ...name, kind: "request" });
    add(branch, writeEnrollRequest(request));
    return { branch, answer: enrollBranch({ ...name, kind: "answer" }), ...name };
  };

  return {
    deps,
    state,
    branches,
    creators,
    created,
    deleted,
    removed,
    published,
    reads,
    creatorAsked,
    listings,
    add,
    ask,
    at: (ms: number) => {
      clock = ms;
    },
    pass: (over: Partial<EnrollmentSettings> = {}) =>
      sweepEnrollments(deps, { ...SETTINGS, ...over }, state),
  };
}

const details = (entries: EnrollmentReport["refused"]) => entries.map(({ detail }) => detail);

describe("a valid request", () => {
  test("gets one key, sealed to the machine, on the answer branch", async () => {
    const w = world();
    const { branch, answer, exchangeId } = w.ask();
    const report = await w.pass();

    expect(w.created).toEqual([TAG]);
    expect(w.published).toHaveLength(1);
    expect(w.published[0]).toMatchObject({ branch: answer, treeSha: "tree-sha" });
    const sealed = readEnrollAnswer(w.published[0]?.message ?? "", exchangeId);
    expect(openSecret(sealed, PAIR.privateKey, exchangeId)).toBe(SECRET);
    expect(w.removed).toEqual([branch]);
    expect(w.deleted).toEqual([]);
    expect(report.answered.map((entry) => entry.branch)).toEqual([branch]);
    expect(report.failed).toEqual([]);

    const told = JSON.stringify([report, reportLines(report)]);
    expect(told).not.toContain(SECRET_PART);
    expect(told).not.toContain(sealed.block);
  });

  test("without a session id it is answered for the suffix it names", async () => {
    const w = world();
    w.ask({ sessionId: undefined, suffix: "0badcafe" });
    expect((await w.pass()).answered).toHaveLength(1);
  });

  test("whose answer branch exists already costs the key that was made", async () => {
    const w = world();
    const { branch, answer } = w.ask();
    const { publish } = w.deps.branches;
    w.deps.branches.publish = async (to) => {
      w.add(answer, "somebody else's");
      return publish(to);
    };
    const report = await w.pass();
    expect(w.deleted).toEqual(["kMade1"]);
    expect(details(report.answered)).toEqual([expect.stringContaining("somebody else")]);
    expect(w.removed).toEqual([branch]);
  });
});

describe("who pushed the request", () => {
  test("enforce gives another creator no key", async () => {
    const w = world();
    const { branch } = w.ask();
    w.creators.set(branch, "stranger");
    const report = await w.pass();
    expect(w.created).toEqual([]);
    expect(w.published).toEqual([]);
    expect(details(report.refused)).toEqual([expect.stringContaining("stranger")]);
  });

  test("enforce compares logins without regard to case", async () => {
    const w = world();
    const { branch } = w.ask();
    w.creators.set(branch, "EDobry");
    await w.pass();
    expect(w.created).toHaveLength(1);
  });

  test("enforce gives no key for a request pushed over the one the branch was created with", async () => {
    const w = world();
    const { branch } = w.ask();
    // The same request with another key, on the branch that the owner created.
    w.add(branch, w.branches.get(branch)?.message ?? "");
    const report = await w.pass();
    expect(w.created).toEqual([]);
    expect(details(report.refused)).toEqual(["it was changed after it was created"]);
    expect(w.removed).toEqual([branch]);
  });

  test("log says that a branch was changed, and refuses nothing", async () => {
    const w = world();
    const { branch } = w.ask();
    w.add(branch, w.branches.get(branch)?.message ?? "");
    const report = await w.pass({ actorCheck: "log" });
    expect(details(report.noted)).toEqual([
      `created by ${OWNER}, and changed after it was created`,
    ]);
    expect(w.created).toHaveLength(1);
  });

  test("a creation that GitHub does not list yet waits for the next pass", async () => {
    const w = world();
    const { branch } = w.ask();
    w.creators.set(branch, null);
    const first = await w.pass();
    expect(first.waiting.map((entry) => entry.branch)).toEqual([branch]);
    expect(w.created).toEqual([]);
    expect(w.removed).toEqual([]);

    w.creators.set(branch, OWNER);
    const second = await w.pass();
    // The list did not change, so an ETag would have hidden the request.
    expect(w.listings.map(({ etag }) => etag)).toEqual([undefined, undefined]);
    expect(second.answered).toHaveLength(1);
  });

  test("log names the creator and refuses nothing", async () => {
    const w = world();
    const { branch } = w.ask();
    w.creators.set(branch, "stranger");
    const report = await w.pass({ actorCheck: "log" });
    expect(details(report.noted)).toEqual(["created by stranger"]);
    expect(w.created).toHaveLength(1);
  });

  test("off asks nothing", async () => {
    const w = world();
    const { branch } = w.ask();
    w.creators.set(branch, "stranger");
    await w.pass({ actorCheck: "off" });
    expect(w.creatorAsked).toEqual([]);
    expect(w.created).toHaveLength(1);
  });

  test("a lookup that fails is an error, and enforce gives no key", async () => {
    const w = world();
    w.ask();
    w.deps.branches.creator = async () => {
      throw new Error("GitHub is away");
    };
    const report = await w.pass();
    expect(report.failed).toMatchObject([{ step: "creator" }]);
    expect(report.failed[0]?.message).toContain("GitHub is away");
    expect(w.created).toEqual([]);
    expect((await w.pass({ actorCheck: "log" })).answered).toHaveLength(1);
  });
});

describe("requests that get no key", () => {
  test.each<[string, number, boolean]>([
    ["eight minutes old", -8 * MINUTE, false],
    ["four minutes old", -4 * MINUTE, true],
    ["dated two minutes ahead", 2 * MINUTE, false],
    ["dated half a minute ahead", MINUTE / 2, true],
  ])("a request %s", async (_name, offset, answered) => {
    const w = world();
    const { branch } = w.ask({ createdAt: new Date(NOW + offset).toISOString() });
    const report = await w.pass();
    expect(w.created).toHaveLength(answered ? 1 : 0);
    expect(report.stale).toHaveLength(answered ? 0 : 1);
    expect(w.removed).toEqual([branch]);
  });

  const larger = generateKeyPairSync("rsa", {
    modulusLength: 4096,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).publicKey.toString("hex");

  test.each<[string, (w: ReturnType<typeof world>) => void, string]>([
    ["is no message", (w) => w.add(`claude/enroll-${SUFFIX}-${"a".repeat(32)}-request`, "hi"), ""],
    ["names another machine in its body", (w) => void w.ask({}, "0badcafe"), "different"],
    ["has another session's id", (w) => void w.ask({ sessionId: "session_other" }), "session id"],
    ["has a key of another size", (w) => void w.ask({ publicKey: larger }), "RSA"],
  ])("a request that %s is refused and removed", async (_name, arrange, words) => {
    const w = world();
    arrange(w);
    const report = await w.pass();
    expect(report.refused).toHaveLength(1);
    expect(report.refused[0]?.detail).toContain(words);
    expect(w.created).toEqual([]);
    expect([...w.branches.keys()]).toEqual([]);
  });

  test("a branch that the machines do not name is left alone", async () => {
    const w = world();
    w.add("claude/enroll-by-hand", "something");
    await w.pass();
    expect(w.removed).toEqual([]);
    expect(w.reads).toEqual([]);
  });
});

describe("ceilings", () => {
  test("past the ceiling for one machine a request is left alone until an hour is over", async () => {
    const w = world();
    const limit = { perDevicePerHour: 2 };
    for (let index = 0; index < 2; index += 1) w.ask();
    await w.pass(limit);
    const third = w.ask();
    const report = await w.pass(limit);
    expect(report.overLimit.map((entry) => entry.branch)).toEqual([third.branch]);
    expect(w.created).toHaveLength(2);
    expect(w.branches.has(third.branch)).toBe(true);

    w.at(NOW + 61 * MINUTE);
    const fresh = w.ask();
    await w.pass(limit);
    expect(w.created).toHaveLength(3);
    expect(w.removed).toContain(fresh.branch);
  });

  test("there is a ceiling over all machines too", async () => {
    const w = world();
    w.ask();
    w.ask({ suffix: "0badcafe", sessionId: undefined });
    const report = await w.pass({ totalPerHour: 1 });
    expect(details(report.overLimit)).toEqual(["1 keys in all within an hour"]);
    expect(w.created).toHaveLength(1);
  });
});

describe("failures", () => {
  test("a listing that fails is in the report, never an empty list", async () => {
    const w = world();
    w.deps.branches.list = async () => {
      throw new Error("GitHub did not answer");
    };
    const report = await w.pass();
    expect(report.failed).toMatchObject([{ step: "list" }]);
    expect(report.failed[0]?.message).toContain("GitHub did not answer");
  });

  test("a read that fails is in the report", async () => {
    const w = world();
    w.ask();
    w.deps.branches.read = async () => {
      throw new Error("no reply");
    };
    expect((await w.pass()).failed).toMatchObject([{ step: "read" }]);
    expect(w.created).toEqual([]);
  });

  test("an answer that cannot be published costs the key, and repeats nothing", async () => {
    const w = world();
    w.ask();
    let block = "";
    w.deps.branches.publish = async ({ message }) => {
      block = (JSON.parse(message) as { block: string }).block;
      throw Object.assign(new Error(`refused: ${message}`), { status: 403 });
    };
    const report = await w.pass();
    expect(w.deleted).toEqual(["kMade1"]);
    expect(report.failed).toMatchObject([{ step: "publish" }]);
    expect(report.failed[0]?.message).toContain("HTTP 403");
    expect(report.answered).toEqual([]);
    expect(w.removed).toEqual([]);
    const told = JSON.stringify([report, reportLines(report)]);
    expect(block).toHaveLength(768);
    expect(told).not.toContain(block);
    expect(told).not.toContain(SECRET_PART);
  });

  test("a lost reply to a publish that arrived keeps the key", async () => {
    const w = world();
    w.ask();
    const { publish } = w.deps.branches;
    w.deps.branches.publish = async (to) => {
      await publish(to);
      throw new Error("the reply was lost");
    };
    const report = await w.pass();
    expect(w.deleted).toEqual([]);
    expect(report.answered).toHaveLength(1);
  });

  test.each<[string, Error, string]>([
    ["a refusal by Tailscale", new WorkerKeyError("create", "no key (HTTP 403)"), "HTTP 403"],
    ["an unknown error", new Error(`failed with ${SECRET}`), "could not be created"],
  ])("%s is in the report at the key step", async (_name, error, words) => {
    const w = world();
    w.ask();
    w.deps.keys.create = async () => {
      throw error;
    };
    const report = await w.pass();
    expect(report.failed).toMatchObject([{ step: "key" }]);
    expect(report.failed[0]?.message).toContain(words);
    expect(JSON.stringify(report)).not.toContain(SECRET_PART);
    expect(w.published).toEqual([]);
  });

  test("a key that cannot be deleted is named with its expiry", async () => {
    const w = world();
    w.ask();
    w.deps.branches.publish = async () => {
      throw new Error("refused");
    };
    w.deps.keys.remove = async () => {
      throw new Error(`failed with ${SECRET}`);
    };
    const report = await w.pass();
    expect(report.failed.map(({ step }) => step)).toEqual(["publish", "key-removal"]);
    expect(report.failed[1]?.message).toContain("kMade1");
    expect(JSON.stringify(report)).not.toContain(SECRET_PART);
  });

  test("a request that could not be removed gets no second key", async () => {
    const w = world();
    const { branch, answer } = w.ask();
    w.deps.branches.remove = async () => {
      throw new Error("refused");
    };
    expect((await w.pass()).failed).toMatchObject([{ step: "cleanup", branch }]);
    // The machine took the answer and removed its branch; the request is still there.
    w.branches.delete(answer);
    await w.pass();
    expect(w.created).toHaveLength(1);
  });
});

describe("leftovers", () => {
  const answerAt = (w: ReturnType<typeof world>, createdAt: number) => {
    const exchangeId = createExchangeId();
    const branch = enrollBranch({ suffix: SUFFIX, exchangeId, kind: "answer" });
    const block = "ab".repeat(384);
    w.add(branch, sealedAnswer(exchangeId, block, createdAt));
    return branch;
  };
  const sealedAnswer = (exchangeId: string, block: string, createdAt: number) =>
    writeEnrollAnswer({
      exchangeId,
      block,
      sha256: new Bun.CryptoHasher("sha256").update(Buffer.from(block, "hex")).digest("hex"),
      createdAt: new Date(createdAt).toISOString(),
    });

  test("an answer the machine has stopped looking for is removed, a younger one stays", async () => {
    const w = world();
    const old = answerAt(w, NOW - (ANSWER_WAIT_MS + MINUTE + 1000));
    const young = answerAt(w, NOW - MINUTE);
    const report = await w.pass();
    expect(report.cleaned.map(({ branch }) => branch)).toEqual([old]);
    expect([...w.branches.keys()]).toEqual([young]);
  });

  test("an answer that cannot be read is removed", async () => {
    const w = world();
    w.add(`claude/enroll-${SUFFIX}-${"b".repeat(32)}-answer`, "hi");
    expect((await w.pass()).cleaned).toHaveLength(1);
  });

  test("a request beside its answer is removed and gets no key", async () => {
    const w = world();
    const { branch, answer, exchangeId } = w.ask();
    w.add(answer, sealedAnswer(exchangeId, "ab".repeat(384), NOW));
    await w.pass();
    expect(w.removed).toEqual([branch]);
    expect(w.created).toEqual([]);
  });
});

describe("an idle pass", () => {
  test("sends the ETag of an empty list and takes 'unchanged' as nothing to do", async () => {
    const w = world();
    await w.pass();
    const second = await w.pass();
    expect(second.unchanged).toBe(true);
    expect(w.listings.map(({ etag }) => etag)).toEqual([undefined, "tag-0"]);
    expect(reportLines(second)).toEqual([]);
    expect(w.reads).toEqual([]);

    w.ask();
    expect((await w.pass()).answered).toHaveLength(1);
  });
});

describe("by hand", () => {
  test("a dry run says what a pass would do and changes nothing", async () => {
    const w = world();
    const valid = w.ask();
    const old = w.ask({ createdAt: new Date(NOW - 8 * MINUTE).toISOString() });
    const report = await w.pass({ dryRun: true });
    expect(report.planned.map(({ branch }) => branch).sort()).toEqual(
      [valid.branch, old.branch].sort()
    );
    expect(w.created).toEqual([]);
    expect(w.published).toEqual([]);
    expect(w.removed).toEqual([]);
  });

  test("only one suffix's branches are looked at", async () => {
    const w = world();
    w.ask();
    const other = w.ask({ suffix: "0badcafe", sessionId: undefined });
    await w.pass({ only: "0badcafe" });
    expect(w.listings[0]?.prefix).toBe("claude/enroll-0badcafe-");
    expect(w.removed).toEqual([other.branch]);
  });
});

describe("requests side by side", () => {
  const other = (index: number) => ({
    suffix: index.toString(16).padStart(8, "0"),
    sessionId: undefined,
  });

  test("a slow request does not hold up the one behind it", async () => {
    const w = world();
    const slow = w.ask(other(1));
    const fast = w.ask(other(2));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { create } = w.deps.keys;
    let calls = 0;
    w.deps.keys.create = async (tag) => {
      calls += 1;
      if (calls === 1) await held;
      return create(tag);
    };
    const { publish } = w.deps.branches;
    w.deps.branches.publish = async (to) => {
      const outcome = await publish(to);
      // The second answer is out while the first still waits for its key.
      release();
      return outcome;
    };
    await w.pass();
    expect(w.published.map(({ branch }) => branch)).toEqual([fast.answer, slow.answer]);
  });

  test("a pass takes its limit of requests, all at once, and cleaning up comes after them", async () => {
    const w = world();
    const old = `claude/enroll-${SUFFIX}-${"b".repeat(32)}-answer`;
    w.add(old, "hi");
    for (let index = 1; index <= ENROLL_PER_PASS + 5; index += 1) w.ask(other(index));
    let running = 0;
    let most = 0;
    const { create } = w.deps.keys;
    w.deps.keys.create = async (tag) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return create(tag);
    };
    await w.pass();
    expect(most).toBe(ENROLL_PER_PASS);
    expect(w.published).toHaveLength(ENROLL_PER_PASS);
    expect(w.removed.at(-1)).toBe(old);
  });

  test("however many requests wait, one that comes later is answered in the next pass", async () => {
    const w = world();
    // Three passes' worth that cannot be answered yet: GitHub lists nobody for them.
    for (let index = 1; index <= 3 * ENROLL_PER_PASS; index += 1) {
      w.creators.set(w.ask(other(index)).branch, null);
    }
    const first = await w.pass();
    expect(first.waiting).toHaveLength(ENROLL_PER_PASS);

    const late = w.ask(other(4 * ENROLL_PER_PASS));
    const second = await w.pass();
    expect(w.published.map(({ branch }) => branch)).toEqual([late.answer]);
    // The rest of the pass went to requests that no pass had looked at.
    const before = new Set(first.waiting.map(({ branch }) => branch));
    expect(second.waiting).toHaveLength(ENROLL_PER_PASS - 1);
    expect(second.waiting.some(({ branch }) => before.has(branch))).toBe(false);
  });

  test("requests that keep waiting take turns", async () => {
    const w = world();
    const askForOnePass = (from: number) => {
      for (let index = from; index < from + ENROLL_PER_PASS; index += 1) {
        w.creators.set(w.ask(other(index)).branch, null);
      }
    };
    const looked = async () => (await w.pass()).waiting.map(({ branch }) => branch).sort();
    askForOnePass(1);
    const older = await looked();
    askForOnePass(1 + ENROLL_PER_PASS);
    const newer = await looked();
    expect(newer).not.toEqual(older);
    expect(await looked()).toEqual(older);
    expect(await looked()).toEqual(newer);
  });

  test("requests handled together cannot pass a ceiling", async () => {
    const w = world();
    for (let index = 1; index <= 3; index += 1) w.ask(other(index));
    const { create } = w.deps.keys;
    w.deps.keys.create = async (tag) => {
      await new Promise((resolve) => setImmediate(resolve));
      return create(tag);
    };
    const report = await w.pass({ totalPerHour: 1 });
    expect(w.created).toHaveLength(1);
    expect(report.overLimit).toHaveLength(2);
  });

  test("the place under a ceiling is given back when surely no key was made", async () => {
    const w = world();
    w.ask();
    const { create } = w.deps.keys;
    w.deps.keys.create = async () => {
      throw new WorkerKeyError("create", "refused (HTTP 403)");
    };
    await w.pass({ totalPerHour: 1 });
    expect(w.state.issued).toEqual([]);
    w.deps.keys.create = create;
    await w.pass({ totalPerHour: 1 });
    expect(w.created).toHaveLength(1);
  });
});

describe("the declared limits", () => {
  test("a machine waits longer than a pass that is running, one interval and its own", () => {
    const gitHub = ENROLL_GITHUB_CALL_LIMIT_MS;
    const key = ENROLL_KEY_CALL_LIMIT_MS;
    // A pass handles its requests all at once, so it lasts as long as the longest
    // one: read it, who created it, the token and the key, a commit and a branch
    // with each of two tokens; then, when somebody else answered, read that answer,
    // delete the key (token, key) and the request with each of two tokens.
    const otherRequest = 2 * gitHub + 2 * key + 4 * gitHub + gitHub + 2 * key + 2 * gitHub;
    // Then the cleaning up, all at once too: read an answer and delete two branches,
    // one token each.
    const cleaningUp = 3 * gitHub;
    // Its own: the GitHub token, the list, the request up to its published answer.
    const own = ENROLL_TOKEN_LIMIT_MS + gitHub + 2 * gitHub + 2 * key + 4 * gitHub;
    const longest = otherRequest + cleaningUp + ENROLL_SWEEP_MS + own;
    expect(ANSWER_WAIT_MS).toBeGreaterThan(longest);
  });
});
