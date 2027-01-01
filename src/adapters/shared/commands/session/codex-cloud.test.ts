import { describe, expect, test } from "bun:test";
import {
  runCodexCloudTurn,
  type CodexCommand,
  type CodexCloudRequest,
  type CodexProcess,
} from "./codex-cloud";

const THREAD = "11111111-1111-4111-8111-111111111111";
const OTHER_THREAD = "22222222-2222-4222-8222-222222222222";
const BRIEF = "private brief\nwith a second line; --model other";
const SECRET = "raw-provider-text";
const UNCONFIRMED = "interrupted_unconfirmed";

const start: CodexCloudRequest = {
  kind: "start",
  launchId: "launch-a",
  environmentId: "env_saved_1",
  brief: BRIEF,
};
const resume: CodexCloudRequest = {
  kind: "resume",
  launchId: "launch-b",
  conversationId: THREAD,
  brief: BRIEF,
};

const jsonl = (...events: object[]) => events.map((e) => `${JSON.stringify(e)}\n`).join("");
const turn = (threadId: string) =>
  jsonl(
    { type: "thread.started", thread_id: threadId },
    { type: "turn.started" },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }
  );

async function* chunks(...texts: string[]) {
  for (const text of texts) yield new TextEncoder().encode(text);
}

function fakeDeps(makeProcess: () => CodexProcess) {
  const commands: CodexCommand[] = [];
  let tick = 0;
  return {
    commands,
    deps: {
      spawn: (command: CodexCommand) => {
        commands.push(command);
        return makeProcess();
      },
      now: () => ++tick,
    },
  };
}

const exiting =
  (exitCode: number, ...texts: string[]) =>
  (): CodexProcess => ({ stdout: chunks(...texts), exited: Promise.resolve(exitCode) });

describe("runCodexCloudTurn", () => {
  test("starts with the saved environment and passes the brief on standard input", async () => {
    const { commands, deps } = fakeDeps(exiting(0, turn(THREAD)));

    const result = await runCodexCloudTurn(start, deps);

    expect(commands).toEqual([
      {
        program: "codex",
        args: ["exec", "--cloud", "--env", "env_saved_1", "--json", "-"],
        stdin: BRIEF,
      },
    ]);
    expect(result).toEqual({
      launchId: "launch-a",
      outcome: "completed",
      conversationId: THREAD,
      turnStarted: true,
      exitCode: 0,
      usage: { inputTokens: 1, outputTokens: 1 },
      issues: [],
      requestedAtMs: 1,
      startedAtMs: 2,
      endedAtMs: 3,
      notificationFailed: false,
    });
  });

  test("resumes the exact conversation without choosing a model or the latest one", async () => {
    const optionBrief = "--env other\nsecond line";
    const { commands, deps } = fakeDeps(exiting(0, turn(THREAD)));

    const result = await runCodexCloudTurn({ ...resume, brief: optionBrief }, deps);

    expect(commands).toEqual([
      {
        program: "codex",
        args: ["exec", "--cloud", "--json", "resume", THREAD, "-"],
        stdin: optionBrief,
      },
    ]);
    expect(result.outcome).toBe("completed");
    expect(JSON.stringify(result)).not.toContain(optionBrief);
  });

  test("does not count a different thread on resume", async () => {
    const { deps } = fakeDeps(exiting(0, turn(OTHER_THREAD)));
    const seen: string[] = [];

    const result = await runCodexCloudTurn(resume, deps, {
      onConversation: ({ conversationId }) => {
        seen.push(conversationId);
      },
    });

    expect(result.outcome).toBe(UNCONFIRMED);
    expect(result.issues).toContain("thread_mismatch");
    expect(seen).toEqual([]);
  });

  test.each<[string, CodexCloudRequest]>([
    ["a resume of latest", { ...resume, conversationId: "latest" }],
    ["a resume flag as the id", { ...resume, conversationId: "--last" }],
    ["an environment that looks like a flag", { ...start, environmentId: "--model" }],
    ["a blank environment", { ...start, environmentId: " " }],
    ["a NUL in an environment", { ...start, environmentId: "bad\0id" }],
    ["a control sequence in an environment", { ...start, environmentId: "env_\u001b[2J" }],
    ["a blank brief", { ...start, brief: "  \n" }],
    ["a blank launch id", { ...start, launchId: "" }],
  ])("does not submit %s", async (_name, request) => {
    const { commands, deps } = fakeDeps(exiting(0, turn(THREAD)));

    const result = await runCodexCloudTurn(request, deps);

    expect(commands).toEqual([]);
    expect(result.outcome).toBe("not_submitted");
    expect(result.issues).toEqual(["invalid_input"]);
  });

  test("reports a process that never started as not submitted, without the error", async () => {
    const { commands, deps } = fakeDeps(() => {
      throw new Error(`${SECRET} ${BRIEF}`);
    });

    const result = await runCodexCloudTurn(start, deps);

    expect(commands).toHaveLength(1);
    expect(result.outcome).toBe("not_submitted");
    expect(result.issues).toEqual(["launch_failed"]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(BRIEF);
  });

  test("submits once when the provider rejects", async () => {
    const { commands, deps } = fakeDeps(exiting(1, jsonl({ type: "error", message: SECRET })));

    const result = await runCodexCloudTurn(start, deps);

    expect(commands).toHaveLength(1);
    expect(result.outcome).toBe("provider_rejected");
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(BRIEF);
  });

  test.each<[string, () => CodexProcess]>([
    [
      "a broken output stream without waiting for exit",
      () => ({
        stdout: (async function* () {
          yield new TextEncoder().encode(turn(THREAD));
          throw new Error(SECRET);
        })(),
        exited: new Promise(() => {}),
      }),
    ],
    [
      "an unreadable exit status",
      () => ({ stdout: chunks(turn(THREAD)), exited: Promise.reject(new Error(SECRET)) }),
    ],
  ])("reports %s as unconfirmed and keeps the identity", async (_name, makeProcess) => {
    const { commands, deps } = fakeDeps(makeProcess);

    const result = await runCodexCloudTurn(start, deps);

    expect(commands).toHaveLength(1);
    expect(result.outcome).toBe(UNCONFIRMED);
    expect(result.conversationId).toBe(THREAD);
    expect(result.exitCode).toBeNull();
    expect(result.issues).toEqual(["stream_interrupted"]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(BRIEF);
  });

  test("tells the caller the identity while the process is still running", async () => {
    const identity = Promise.withResolvers<{ launchId: string; conversationId: string }>();
    const release = Promise.withResolvers<void>();
    const { deps } = fakeDeps(() => ({
      stdout: (async function* () {
        yield* chunks(jsonl({ type: "thread.started", thread_id: THREAD }));
        await release.promise;
      })(),
      exited: Promise.resolve(1),
    }));

    const running = runCodexCloudTurn(start, deps, { onConversation: identity.resolve });

    expect(await identity.promise).toEqual({ launchId: "launch-a", conversationId: THREAD });
    release.resolve();
    expect((await running).outcome).toBe(UNCONFIRMED);
  });

  test("attributes delayed results to their own launch on a shared conversation", async () => {
    const releaseA = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    const active = Promise.withResolvers<void>();
    const submitted = (release: Promise<void>) =>
      fakeDeps(() => ({
        stdout: (async function* () {
          yield* chunks(
            jsonl({ type: "thread.started", thread_id: THREAD }, { type: "turn.started" })
          );
          await release;
          yield* chunks(
            jsonl({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })
          );
        })(),
        exited: Promise.resolve(0),
      }));
    const a = submitted(releaseA.promise);
    const b = submitted(releaseB.promise);
    const first = runCodexCloudTurn({ ...resume, launchId: "older" }, a.deps);
    const finished: string[] = [];
    const second = runCodexCloudTurn(resume, b.deps, {
      onStarted: () => active.resolve(),
    }).then((result) => {
      finished.push(result.launchId);
      return result;
    });
    await active.promise;
    releaseA.resolve();
    expect(await first).toMatchObject({
      launchId: "older",
      conversationId: THREAD,
      outcome: "completed",
    });
    expect(finished).toEqual([]);
    releaseB.resolve();
    expect(await second).toMatchObject({
      launchId: resume.launchId,
      conversationId: THREAD,
      outcome: "completed",
    });
    expect(finished).toEqual([resume.launchId]);
    expect(a.commands).toHaveLength(1);
    expect(b.commands).toHaveLength(1);
  });

  test("keeps the observed start and end independent of delayed persistence", async () => {
    const identity = Promise.withResolvers<void>();
    const early: object[] = [];
    const events: object[] = [];
    let clock = 10;
    const { deps } = fakeDeps(() => ({
      stdout: (async function* () {
        clock = 20;
        yield* chunks(
          jsonl(
            { type: "thread.started", thread_id: THREAD },
            { type: "turn.started", turn_id: "turn-7" }
          )
        );
        early.push(...events);
        identity.resolve();
        clock = 30;
        yield* chunks(
          jsonl({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 1 } })
        );
      })(),
      exited: Promise.resolve(0),
    }));
    const running = runCodexCloudTurn(
      start,
      { ...deps, now: () => clock },
      {
        onConversation: async (event) => {
          await identity.promise;
          events.push(event);
        },
        onStarted: (event) => {
          events.push(event);
        },
      }
    );
    const result = await running;
    expect(early).toEqual([]);
    expect(events).toEqual([
      { launchId: start.launchId, conversationId: THREAD },
      { launchId: start.launchId, startedAtMs: 20, providerTurnId: "turn-7" },
    ]);
    expect(result).toMatchObject({
      requestedAtMs: 10,
      startedAtMs: 20,
      endedAtMs: 30,
      providerTurnId: "turn-7",
    });
  });

  test("keeps overlapping invocations apart", async () => {
    const release = Promise.withResolvers<void>();
    const first = fakeDeps(() => ({
      stdout: (async function* () {
        await release.promise;
        yield* chunks(turn(THREAD));
      })(),
      exited: Promise.resolve(0),
    }));
    const second = fakeDeps(exiting(0, turn(OTHER_THREAD)));
    const seen: string[] = [];
    const observer = {
      onConversation: (e: { launchId: string; conversationId: string }) => {
        seen.push(`${e.launchId}:${e.conversationId}`);
      },
    };

    const firstRun = runCodexCloudTurn(start, first.deps, observer);
    const secondResult = await runCodexCloudTurn(
      { ...start, launchId: "launch-c" },
      second.deps,
      observer
    );
    release.resolve();
    const firstResult = await firstRun;

    expect(firstResult.conversationId).toBe(THREAD);
    expect(secondResult.conversationId).toBe(OTHER_THREAD);
    expect(seen).toEqual([`launch-c:${OTHER_THREAD}`, `launch-a:${THREAD}`]);
  });

  test.each<[string, () => void | Promise<void>]>([
    [
      "throws",
      () => {
        throw new Error(SECRET);
      },
    ],
    ["rejects", () => Promise.reject(new Error(SECRET))],
  ])("reports a caller notification that %s", async (_name, fail) => {
    const { deps } = fakeDeps(exiting(0, turn(THREAD)));
    const started: string[] = [];

    const onStartedResult = await runCodexCloudTurn(start, deps, { onStarted: fail });
    const onConversationResult = await runCodexCloudTurn(start, deps, {
      onConversation: fail,
      onStarted: ({ launchId }) => {
        started.push(launchId);
      },
    });

    expect(onStartedResult.outcome).toBe("completed");
    expect(onStartedResult.notificationFailed).toBe(true);
    expect(JSON.stringify(onStartedResult)).not.toContain(SECRET);
    expect(onConversationResult.outcome).toBe("completed");
    expect(onConversationResult.conversationId).toBe(THREAD);
    expect(onConversationResult.notificationFailed).toBe(true);
    expect(started).toEqual([start.launchId]);
    expect(JSON.stringify(onConversationResult)).not.toContain(SECRET);
  });
});
