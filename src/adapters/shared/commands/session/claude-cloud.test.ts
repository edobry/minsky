import { describe, expect, test } from "bun:test";
import {
  runClaudeCloudRequest,
  type ClaudeCloudRequest,
  type ClaudeCommand,
  type ClaudeProcess,
} from "./claude-cloud";

const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const BRIEF = "private brief\nwith a second line; --model other $(id)";
const PROVIDER_TEXT = "raw-provider-text";
const DIRECTORY = "/controller/project";

const start: ClaudeCloudRequest = {
  kind: "start",
  launchId: "launch-a",
  directory: DIRECTORY,
  brief: BRIEF,
};
const followUp: ClaudeCloudRequest = {
  kind: "follow-up",
  launchId: "launch-b",
  directory: DIRECTORY,
  sessionId: SESSION,
  brief: BRIEF,
};
const CREATED =
  `Created cloud session: ${PROVIDER_TEXT}\r\n` +
  `View: https://claude.ai/code/${SESSION}?from=cli&m=0\r\n` +
  `Resume with: claude --teleport ${SESSION}\r\n`;
const ACCEPTED = JSON.stringify({
  ok: true,
  session_id: SESSION,
  url: `https://claude.ai/code/${SESSION}?from=${PROVIDER_TEXT}`,
});

async function* chunks(...texts: string[]) {
  for (const text of texts) yield new TextEncoder().encode(text);
}
async function* broken(...texts: string[]) {
  yield* chunks(...texts);
  throw new Error(PROVIDER_TEXT);
}

const exiting =
  (exitCode: number | null, ...texts: string[]) =>
  (): ClaudeProcess => ({ output: chunks(...texts), exited: Promise.resolve(exitCode) });

function fakeDeps(makeProcess: () => ClaudeProcess) {
  const commands: ClaudeCommand[] = [];
  let tick = 0;
  const spawn = (command: ClaudeCommand) => {
    commands.push(command);
    return makeProcess();
  };
  return { commands, deps: { spawn, now: () => ++tick } };
}

describe("runClaudeCloudRequest", () => {
  test("starts in a terminal, in the given directory, with the brief as one argument", async () => {
    const { commands, deps } = fakeDeps(exiting(0, CREATED));
    const sessions: unknown[] = [];

    const result = await runClaudeCloudRequest(start, deps, {
      onSession: (event) => void sessions.push(event),
    });

    expect(commands).toEqual([
      {
        program: "claude",
        args: ["--cloud", BRIEF],
        directory: DIRECTORY,
        terminal: true,
        stdin: null,
      },
    ]);
    expect(result).toEqual({
      launchId: "launch-a",
      outcome: "created",
      sessionId: SESSION,
      url: `https://claude.ai/code/${SESSION}`,
      exitCode: 0,
      issues: [],
      requestedAtMs: 1,
      endedAtMs: 2,
      notificationFailed: false,
    });
    expect(sessions).toEqual([{ launchId: "launch-a", sessionId: SESSION }]);
  });

  test("starts in a named environment through settings for this call only", async () => {
    const { commands, deps } = fakeDeps(exiting(0, CREATED));
    const result = await runClaudeCloudRequest({ ...start, environmentId: "env_015Nq" }, deps);
    expect(commands.map(({ args }) => args)).toEqual([
      ["--settings", '{"remote":{"defaultEnvironmentId":"env_015Nq"}}', "--cloud", BRIEF],
    ]);
    expect(result.outcome).toBe("created");
  });

  test("gives a new session the name it was asked for", async () => {
    const { commands, deps } = fakeDeps(exiting(0, CREATED));
    const result = await runClaudeCloudRequest({ ...start, name: "Invented name" }, deps);
    expect(commands.map(({ args }) => args)).toEqual([
      ["--name", "Invented name", "--cloud", BRIEF],
    ]);
    expect(result.outcome).toBe("created");
  });

  test("sends a follow-up to the saved session on standard input", async () => {
    const { commands, deps } = fakeDeps(exiting(0, ACCEPTED.slice(0, 9), ACCEPTED.slice(9)));

    const result = await runClaudeCloudRequest(followUp, deps);

    expect(commands).toEqual([
      {
        program: "claude",
        args: ["-p", "--cloud", SESSION, "--output-format", "json"],
        directory: DIRECTORY,
        terminal: false,
        stdin: BRIEF,
      },
    ]);
    expect(result).toMatchObject({ launchId: "launch-b", outcome: "accepted", sessionId: SESSION });
  });

  test("a follow-up reply that ends inside a character is unconfirmed", async () => {
    const cut = new Uint8Array([...new TextEncoder().encode(ACCEPTED), 0xc3]);
    const { deps } = fakeDeps(() => ({
      output: (async function* () {
        yield cut;
      })(),
      exited: Promise.resolve(0),
    }));
    expect(await runClaudeCloudRequest(followUp, deps)).toMatchObject({
      outcome: "unconfirmed",
      issues: ["malformed_reply"],
    });
  });

  test("reports the session before the program ends", async () => {
    let end: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => (end = resolve));
    const { deps } = fakeDeps(() => ({ output: chunks(CREATED), exited }));

    const seen = await new Promise<string>((resolve) => {
      void runClaudeCloudRequest(start, deps, { onSession: (e) => resolve(e.sessionId) });
    });

    expect(seen).toBe(SESSION);
    end(0);
  });

  test.each<[string, ClaudeCloudRequest]>([
    ["an empty brief", { ...start, brief: " \n" }],
    ["a brief that could be read as an option", { ...start, brief: "--teleport" }],
    ["a brief that would attach to a session", { ...start, brief: ` ${SESSION}\n` }],
    ["a brief that would attach to an alternative id", { ...start, brief: "cse_01Hh2QNWtH5Z" }],
    [
      "a brief that is only a session link",
      { ...start, brief: `https://claude.ai/code/${SESSION}` },
    ],
    ["a brief with a null byte", { ...start, brief: "a\0b" }],
    ["a brief that is too long", { ...start, brief: "é".repeat(50_001) }],
    ["a self-hosted environment", { ...start, environmentId: "ccpool_015Nq" }],
    ["an environment that is no id", { ...start, environmentId: 'env_1"}' }],
    ["a blank launch id", { ...start, launchId: " " }],
    ["an empty name", { ...start, name: "" }],
    ["a blank name", { ...start, name: "  " }],
    ["a name that could be read as an option", { ...start, name: "--teleport" }],
    ["a name with a line break", { ...start, name: "two\nlines" }],
    ["a name with a null byte", { ...start, name: "a\0b" }],
    ["a name with an escape", { ...start, name: "a\u001b[2J" }],
    ["a relative directory", { ...start, directory: "project" }],
    ["a follow-up without text", { ...followUp, brief: "" }],
    [
      "a follow-up to a Codex conversation",
      { ...followUp, sessionId: "11111111-1111-4111-8111-111111111111" },
    ],
    ["a follow-up to an option", { ...followUp, sessionId: "--continue" }],
  ])("starts no process for %s", async (_name, request) => {
    const { commands, deps } = fakeDeps(exiting(0, CREATED));
    const result = await runClaudeCloudRequest(request, deps);
    expect(commands).toEqual([]);
    expect(result).toMatchObject({ outcome: "not_submitted", issues: ["invalid_input"] });
  });

  test("a brief that only mentions a session still starts one", async () => {
    const { commands, deps } = fakeDeps(exiting(0, CREATED));
    await runClaudeCloudRequest({ ...start, brief: `Continue the work of ${SESSION}` }, deps);
    expect(commands).toHaveLength(1);
  });

  test("a program that cannot start submitted nothing", async () => {
    const { deps } = fakeDeps(() => {
      throw new Error(BRIEF);
    });
    const result = await runClaudeCloudRequest(start, deps);
    expect(result).toMatchObject({ outcome: "not_submitted", issues: ["launch_failed"] });
  });

  test.each<[string, ClaudeCloudRequest, () => ClaudeProcess]>([
    ["a start", start, () => ({ output: broken(CREATED), exited: new Promise(() => {}) })],
    ["a follow-up", followUp, () => ({ output: broken(ACCEPTED), exited: new Promise(() => {}) })],
    [
      "a lost exit",
      start,
      () => ({ output: chunks(CREATED), exited: Promise.reject(new Error("x")) }),
    ],
  ])("keeps the session and sends once when the reply to %s is lost", async (_n, request, make) => {
    const { commands, deps } = fakeDeps(make);
    const result = await runClaudeCloudRequest(request, deps);
    expect(commands).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: "unconfirmed",
      sessionId: SESSION,
      issues: ["stream_interrupted"],
    });
  });

  test("a failed notification is flagged and does not change the outcome", async () => {
    const { deps } = fakeDeps(exiting(0, CREATED));
    const result = await runClaudeCloudRequest(start, deps, {
      onSession: async () => {
        throw new Error(PROVIDER_TEXT);
      },
    });
    expect(result).toMatchObject({ outcome: "created", notificationFailed: true });
  });

  test("no result repeats the brief or the program's text", async () => {
    const results = await Promise.all([
      runClaudeCloudRequest(start, fakeDeps(exiting(0, CREATED)).deps),
      runClaudeCloudRequest(start, fakeDeps(exiting(1, `Error: ${PROVIDER_TEXT}\n`)).deps),
      runClaudeCloudRequest(followUp, fakeDeps(exiting(0, ACCEPTED)).deps),
      runClaudeCloudRequest(followUp, fakeDeps(exiting(1, PROVIDER_TEXT)).deps),
    ]);
    const text = JSON.stringify(results);
    expect(text).not.toContain("private brief");
    expect(text).not.toContain(PROVIDER_TEXT);
  });
});
