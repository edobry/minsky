import "reflect-metadata";
import { z } from "zod";
import { observeRestrictedWorker, textDigest } from "@minsky/domain/session/worker-receipt";
import { buildAgyInput } from "../../src/adapters/shared/commands/session/worker-handoff";
import { observationFailure, openGeminiHookObserver } from "./gemini-hook-observer";

type Packet = Parameters<typeof buildAgyInput>[0];
type Profile = Omit<ReturnType<typeof openGeminiHookObserver>, "observedVersion">;

interface Request {
  preparationId: string;
  attemptId: string;
  promptDigest: string;
  model: string;
  cwd: string;
}

// The existing supervisor, independent of any prepared data, owns this decision.
// Require current capacity, owner, subscription, argument disclosure and isolation checks.
type Authorize = (request: Readonly<Request>) =>
  | (Request & {
      authorized: boolean;
      publicInput: boolean;
      currentSubscription: boolean;
      toolIsolation: boolean;
      noInheritedContext: boolean;
      timeoutMs: number;
    })
  | undefined;

export interface ReviewHost {
  open(cwd: string): Profile;
  launch(
    profile: Profile,
    args: string[],
    timeoutMs: number
  ): Promise<{ code: number; stdout: string; stderrBytes: number }>;
}

const mac: ReviewHost = {
  open: openGeminiHookObserver,
  async launch({ command, cwd, env }, args, timeout) {
    // The kernel observes the entire blocking interval, including stream drain and child exit.
    const child = Bun.spawnSync([command, ...args], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout,
    });
    return {
      code: child.success ? child.exitCode : -1,
      stdout: new TextDecoder("utf-8", { fatal: true }).decode(child.stdout),
      stderrBytes: child.stderr.byteLength,
    };
  },
};

const id = z.string().min(1);
const init = z
  .object({
    event: z.literal("init"),
    conversation_id: id,
    init: z
      .object({
        model: id,
        cwd: id,
        permission_mode: z.literal("request-review"),
        tools: z.array(z.unknown()),
      })
      .strict(),
  })
  .strict();
const step = z
  .object({
    event: z.literal("step_update"),
    step_update: z
      .object({
        conversation_id: id,
        step_type: z.enum(["user_input", "agent_response"]),
        step_index: z.number().int(),
        state: z.enum(["DONE", "ACTIVE"]),
        text_delta: z.string().optional(),
        usage: z.unknown().optional(),
        duration_seconds: z.number().optional(),
      })
      .strict(),
  })
  .strict();
const final = z
  .object({
    event: z.literal("result"),
    result: z
      .object({
        conversation_id: id,
        status: z.literal("SUCCESS"),
        num_turns: z.literal(1),
        response: z.string().min(1),
        usage: z.unknown().optional(),
        duration_seconds: z.number().optional(),
      })
      .strict(),
  })
  .strict();

function requireMatch(match: boolean): asserts match {
  if (!match) throw new Error("Restricted review evidence differs from the approved request.");
}

// The registered tool list describes capabilities. Only the exact single-answer sequence
// is accepted. No event for a tool attempt (even a refused attempt) can be skipped.
function inspect(stdout: string, request: Request) {
  const lines = stdout.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  requireMatch(lines.length >= 4);
  const stream: unknown[] = lines.map((line) => JSON.parse(line));
  const start = init.parse(stream[0]);
  const launchId = start.conversation_id;
  requireMatch(
    launchId.trim() === launchId &&
      start.init.model === request.model &&
      start.init.cwd === request.cwd
  );
  let answer = "";
  for (let index = 1; index < stream.length - 1; index++) {
    const row = step.parse(stream[index]).step_update;
    const first = index === 1;
    requireMatch(
      row.conversation_id === launchId &&
        row.step_type === (first ? "user_input" : "agent_response") &&
        row.step_index === (first ? 0 : 1) &&
        row.state === (first || index === stream.length - 2 ? "DONE" : "ACTIVE")
    );
    if (first) requireMatch(row.text_delta === undefined);
    else answer += row.text_delta ?? "";
  }
  const end = final.parse(stream.at(-1)).result;
  requireMatch(end.conversation_id === launchId && end.response === answer && !!answer.trim());
  return { launchId, answer };
}

/** Parent-only entry. No command on import, receipt replay, model lookup or automatic retry. */
export async function checkRestrictedGemini(
  input: Packet,
  cwd: string,
  authorize: Authorize,
  host: ReviewHost = mac
) {
  let profile: Profile;
  let packet: Packet;
  let failure: ReturnType<typeof observationFailure> | undefined;
  // Only the observer can supply a discovery failure. No packet, launch or answer
  // error may impersonate a host observation. Keep the first failure during cleanup.
  function observe<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      failure ??= observationFailure(error);
      throw error;
    }
  }
  const check = () => observe(() => profile.check());
  const result = await observeRestrictedWorker({
    open() {
      profile = observe(() => host.open(cwd));
      return { check, close: () => observe(() => profile.close()) };
    },
    readPreparation() {
      packet = structuredClone(input);
      return packet.handoff.prepared;
    },
    async run(attempt) {
      const prepared = packet.handoff.prepared;
      const { args } = buildAgyInput(packet, "public-synthetic");
      requireMatch(
        prepared.preparationId === attempt.preparationId &&
          profile.cwd === cwd &&
          prepared.promptDigest === textDigest(packet.prompt)
      );
      const { model } = prepared.target;
      const request = Object.freeze({
        ...attempt,
        model,
        promptDigest: prepared.promptDigest,
        cwd,
      });
      const grant = authorize(request);
      if (
        grant?.authorized !== true ||
        grant.publicInput !== true ||
        grant.currentSubscription !== true ||
        grant.toolIsolation !== true ||
        grant.noInheritedContext !== true ||
        grant.preparationId !== request.preparationId ||
        grant.attemptId !== request.attemptId ||
        grant.model !== model ||
        grant.cwd !== cwd ||
        grant.promptDigest !== request.promptDigest ||
        !Number.isSafeInteger(grant.timeoutMs) ||
        grant.timeoutMs <= 0
      )
        throw new Error("Missing authorization for this restricted attempt.");

      check();
      const result = await host.launch(profile, args, grant.timeoutMs);
      requireMatch(result.code === 0);
      const { launchId, answer } = inspect(result.stdout, request);
      check();
      const binding = { ...attempt, launchId };
      return {
        launchId,
        answer,
        receipt: {
          prepared,
          attemptId: attempt.attemptId,
          events: [
            {
              ...binding,
              state: "started",
              model,
              promptDigest: request.promptDigest,
              provider: "google",
              client: "antigravity",
              billingRoute: "subscription",
              creditsDisabled: true,
            },
            {
              ...binding,
              state: "completed",
              answerDigest: textDigest(answer),
              normalExit: true,
              tools: [],
              files: 0,
              isolated: grant.toolIsolation,
              inheritedContext: !grant.noInheritedContext,
              hook: "absent",
              streamVerified: true,
            },
          ],
        },
      };
    },
  });
  if (result.state === "rejected" && failure) return { ...result, observationFailure: failure };
  return result;
}
