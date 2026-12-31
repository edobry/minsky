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
import { bootstrapCloudMachine, type CloudBootstrapDeps } from "./session-start";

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
    writeFileSync(preloadFile, preload);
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
// The spec's words. A change here is a change of what every cloud worker is told.
const CALL_THE_TOOL =
  "When this machine started, it was not connected to live Minsky. Before you work on the " +
  "request (in plan mode: once the plan is approved), call the Minsky connector's tool `session_tailnet_key` once, with `cloudSession` " +
  `set to \`${MACHINE_ID}\` (if it is not loaded, look for it among your tools by that name). ` +
  "Its answer says whether the machine is connected; on a fresh machine it can take a few " +
  "minutes. If there is no such tool, or it fails, go on without it and try no other way. " +
  "Minsky may also have connected this machine meanwhile: then " +
  '`curl -s --proxy http://127.0.0.1:1055 "$MINSKY_CLOUD_COCKPIT_URL/api/health"` answers.';

/** A prepared cloud machine whose Tailnet step ends with `status`. */
function preparedMachine(status: TailnetResult["status"], env: Record<string, string>) {
  const deps: CloudBootstrapDeps = {
    exists: () => true,
    exec: () => ({ exitCode: 0, stdout: "", stderr: "" }),
    joinTailnet: async () => ({ status, steps: [], message: "TAILNET" }),
    env,
  };
  return deps;
}

describe("a cloud machine without a Tailnet key", () => {
  test("is told to call the key tool, with its own id, with or without the Cockpit's address", async () => {
    const addresses: Record<string, string>[] = [
      {},
      { MINSKY_CLOUD_COCKPIT_URL: "https://cockpit.example.invalid" },
    ];
    for (const address of addresses) {
      const env = { CLAUDE_CODE_REMOTE_SESSION_ID: MACHINE_ID, ...address };
      expect(await bootstrapCloudMachine(preparedMachine("no-key", env))).toBe(CALL_THE_TOOL);
    }
  });

  test("gets the join's own words where it does not know its id", async () => {
    expect(await bootstrapCloudMachine(preparedMachine("no-key", {}))).toBe("TAILNET");
  });

  test("is not told when the join had a key, or another join is under way", async () => {
    const env = { CLAUDE_CODE_REMOTE_SESSION_ID: MACHINE_ID };
    for (const status of ["ready", "failed", "joining"] as const) {
      expect(await bootstrapCloudMachine(preparedMachine(status, env))).toBe("TAILNET");
    }
  });

  test(
    "is told by the real hook, which starts nothing in the background",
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
      expect(contextOf(run.out)).toContain(CALL_THE_TOOL);
      await Bun.sleep(500);
      expect(existsSync(started)).toBe(false);
    },
    TEST_LIMIT_MS
  );
});
