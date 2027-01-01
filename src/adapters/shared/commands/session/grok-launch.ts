import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { grokPlan } from "@minsky/domain/capacity/grok";
import { ValidationError } from "@minsky/domain/errors";
import { prepareIdentity } from "@minsky/domain/session/worker-receipt";
import { parseWorkerModels, type WorkerTarget } from "@minsky/domain/session/worker-preparation";
import { localGrokInvocation, readGrokQuery } from "../grok-usage";
import type { preparedWorker } from "./worker-handoff";

/** Headless Grok reads a single assignment from an open descriptor, never the shell. */
export function grokLaunch(target: WorkerTarget, readOnly: boolean) {
  return {
    tool: "grok" as const,
    input: "prompt-file" as const,
    cwd: "workspace" as const,
    args: [
      "--model",
      target.model,
      ...(target.reasoningEffort ? ["--reasoning-effort", target.reasoningEffort] : []),
      "--output-format",
      "stream-json",
      "--permission-mode",
      "dontAsk",
      "--sandbox",
      readOnly ? "read-only" : "workspace",
      "--allow",
      "Read",
      "--allow",
      "Grep",
      "--allow",
      "MCPTool(minsky__*)",
      ...(readOnly ? ["--deny", "Edit", "--deny", "Bash"] : ["--allow", "Edit", "--allow", "Bash"]),
      "--no-memory",
      "--no-subagents",
      "--disable-web-search",
      "--verbatim",
      "--prompt-file",
      "/dev/stdin",
    ],
  };
}

export interface GrokHost {
  resolve: typeof localGrokInvocation;
  read: typeof readGrokQuery;
  now: () => number;
}

const localHost: GrokHost = { resolve: localGrokInvocation, read: readGrokQuery, now: Date.now };
type Workspace = { taskId: string; sessionId: string; cwd: string };
type Packet = Pick<
  ReturnType<typeof preparedWorker>,
  "taskId" | "sessionId" | "prompt" | "handoff" | "publication" | "agentType"
>;

function verifyAssignment(packet: Packet, workspace: Workspace) {
  const { prompt, taskId, sessionId, handoff, publication, agentType } = packet;
  const { target, launch, prepared, parentClient, delivery } = handoff;
  const { readOnly } = prepared;
  const expected = grokLaunch(target, readOnly);
  if (
    workspace.taskId !== taskId ||
    workspace.sessionId !== sessionId ||
    !isAbsolute(workspace.cwd) ||
    !prompt.trim() ||
    prompt.includes("\0") ||
    !prompt.isWellFormed() ||
    target.client !== "grok" ||
    target.provider !== "xai" ||
    target.workerContext !== "project" ||
    target.billingRoute !== "subscription" ||
    delivery !== "local-cli" ||
    agentType !== undefined ||
    (publication && readOnly) ||
    !isDeepStrictEqual(launch, expected) ||
    !isDeepStrictEqual(
      prepared,
      prepareIdentity({
        taskId,
        sessionId,
        parentClient,
        target,
        prompt,
        readOnly,
        ...(publication && { publication }),
      })
    )
  ) {
    throw new ValidationError(
      "The Grok assignment, workspace or launch options changed. Reconcile before launch."
    );
  }
  return expected.args;
}

function signedIn(raw: string | null) {
  if (!raw) return false;
  try {
    return z.object({ isAuthenticated: z.literal(true) }).safeParse(JSON.parse(raw)).success;
  } catch {
    // intentional-swallow: never expose account information or diagnostics.
    return false;
  }
}

function supportsOptions(help: string | null, args: string[]) {
  if (
    !help?.includes("Grok Build TUI") ||
    !help.includes("dontAsk") ||
    !help.includes("stream-json")
  )
    return false;
  const flags = new Set(help.match(/--[a-z][a-z-]*/g));
  return args.every((arg) => !arg.startsWith("--") || flags.has(arg));
}

/**
 * Run on the authorized worker host immediately before delivery. The workspace record
 * comes from the parent, never from the worker prompt. No model is launched here.
 */
export async function buildGrokInput(
  packet: Packet,
  workspace: Workspace,
  host: GrokHost = localHost
) {
  const args = verifyAssignment(packet, workspace);
  const { model, reasoningEffort } = packet.handoff.target;
  const { prompt } = packet;
  const { cwd } = workspace;
  const call = host.resolve();
  const binary = call?.argv[0];
  if (!call || !binary) throw new ValidationError("Install the official Grok Build CLI first.");
  if (!supportsOptions(await host.read(call, "help"), args)) {
    throw new ValidationError(
      "The local Grok Build CLI does not confirm the requested launch options."
    );
  }
  if (!signedIn(await host.read(call, "identity"))) {
    throw new ValidationError("Verify the Grok Build subscription sign-in on the worker host.");
  }
  const rows = parseWorkerModels("grok", (await host.read(call, "models")) ?? "");
  if (rows.filter((row) => row.model === model).length !== 1) {
    throw new ValidationError("The Grok model is missing or ambiguous on the worker host.");
  }
  // Re-read last, even when the parent supplied its own model list or Conductor has a reading.
  const plan = grokPlan(await host.read(call, "usage"), host.now());
  if (plan.availability !== "headroom" || !plan.includedOnly) {
    throw new ValidationError(
      "Check the current Grok allowance and billing. Paid fallback must be off."
    );
  }
  if (
    (plan.plan === "Plus" || plan.plan === "Free") &&
    reasoningEffort &&
    reasoningEffort !== "medium"
  ) {
    throw new ValidationError("The plan does not confirm the requested Grok effort.");
  }
  return { argv: [binary, ...args], cwd, env: call.env, stdin: new TextEncoder().encode(prompt) };
}
