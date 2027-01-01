import { describe, expect, test } from "bun:test";

import { neededHosts } from "../../packages/domain/src/session/cloud/environment-hosts";
import { type CommandResult, TAILSCALE_SHA256, type TailnetDeps } from "./claude-tailnet";
import {
  CHECK_EVERY_MS,
  clearWaiting,
  ENDED_SENTENCE,
  hold,
  HOLD_LIMIT_MS,
  HOLD_START_LIMIT_MS,
  NOT_STARTED_SENTENCE,
  NOTHING_WAITING,
  readHoldRequest,
  readStatus,
  spawnHold,
  startWaiting,
  statusSentence,
  takeProposal,
} from "./claude-tailnet-wait";

const SECRET_PART = "InventedForThisTestOnly";
const KEY = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SUFFIX = "ab12cd34";
const RELAY = "derp1f.tailscale.com";
const ADDRESS = "https://cockpit.example.invalid";
const SIGN_IN = "controlplane.tailscale.com";
const HOSTS = neededHosts([RELAY]).map((needed) => needed.host);
const REQUEST = { key: KEY, suffix: SUFFIX, hosts: HOSTS, cockpitUrl: ADDRESS };
const STATUS_FILE = "/state/wait-status.json";
const REQUEST_FILE = "/state/wait-request.json";
const HOLDER_FILE = "/state/wait-holder";
const PID = 4242;
/** What `/proc/<pid>/cmdline` holds for a running `hold`: the words, each ended by a NUL. */
const HOLD_CMDLINE = "/usr/bin/bun\0/repo/scripts/cloud-workspace/claude-tailnet-wait.ts\0hold\0";
const SCRIPT = new URL("claude-tailnet-wait.ts", import.meta.url).pathname;

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });

interface MachineOptions {
  /** The proxy refuses the hosts for this many looks. */
  blockedLooks?: number;
  join?: CommandResult;
  /** The join ends with `join` this many times, then works. */
  joinFailures?: number;
  silentMinsky?: boolean;
  /** Minsky says nothing until this time. */
  minskyFrom?: number;
  env?: Record<string, string | undefined>;
}

/** A cloud machine in memory with its files, its daemon and its proxy. */
function machine(options: MachineOptions = {}) {
  const files = new Map<string, string>();
  const everWritten: [string, string][] = [];
  const commands: string[][] = [];
  const childEnvironments: unknown[] = [];
  let looks = 0;
  let tries = 0;
  let running = false;
  let clock = 0;
  files.set("/state/bin/tailscale", "verified");
  files.set("/state/bin/tailscaled", "verified");

  const deps: TailnetDeps = {
    env: { ...options.env },
    arch: "x64",
    stateDir: "/state",
    hostSuffix: "00000000",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    run: (command, { env }) => {
      commands.push(command);
      childEnvironments.push(env);
      const line = command.join(" ");
      if (command.includes("--parallel")) {
        looks += 1;
        const status = looks <= (options.blockedLooks ?? 0) ? "403" : "200";
        return ok(
          command
            .filter((part) => part.startsWith("https://"))
            .map((url) => `${status} ${url}`)
            .join("\n")
        );
      }
      if (line.includes(" status ")) {
        return ok(JSON.stringify({ BackendState: running ? "Running" : "NeedsLogin" }));
      }
      if (line.includes(" up ")) {
        tries += 1;
        const failing = tries <= (options.joinFailures ?? Infinity);
        const result = (failing && options.join) || ok();
        running = result.exitCode === 0;
        return result;
      }
      if (line.includes("/api/health")) {
        const silent = options.silentMinsky || clock < (options.minskyFrom ?? 0);
        return silent ? ok() : ok(JSON.stringify({ service: "minsky-cockpit" }));
      }
      return ok();
    },
    startDaemon: () => {},
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path) ?? null,
      makePrivateDir: () => {},
      writePrivate: (path, text) => {
        if (files.has(path)) throw new Error("the file is already there");
        everWritten.push([path, text]);
        files.set(path, text);
      },
      rename: (from, to) => {
        const text = files.get(from);
        if (text === undefined) return;
        files.delete(from);
        files.set(to, text);
      },
      remove: (path) => void files.delete(path),
      sha256: () => TAILSCALE_SHA256.amd64,
    },
  };
  const joins = () => commands.filter((command) => command.includes("up"));
  /** A `hold` that came up: its mark and process id, and the process. */
  const runs = (mark = "started", cmdline = HOLD_CMDLINE) => {
    files.set(HOLDER_FILE, `${mark} ${PID}`);
    files.set(`/proc/${PID}/cmdline`, cmdline);
  };
  return {
    runs,
    started: (line: string) => runs(JSON.parse(line).mark),
    deps,
    files,
    everWritten,
    commands,
    childEnvironments,
    joins,
    looks: () => looks,
    elapsed: () => clock,
  };
}

describe("hold", () => {
  test("joins once when the 403 is gone at the third look", async () => {
    const m = machine({ blockedLooks: 2 });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(1);
    expect(m.joins()[0]).toContain(`--hostname=claude-cloud-${SUFFIX}`);
    expect(m.elapsed()).toBe(2 * CHECK_EVERY_MS);
    // The variable is not set here, so the sentence names the address itself.
    expect(readStatus(m.deps)).toMatchObject({ state: "connected", blockedHosts: [] });
    expect(readStatus(m.deps)?.sentence).toContain(ADDRESS);
    expect(m.commands.at(-1)).toContain(`${ADDRESS}/api/health`);
  });

  test("the key is in no argument, child's environment or status, and in two private files", async () => {
    const m = machine({ blockedLooks: 2 });
    await startWaiting(m.deps, REQUEST, HOSTS, m.started);
    expect(m.files.get(REQUEST_FILE)).toContain(SECRET_PART);
    await hold(m.deps, REQUEST, undefined, PID);

    for (const channel of [m.commands, m.childEnvironments, m.files.get(STATUS_FILE)]) {
      expect(JSON.stringify(channel)).not.toContain(SECRET_PART);
    }
    // Written only through `writePrivate`: the request, and the join's own key file.
    const withKey = m.everWritten.filter(([, text]) => text.includes(SECRET_PART));
    expect(withKey.map(([path]) => path.replace(/\.[0-9a-f]{8}$/, ""))).toEqual([
      REQUEST_FILE,
      "/state/join-key",
    ]);
    expect(JSON.stringify([...m.files])).not.toContain(SECRET_PART);
    expect(m.deps.env["TS_AUTHKEY"]).toBeUndefined();
  });

  test.each<[string, MachineOptions]>([
    ["the machine is connected", {}],
    ["the key was refused", { join: { ...ok(), exitCode: 1, stderr: "invalid key" } }],
    ["the key's time is over", { blockedLooks: Infinity }],
  ])("the request is removed when %s", async (_name, options) => {
    const m = machine(options);
    await startWaiting(m.deps, REQUEST, HOSTS, m.started);
    await hold(m.deps, REQUEST, undefined, PID);

    expect(m.files.has(REQUEST_FILE)).toBe(false);
  });

  test("a hold that a newer one replaced leaves the request", async () => {
    const m = machine({ blockedLooks: Infinity });
    await startWaiting(m.deps, REQUEST, HOSTS, m.started);
    const { sleep } = m.deps;
    m.deps.sleep = async (ms) => {
      await sleep(ms);
      m.files.set(HOLDER_FILE, "newer 7");
    };
    await hold(m.deps, REQUEST, undefined, PID);

    expect(m.files.has(REQUEST_FILE)).toBe(true);
  });

  test("a hold that ends after a newer request was put there leaves it", async () => {
    const m = machine();
    const newer = { ...REQUEST, key: `${KEY}-newer` };
    await startWaiting(m.deps, newer, HOSTS, m.started);
    await hold(m.deps, REQUEST, undefined, PID);

    expect(m.files.get(REQUEST_FILE)).toContain(`${KEY}-newer`);
  });

  test("the process id stands beside the mark", async () => {
    const m = machine();
    await hold(m.deps, { ...REQUEST, mark: "0123456789abcdef" }, undefined, PID);

    expect(m.files.get(HOLDER_FILE)).toBe(`0123456789abcdef ${PID}`);
  });

  test("ends when the key's time is over, without a join", async () => {
    const m = machine({ blockedLooks: Infinity });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toEqual([]);
    expect(m.elapsed()).toBe(HOLD_LIMIT_MS);
    expect(readStatus(m.deps)).toMatchObject({ state: "ended", sentence: ENDED_SENTENCE });
  });

  test("a newer hold takes over, and the older one writes no more", async () => {
    const m = machine({ blockedLooks: Infinity });
    const { sleep } = m.deps;
    m.deps.sleep = async (ms) => {
      await sleep(ms);
      m.files.set("/state/wait-holder", "newer");
      m.files.set(STATUS_FILE, "the newer one's");
    };
    await hold(m.deps, REQUEST);

    expect(m.looks()).toBe(1);
    expect(m.files.get(STATUS_FILE)).toBe("the newer one's");
  });

  test("a refused key ends the wait at once", async () => {
    const m = machine({ join: { ...ok(), exitCode: 1, stderr: "invalid key" } });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(1);
    expect(readStatus(m.deps)?.state).toBe("failed");
    expect(readStatus(m.deps)?.sentence).toContain("refused the key");
  });

  test("a fault that passes, then the hosts allowed, then the join", async () => {
    const fault = { ...ok(), exitCode: 3, stderr: "an odd fault" };
    const m = machine({ blockedLooks: 2, join: fault, joinFailures: 4 });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(5);
    expect(readStatus(m.deps)?.state).toBe("connected");
  });

  test("a Minsky that is silent after the join is asked again until it answers", async () => {
    const m = machine({ minskyFrom: 3 * 60_000 });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(1);
    expect(readStatus(m.deps)?.state).toBe("connected");
  });

  test("a Minsky that stays silent is reported as that when the time is over", async () => {
    const m = machine({ silentMinsky: true });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(1);
    expect(m.elapsed()).toBeGreaterThanOrEqual(HOLD_LIMIT_MS);
    expect(readStatus(m.deps)?.state).toBe("failed");
    expect(readStatus(m.deps)?.sentence).toContain("did not answer");
  });

  test.each([
    ["the key's own end", 6 * 60_000, 6 * 60_000],
    ["an end that is past", -1_000, HOLD_LIMIT_MS],
    ["an end that is 21 minutes ahead", 21 * 60_000, HOLD_LIMIT_MS],
  ])("with %s the wait ends in time", async (_name, ahead, lasts) => {
    const m = machine({ blockedLooks: Infinity });
    await hold(m.deps, { ...REQUEST, expires: new Date(ahead).toISOString() });

    expect(m.elapsed()).toBe(lasts);
    expect(m.joins()).toEqual([]);
  });

  test("after the key's end neither a check nor a join is begun", async () => {
    const m = machine({ blockedLooks: 1 });
    const { sleep } = m.deps;
    m.deps.sleep = async (ms) => sleep(ms + 60_000);
    await hold(m.deps, { ...REQUEST, expires: new Date(30_000).toISOString() });

    expect(m.looks()).toBe(1);
    expect(m.joins()).toEqual([]);
  });

  test("a lock that another join holds does not cost the key", async () => {
    const m = machine();
    m.files.set("/state/join.lock", "0");
    const { sleep } = m.deps;
    m.deps.sleep = async (ms) => {
      await sleep(ms);
      if (m.elapsed() > 30_000) m.files.delete("/state/join.lock");
    };
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(1);
    expect(readStatus(m.deps)?.state).toBe("connected");
  });
});

describe("the record and the proposal", () => {
  const blocked = [HOSTS[0] ?? ""];

  /** What `hold` does first: it writes the request's mark where the hook looks for it. */
  const runs = (m: ReturnType<typeof machine>) => (line: string) =>
    m.runs(readHoldRequest(line)?.mark);

  async function recorded(options: MachineOptions = {}, hosts = blocked) {
    const m = machine(options);
    const lines: string[] = [];
    await startWaiting(m.deps, REQUEST, hosts, (line) => {
      lines.push(line);
      runs(m)(line);
    });
    return { ...m, lines };
  }

  test("the program gets the request as one line, and the status has no key", async () => {
    const m = await recorded();
    expect(m.lines).toHaveLength(1);
    expect(readHoldRequest(m.lines[0] ?? "")).toEqual({
      ...REQUEST,
      mark: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(readStatus(m.deps)).toMatchObject({ state: "waiting", blockedHosts: blocked });
    expect(m.files.get(STATUS_FILE)).not.toContain(SECRET_PART);
  });

  test("the same hosts are proposed once, and other hosts again", async () => {
    const m = await recorded();
    const text = takeProposal(m.deps) ?? "";
    expect(text).toContain(blocked[0] ?? "");
    expect(text).toContain(`MINSKY_CLOUD_COCKPIT_URL=${ADDRESS}`);
    expect(takeProposal(m.deps)).toBeNull();

    await startWaiting(m.deps, REQUEST, [RELAY], runs(m));
    expect(takeProposal(m.deps)).toContain(RELAY);
  });

  test("where the variable is set, the text says nothing of it", async () => {
    const m = await recorded({ env: { MINSKY_CLOUD_COCKPIT_URL: ADDRESS } });
    expect(takeProposal(m.deps)).not.toContain("MINSKY_CLOUD_COCKPIT_URL");
  });

  test("without a record, or with one of another form, there is no proposal", () => {
    for (const text of [null, "not JSON", "null", `{"state":"waiting"}`]) {
      const m = machine();
      if (text !== null) m.files.set(STATUS_FILE, text);
      expect(takeProposal(m.deps)).toBeNull();
    }
  });

  test("a program that cannot be started is said, without the key", async () => {
    const m = machine();
    await startWaiting(m.deps, REQUEST, blocked, () => {
      throw new Error(`no setsid; ${KEY}`);
    });
    expect(await statusSentence(m.deps, 100)).toBe(NOT_STARTED_SENTENCE);
  });

  test("a program that does not come up is said after 5 seconds", async () => {
    const m = machine();
    await startWaiting(m.deps, REQUEST, blocked, () => {});

    expect(m.elapsed()).toBe(HOLD_START_LIMIT_MS);
    expect(HOLD_START_LIMIT_MS).toBe(5_000);
    expect(await statusSentence(m.deps, 0)).toBe(NOT_STARTED_SENTENCE);
    // It is still proposed: a later resume needs the hosts too.
    expect(takeProposal(m.deps)).toContain(blocked[0] ?? "");
  });

  test("a program that runs writes the mark first, and the hook sees it", async () => {
    const m = await recorded();
    const request = readHoldRequest(m.lines[0] ?? "");
    const run = machine({ blockedLooks: Infinity });
    let first = "";
    const { writePrivate } = run.deps.files;
    run.deps.files.writePrivate = (path, text) => {
      if (first === "") first = text;
      writePrivate(path, text);
    };
    await hold(run.deps, request ?? REQUEST);

    // Changed expectation: the process id stands beside the mark now; before, the mark stood alone.
    expect(first).toBe(`${request?.mark} ${process.pid}`);
    expect(readStatus(m.deps)?.state).toBe("waiting");
  });

  test("status waits as long as it is told, and no longer", async () => {
    const m = await recorded();
    const before = m.elapsed();
    expect(await statusSentence(m.deps, 100)).toContain("waits for its environment");
    expect(m.elapsed() - before).toBe(100_000);
  });

  test("status ends as soon as the program reports", async () => {
    const m = await recorded();
    const { sleep } = m.deps;
    m.deps.sleep = async (ms) => {
      await sleep(ms);
      const status = { state: "connected", sentence: "DONE", until: 0, blockedHosts: [] };
      m.files.set(STATUS_FILE, JSON.stringify(status));
    };
    expect(await statusSentence(m.deps, 100)).toBe("DONE");
    expect(m.elapsed()).toBeLessThan(100_000);
  });

  test("status of a program that was ended from outside, and of none", async () => {
    const m = await recorded();
    await m.deps.sleep(2 * HOLD_LIMIT_MS);
    expect(await statusSentence(m.deps, 0)).toBe(ENDED_SENTENCE);
    expect(await statusSentence(machine().deps, 100)).toBe(NOTHING_WAITING);
  });
});

describe("status when the program is gone, as after the machine slept", () => {
  const END = 14 * 60_000;
  const request = { ...REQUEST, expires: new Date(END).toISOString() };

  /** A wait on record whose `hold` no longer runs. */
  async function slept(options: MachineOptions = {}) {
    const m = machine(options);
    await startWaiting(m.deps, request, [SIGN_IN], m.started);
    m.files.delete(`/proc/${PID}/cmdline`);
    const lines: string[] = [];
    const startHold = (line: string) => {
      lines.push(line);
      m.runs(readHoldRequest(line, m.deps.now())?.mark);
      const status = { state: "connected", sentence: "JOINED", until: END, blockedHosts: [] };
      m.files.set(STATUS_FILE, JSON.stringify(status));
    };
    return { ...m, lines, startHold };
  }

  test("with the key alive it starts it once, with the same request", async () => {
    const m = await slept();
    await m.deps.sleep(5 * 60_000);

    expect(await statusSentence(m.deps, 100, m.startHold)).toBe("JOINED");
    expect(m.lines).toHaveLength(1);
    expect(readHoldRequest(m.lines[0] ?? "", m.deps.now())).toEqual({
      ...request,
      mark: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  test("a process id that another program has by now does not count", async () => {
    for (const cmdline of ["sleep\x00100\x00", "bun\0/x/claude-tailnet-wait.ts\0status\0"]) {
      const m = await slept();
      m.files.set(`/proc/${PID}/cmdline`, cmdline);
      await statusSentence(m.deps, 100, m.startHold);
      expect(m.lines).toHaveLength(1);
    }
  });

  test("a hold that runs is not started again", async () => {
    const m = await slept();
    m.files.set(`/proc/${PID}/cmdline`, HOLD_CMDLINE);

    expect(await statusSentence(m.deps, 100, m.startHold)).toContain("waits for its environment");
    expect(m.lines).toEqual([]);
  });

  test.each<[string, (m: Awaited<ReturnType<typeof slept>>) => Promise<unknown>]>([
    ["the key's time over", (m) => m.deps.sleep(END)],
    ["no request", async (m) => m.files.delete(REQUEST_FILE)],
    ["a request of another form", async (m) => m.files.set(REQUEST_FILE, "{}")],
  ])("with %s: the ended sentence at once, and nothing is started", async (_name, spoil) => {
    const m = await slept();
    await spoil(m);
    const before = m.elapsed();

    expect(await statusSentence(m.deps, 100, m.startHold)).toBe(ENDED_SENTENCE);
    expect(m.elapsed()).toBe(before);
    expect(m.lines).toEqual([]);
    expect(m.files.has(REQUEST_FILE)).toBe(false);
    expect(readStatus(m.deps)?.state).toBe("ended");
  });

  test("a program that does not come up is said, and the request goes", async () => {
    const m = await slept();

    expect(await statusSentence(m.deps, 100, () => {})).toBe(NOT_STARTED_SENTENCE);
    expect(m.files.has(REQUEST_FILE)).toBe(false);
  });

  test("a hold that reported and ended between the two looks is not called ended", async () => {
    const m = await slept();
    const { read } = m.deps.files;
    m.deps.files.read = (path) => {
      if (path === HOLDER_FILE) {
        const status = { state: "connected", sentence: "JOINED", until: END, blockedHosts: [] };
        m.files.set(STATUS_FILE, JSON.stringify(status));
        m.files.delete(REQUEST_FILE);
      }
      return read(path);
    };

    expect(await statusSentence(m.deps, 100, m.startHold)).toBe("JOINED");
  });

  test("plain status starts nothing and does not claim that the machine waits", async () => {
    const m = await slept();
    const sentence = await statusSentence(m.deps, 0, m.startHold);

    expect(sentence).toContain("No program on this machine is waiting");
    expect(sentence).toContain("status --wait 100");
    expect(sentence).not.toContain(SECRET_PART);
    expect(m.lines).toEqual([]);
    expect(m.files.has(REQUEST_FILE)).toBe(true);
  });

  test("after the key's time plain status removes the request", async () => {
    const m = await slept();
    await m.deps.sleep(END);

    expect(await statusSentence(m.deps, 0, m.startHold)).toBe(ENDED_SENTENCE);
    expect(m.files.has(REQUEST_FILE)).toBe(false);
  });

  test("a join that shows the hosts allowed removes the request too", async () => {
    const m = await slept();
    clearWaiting(m.deps);
    expect(m.files.has(REQUEST_FILE)).toBe(false);
  });

  test("the ended sentence says what to do", () => {
    expect(ENDED_SENTENCE).toContain("session_tailnet_key, call it once more now");
    expect(ENDED_SENTENCE).toContain("connect-claude.ts resume");
  });
});

describe("the process", () => {
  test.each([
    ["not JSON", "hello"],
    ["a wrong key", JSON.stringify({ ...REQUEST, key: `tskey-api-${SECRET_PART}` })],
    ["no known host", JSON.stringify({ ...REQUEST, hosts: ["192.0.2.7"] })],
  ])("a request that is %s is no request", (_name, line) => {
    expect(readHoldRequest(line)).toBeNull();
  });

  test("the request goes to the program over stdin", async () => {
    const script = `process.exit((await Bun.stdin.text()) === "a line\\n" ? 0 : 3)`;
    const child = await spawnHold("a line", {}, [process.execPath, "-e", script]);
    expect(await child.exited).toBe(0);
  });

  test("hold with a wrong request ends with 1 and repeats nothing of it", async () => {
    const child = Bun.spawn([process.execPath, SCRIPT, "hold"], {
      stdin: new Blob([`{"key":"${KEY}"}\n`]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    const output = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited).toBe(1);
    expect(output.join("")).not.toContain(SECRET_PART);
  });
});
