import { describe, expect, test } from "bun:test";

import { neededHosts } from "../../packages/domain/src/session/cloud/environment-hosts";
import { type CommandResult, TAILSCALE_SHA256, type TailnetDeps } from "./claude-tailnet";
import {
  CHECK_EVERY_MS,
  ENDED_SENTENCE,
  hold,
  HOLD_LIMIT_MS,
  JOIN_ATTEMPTS,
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
const HOSTS = neededHosts([RELAY]).map((needed) => needed.host);
const REQUEST = { key: KEY, suffix: SUFFIX, hosts: HOSTS, cockpitUrl: ADDRESS };
const STATUS_FILE = "/state/wait-status.json";
const SCRIPT = new URL("claude-tailnet-wait.ts", import.meta.url).pathname;

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });

interface MachineOptions {
  /** The proxy refuses the hosts for this many looks. */
  blockedLooks?: number;
  join?: CommandResult;
  silentMinsky?: boolean;
  env?: Record<string, string | undefined>;
}

/** A cloud machine in memory with its files, its daemon and its proxy. */
function machine(options: MachineOptions = {}) {
  const files = new Map<string, string>();
  const everWritten: [string, string][] = [];
  const commands: string[][] = [];
  const childEnvironments: unknown[] = [];
  let looks = 0;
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
        const result = options.join ?? ok();
        running = result.exitCode === 0;
        return result;
      }
      if (line.includes("/api/health")) {
        return options.silentMinsky ? ok() : ok(JSON.stringify({ service: "minsky-cockpit" }));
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
  return {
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

  test("the key is in no argument, child's environment, lasting file or status", async () => {
    const m = machine({ blockedLooks: 2 });
    await hold(m.deps, REQUEST);

    for (const channel of [m.commands, m.childEnvironments, [...m.files]]) {
      expect(JSON.stringify(channel)).not.toContain(SECRET_PART);
    }
    // The join itself writes it to its private file and removes it, as every join does.
    const withKey = m.everWritten.filter(([, text]) => text.includes(SECRET_PART));
    expect(withKey.map(([path]) => path)).toEqual(["/state/join-key"]);
    expect(m.files.has("/state/join-key")).toBe(false);
    expect(m.deps.env["TS_AUTHKEY"]).toBeUndefined();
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

  test("a refused key is tried a few times and then reported", async () => {
    const m = machine({ join: { ...ok(), exitCode: 1, stderr: "invalid key" } });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(JOIN_ATTEMPTS);
    expect(readStatus(m.deps)?.state).toBe("failed");
    expect(readStatus(m.deps)?.sentence).toContain("refused the key");
  });

  test("a machine that joined while Minsky is silent is not joined again", async () => {
    const m = machine({ silentMinsky: true });
    await hold(m.deps, REQUEST);

    expect(m.joins()).toHaveLength(1);
    expect(readStatus(m.deps)?.sentence).toContain("did not answer");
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

  async function recorded(options: MachineOptions = {}, hosts = blocked) {
    const m = machine(options);
    const lines: string[] = [];
    await startWaiting(m.deps, REQUEST, hosts, (line) => void lines.push(line));
    return { ...m, lines };
  }

  test("the program gets the request as one line, and the record has no key", async () => {
    const m = await recorded();
    expect(m.lines).toHaveLength(1);
    expect(readHoldRequest(m.lines[0] ?? "")).toEqual(REQUEST);
    expect(readStatus(m.deps)).toMatchObject({ state: "waiting", blockedHosts: blocked });
    expect(JSON.stringify([...m.files])).not.toContain(SECRET_PART);
  });

  test("the same hosts are proposed once, and other hosts again", async () => {
    const m = await recorded();
    const text = takeProposal(m.deps) ?? "";
    expect(text).toContain(blocked[0] ?? "");
    expect(text).toContain(`MINSKY_CLOUD_COCKPIT_URL=${ADDRESS}`);
    expect(takeProposal(m.deps)).toBeNull();

    await startWaiting(m.deps, REQUEST, [RELAY], () => {});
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

  test("status waits as long as it is told, and no longer", async () => {
    const m = await recorded();
    expect(await statusSentence(m.deps, 100)).toContain("waits for its environment");
    expect(m.elapsed()).toBe(100_000);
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

describe("the process", () => {
  test.each([
    ["not JSON", "hello"],
    ["a wrong key", JSON.stringify({ ...REQUEST, key: `tskey-api-${SECRET_PART}` })],
    ["no known host", JSON.stringify({ ...REQUEST, hosts: ["evil.example"] })],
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
