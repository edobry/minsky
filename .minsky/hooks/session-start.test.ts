/* eslint-disable custom/no-real-fs-in-tests -- runs the real start hook as a program, on a made-up machine in a fresh temporary folder that is removed after each test */
/**
 * The start hook as Claude Code runs it: a program that must end, whatever is still open in it.
 *
 * No result here depends on how fast the machine is. A program that has something open for ever
 * either ends by itself or never does. `GIVE_UP_MS` only says when to stop waiting for "never".
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultStartTimeOf } from "../../packages/domain/src/conversation-run-state/claude-code-session-roster";
import type { TailnetResult } from "../../scripts/cloud-workspace/claude-tailnet";
import { GENERATED_FILES_CURRENT } from "../../src/hooks/compile-after-move";
import { clockShiftSource } from "../../tests/clock-shift";
import {
  bootstrapCloudMachine,
  CLOUD_BUN,
  recordConversationMapping,
  type CloudBootstrapDeps,
} from "./session-start";
import { resolveHarness } from "../../packages/shared/src/conversation-pid-map";
import type { ExecResult } from "./types";

const HOOK = join(import.meta.dir, "session-start.ts");
const GIVE_UP_MS = 60_000;
const TEST_LIMIT_MS = GIVE_UP_MS + 30_000;
const CHAT = "11111111-2222-3333-4444-555555555555";
const TYPED = "Paint the shed green.";
const LOOKUP_HANGS = "the lookup hangs now";

/** Something that stays open for ever, as an abandoned connection may. */
const KEEP_OPEN = "setInterval(() => {}, 1_000_000);";

/**
 * The database lookup never settles and holds the process. The lookup's own five-second limit is
 * up at the moment the lookup hangs, not five seconds after the start.
 */
const LOOKUP_NEVER_SETTLES = `
  import { plugin } from "bun";
  const realSetTimeout = globalThis.setTimeout;
  const waiting = [];
  globalThis.setTimeout = (run, ms, ...rest) =>
    ms === 5000 ? (waiting.push(run), undefined) : realSetTimeout(run, ms, ...rest);
  globalThis.__lookupHangs = () => {
    console.error(${JSON.stringify(LOOKUP_HANGS)});
    ${KEEP_OPEN}
    for (const run of waiting.splice(0)) run();
    return new Promise(() => {});
  };
  plugin({
    name: "a database that never answers",
    setup(build) {
      build.onLoad({ filter: /persistence\\/factory\\.ts$/ }, () => ({
        loader: "ts",
        contents: "export const resolvePersistenceProviderOrError = () => globalThis.__lookupHangs();",
      }));
    },
  });
`;

const cleanUp: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanUp.splice(0).reverse()) undo();
});

function madeUpMachine() {
  const home = mkdtempSync(join(tmpdir(), "session-start-hook-"));
  cleanUp.push(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const project = join(home, "project");
  const claude = join(home, ".claude");
  const chats = join(claude, "projects", "-made-up");
  for (const dir of [
    bin,
    chats,
    join(claude, "sessions"),
    join(project, "node_modules", "winston"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const program = (path: string, text: string) => {
    writeFileSync(path, `#!/bin/sh\n${text}\n`);
    chmodSync(path, 0o755);
  };
  program(join(bin, "gitleaks"), "exit 0"); // installed already, so nothing is downloaded
  // The right version, and an install that finds everything current. It runs nothing.
  program(join(bin, "bun"), `echo "${CLOUD_BUN.version}"; echo "${GENERATED_FILES_CURRENT}" >&2`);

  const chatFile = join(chats, `${CHAT}.jsonl`);
  writeFileSync(
    chatFile,
    `${JSON.stringify({
      type: "user",
      uuid: "u1",
      timestamp: "2026-01-05T09:00:00.000Z",
      origin: { kind: "human" },
      message: { role: "user", content: TYPED },
    })}\n`
  );
  // This test's own process stands for the running chat, so the chat has a name to look up.
  // The list of running chats counts it only with the time the process really started.
  const startedAt = defaultStartTimeOf(process.pid);
  writeFileSync(
    join(claude, "sessions", `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: CHAT,
      name: "shed",
      procStart: "as Claude Code wrote it",
      startedAt,
      updatedAt: Date.now(),
    })
  );

  const start = async (source: string, preload: string, more: Record<string, string> = {}) => {
    const preloadFile = join(home, "preload.ts");
    // The hook compares the start time written above with its own clock.
    writeFileSync(preloadFile, clockShiftSource() + preload);
    const child = Bun.spawn([process.execPath, "--preload", preloadFile, HOOK], {
      cwd: project,
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: home,
        XDG_STATE_HOME: join(home, "state"),
        MINSKY_STATE_DIR: join(home, "state", "minsky"),
        CLAUDE_CONFIG_DIR: claude,
        CLAUDE_PROJECT_DIR: project,
        ...more,
      },
      stdin: new Blob([JSON.stringify({ session_id: CHAT, source, transcript_path: chatFile })]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const giveUp = setTimeout(() => child.kill("SIGKILL"), GIVE_UP_MS);
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(giveUp);
    return { out, err, code, ended: child.signalCode === null };
  };
  return { home, project, program, start };
}

const contextOf = (out: string): string =>
  out === ""
    ? ""
    : (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
        .additionalContext;

describe("the start hook ends", () => {
  test(
    "after a local compaction whose database lookup never settles, with its text",
    async () => {
      const run = await madeUpMachine().start("compact", LOOKUP_NEVER_SETTLES);
      expect(run.err).toContain(LOOKUP_HANGS); // else this test would show nothing
      expect(contextOf(run.out)).toContain(TYPED);
      expect(run.ended).toBe(true);
      expect(run.code).toBe(0);
    },
    TEST_LIMIT_MS
  );

  test(
    "after a local start without a text",
    async () => {
      const run = await madeUpMachine().start("startup", KEEP_OPEN);
      expect(run.out).toBe("");
      expect(run.ended).toBe(true);
      expect(run.code).toBe(0);
    },
    TEST_LIMIT_MS
  );

  test(
    "after a cloud start, and the daemon it started goes on",
    async () => {
      const machine = madeUpMachine();
      const state = join(machine.home, ".cache", "minsky-cloud-tailnet");
      mkdirSync(join(state, "bin"), { recursive: true });
      const pidFile = join(machine.home, "daemon.pid");
      machine.program(
        join(state, "bin", "tailscaled"),
        `echo $$ > ${pidFile}.new && mv ${pidFile}.new ${pidFile}\nexec sleep 600`
      );
      machine.program(
        join(state, "bin", "tailscale"),
        `case "$*" in *status*) test -f ${pidFile} && echo '{"BackendState":"NeedsLogin"}';; esac`
      );
      // A Mac has no \`setsid\`; there a stand-in starts the daemon without its own session.
      if (Bun.which("setsid") === null) {
        machine.program(join(machine.home, "bin", "setsid"), 'exec "$@"');
      }

      const run = await machine.start("startup", KEEP_OPEN, {
        CLAUDE_CODE_REMOTE: "true",
        TS_AUTHKEY: "tskey-auth-invented-for-this-test",
      });
      expect(existsSync(pidFile)).toBe(true);
      const daemon = Number(readFileSync(pidFile, "utf8"));
      cleanUp.push(() => process.kill(daemon, "SIGKILL"));

      expect(contextOf(run.out)).toContain("This machine is on the Tailnet");
      expect(run.ended).toBe(true);
      expect(run.code).toBe(0);
      expect(process.kill(daemon, 0)).toBe(true); // throws when there is no such process
    },
    TEST_LIMIT_MS
  );

  test(
    "after a cloud start in a folder that is not there, and keeps the compaction text",
    async () => {
      const machine = madeUpMachine();
      const run = await machine.start("compact", LOOKUP_NEVER_SETTLES, {
        CLAUDE_CODE_REMOTE: "true",
        CLAUDE_PROJECT_DIR: join(machine.home, "missing"),
      });
      expect(run.ended).toBe(true);
      expect(run.code).toBe(0);
      expect(contextOf(run.out)).toContain(TYPED);
      expect(contextOf(run.out)).toContain("could not be prepared");
    },
    TEST_LIMIT_MS
  );
});

const MACHINE_ID = "cse_invented01";
/** A prepared cloud machine whose Tailnet step ends with `status`. */
function preparedMachine(status: TailnetResult["status"], env: Record<string, string>) {
  const deps: CloudBootstrapDeps = {
    exec: (command) => ({
      exitCode: 0,
      stdout: command.join(" ") === "bun --version" ? CLOUD_BUN.version : "",
      stderr: command.join(" ") === "bun install" ? GENERATED_FILES_CURRENT : "",
    }),
    joinTailnet: async () => ({ status, steps: [], message: "TAILNET" }),
    env,
  };
  return deps;
}

// mt#7045: the start hook no longer asks for a key (before: it gave the request to call
// `session_tailnet_key`). Its text may not reach Claude at a wake, so only the hook for
// messages asks (`cloud-reconnect.ts`).
describe("a cloud machine without a Tailnet key", () => {
  test("hears nothing about the connection at the start, with or without the Cockpit's address", async () => {
    const addresses: Record<string, string>[] = [
      {},
      { MINSKY_CLOUD_COCKPIT_URL: "https://cockpit.example.invalid" },
    ];
    for (const address of addresses) {
      const env = { CLAUDE_CODE_REMOTE_SESSION_ID: MACHINE_ID, ...address };
      expect(await bootstrapCloudMachine(preparedMachine("no-key", env))).toBe("");
    }
  });

  test("gets the join's own words where it does not know its id", async () => {
    expect(await bootstrapCloudMachine(preparedMachine("no-key", {}))).toBe("TAILNET");
  });

  test("gets the join's words when it had a key, or another join is under way", async () => {
    const env = { CLAUDE_CODE_REMOTE_SESSION_ID: MACHINE_ID };
    for (const status of ["ready", "failed", "joining"] as const) {
      expect(await bootstrapCloudMachine(preparedMachine(status, env))).toBe("TAILNET");
    }
  });

  test(
    "gets no request from the real hook, which starts nothing in the background",
    async () => {
      const machine = madeUpMachine();
      const started = join(machine.home, "started");
      // Stands for `setsid`: it notes that it was called and starts nothing.
      machine.program(join(machine.home, "bin", "setsid"), `echo "$@" > ${started}`);

      const run = await machine.start("startup", KEEP_OPEN, {
        CLAUDE_CODE_REMOTE: "true",
        CLAUDE_CODE_REMOTE_SESSION_ID: MACHINE_ID,
        MINSKY_CLOUD_COCKPIT_URL: "https://cockpit.example.invalid",
      });

      expect(run.ended).toBe(true);
      expect(run.code).toBe(0);
      expect(contextOf(run.out)).not.toContain("session_tailnet_key");
      expect(contextOf(run.out)).not.toContain("Tailnet");
      await Bun.sleep(500);
      expect(existsSync(started)).toBe(false);
    },
    TEST_LIMIT_MS
  );
});

/** A prepared cloud machine with this Bun. `answers` holds what single commands give instead. */
function machineWithBun(version: string, answers: Record<string, Partial<ExecResult>> = {}) {
  const commands: string[] = [];
  const usual: Record<string, string> = {
    "bun --version": `${version}\n`,
    "which bun": `${PLACE}\n`,
    [`sha256sum ${NEW}/bun.zip`]: `${CLOUD_BUN.sha256}  ${NEW}/bun.zip\n`,
    [`${NEW}/bun --version`]: `${CLOUD_BUN.version}\n`,
  };
  const deps: CloudBootstrapDeps = {
    ...preparedMachine("ready", {}),
    exec: (command) => {
      const line = command.join(" ");
      commands.push(line);
      const answer = Object.entries(answers).find(([start]) => line.startsWith(start))?.[1];
      const stderr = line === "bun install" ? `${GENERATED_FILES_CURRENT}\n` : "";
      return { exitCode: 0, stdout: usual[line] ?? "", stderr, ...answer };
    },
  };
  return { deps, commands };
}

const PLACE = "/root/.bun/bin/bun";
const NEW = `/root/.bun/bin/.bun-${CLOUD_BUN.version}`;

describe("Bun on a cloud machine", () => {
  test("has the version that CI uses", () => {
    const workflow = join(import.meta.dir, "..", "..", ".github", "workflows", "ci.yml");
    const versions = readFileSync(workflow, "utf8").matchAll(/bun-version: "([^"]+)"/g);
    expect([...new Set([...versions].map((match) => match[1]))]).toEqual([CLOUD_BUN.version]);
  });

  test("stays when it is the right one, and nothing is downloaded", async () => {
    const machine = machineWithBun(CLOUD_BUN.version);
    expect(await bootstrapCloudMachine(machine.deps)).toBe("TAILNET");
    expect(machine.commands.filter((line) => /^(curl|mv|rm) /.test(line))).toEqual([]);
  });

  test("is replaced when it is another one, before packages are installed with it", async () => {
    const machine = machineWithBun("1.4.5");
    expect(await bootstrapCloudMachine(machine.deps)).toBe("TAILNET");

    const at = (command: string) => machine.commands.indexOf(command);
    const placed = at(`mv -f ${NEW}/bun ${PLACE}`);
    expect(at(`sha256sum ${NEW}/bun.zip`)).toBeGreaterThan(-1);
    expect(at(`${NEW}/bun --version`)).toBeGreaterThan(at(`sha256sum ${NEW}/bun.zip`));
    expect(placed).toBeGreaterThan(at(`${NEW}/bun --version`));
    expect(at("bun install")).toBeGreaterThan(placed);
    expect(at(`rm -rf ${NEW}`)).toBeGreaterThan(placed);
  });

  test("stays when a step fails, and the worker hears which one", async () => {
    const broken: [string, Partial<ExecResult>, string][] = [
      ["curl", { exitCode: 22, stderr: "secret detail" }, "download, exit code 22"],
      ["curl", { exitCode: 1, timedOut: true }, "download, it reached its time limit"],
      ["sha256sum", { exitCode: 1 }, "checksum, exit code 1"],
      ["sha256sum", { stdout: `${"0".repeat(64)}  bun.zip\n` }, "checksum, unexpected output"],
      ["unzip", { exitCode: 127 }, "unpack, exit code 127"],
      [`${NEW}/bun`, { exitCode: 126 }, "first run, exit code 126"],
      [`${NEW}/bun`, { stdout: "1.4.5\n" }, "first run, unexpected output"],
    ];
    for (const [command, answer, words] of broken) {
      const machine = machineWithBun("1.4.5", { [command]: answer });
      const text = await bootstrapCloudMachine(machine.deps);
      expect(text).toContain(`Bun ${CLOUD_BUN.version} is missing (${words})`);
      expect(text).toContain("TAILNET");
      expect(text).not.toContain("secret detail");
      expect(machine.commands.filter((line) => line.startsWith("mv "))).toEqual([]);
      expect(machine.commands).toContain(`rm -rf ${NEW}`);
    }
  });

  test("is named as missing when the last step fails, which alone touches the old one", async () => {
    const machine = machineWithBun("1.4.5", { "mv -f": { exitCode: 1, stderr: "secret detail" } });
    const text = await bootstrapCloudMachine(machine.deps);
    expect(text).toContain(`Bun ${CLOUD_BUN.version} is missing (install, exit code 1)`);
    expect(text).not.toContain("secret detail");
    expect(machine.commands).toContain(`rm -rf ${NEW}`);
  });

  test("is left alone where its place is unknown", async () => {
    const machine = machineWithBun("1.4.5", { "which bun": { exitCode: 1, stdout: "" } });
    const text = await bootstrapCloudMachine(machine.deps);
    expect(text).toContain(`Bun ${CLOUD_BUN.version} is missing`);
    expect(machine.commands.filter((line) => /^(curl|mv|rm) /.test(line))).toEqual([]);
  });
});

describe("the packages on a cloud machine", () => {
  test("are installed at every start, because a machine may start from an older saved state", async () => {
    const machine = machineWithBun(CLOUD_BUN.version);
    expect(await bootstrapCloudMachine(machine.deps)).toBe("TAILNET");
    expect(machine.commands).toContain("bun install");
  });

  test("leave old generated files behind when their compile fails, and the worker hears of it", async () => {
    // The install itself ends without an error then.
    const failedCompile = { stderr: "Minsky: generating the files compiled from .minsky/ FAILED." };
    const machine = machineWithBun(CLOUD_BUN.version, { "bun install": failedCompile });
    const text = await bootstrapCloudMachine(machine.deps);
    expect(text).toBe("`bun install` left generated files old. Commits may fail.\nTAILNET");
  });

  test("bring the generated files with them that are not in Git", () => {
    const packageFile = readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8");
    const { scripts } = JSON.parse(packageFile) as { scripts: Record<string, string> };
    expect(scripts["prepare"]).toContain("bun run src/hooks/compile-after-move.ts prepare");
  });
});

describe("recordConversationMapping (mt#7161)", () => {
  const CLAUDE_CHAT = "cc49e097-9f80-4d90-9e13-1dc306506773";
  const WORKER_CHAT = "7f85e127-091c-4931-af28-27efe76c2907";

  test("writes nothing when the hook runs under agy/antigravity inside a Claude shell", () => {
    const tree: Record<number, { ppid: number; comm: string }> = {
      10: { ppid: 20, comm: "sh" },
      20: { ppid: 30, comm: "antigravity" },
      30: { ppid: 40, comm: "zsh" },
      40: { ppid: 1, comm: "claude" },
    };
    const writes: Array<{ pid: number; id: string; source?: string }> = [];

    const wrote = recordConversationMapping(
      { session_id: WORKER_CHAT, source: "startup" },
      {
        resolveHarness: () => resolveHarness(10, (pid) => tree[pid] ?? null),
        writeMapping: (pid, id, source) => {
          writes.push({ pid, id, source });
          return true;
        },
      }
    );

    expect(wrote).toBe(false);
    expect(writes).toEqual([]);
  });

  test("still writes the mapping when the nearest harness is Claude Code", () => {
    const tree: Record<number, { ppid: number; comm: string }> = {
      10: { ppid: 40, comm: "sh" },
      40: { ppid: 1, comm: "claude" },
    };
    const writes: Array<{ pid: number; id: string; source?: string }> = [];

    const wrote = recordConversationMapping(
      { session_id: CLAUDE_CHAT, source: "startup" },
      {
        resolveHarness: () => resolveHarness(10, (pid) => tree[pid] ?? null),
        writeMapping: (pid, id, source) => {
          writes.push({ pid, id, source });
          return true;
        },
      }
    );

    expect(wrote).toBe(true);
    expect(writes).toEqual([{ pid: 40, id: CLAUDE_CHAT, source: "startup" }]);
  });
});
