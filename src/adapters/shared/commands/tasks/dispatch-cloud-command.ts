/**
 * `tasks.dispatch-cloud`: one call that gives a task to a worker in Claude's
 * cloud, and the same call to wake that worker or to wait for it.
 *
 * Nothing is submitted twice: an unconfirmed start or message may already run at
 * the provider, so it is reported and left alone. What was done stands in the
 * task's text (`worker-record.ts`), and a later call goes on from there.
 */

import { z } from "zod";
import { ValidationError } from "@minsky/domain/errors";
import { claudeSessionUrl } from "@minsky/domain/session/cloud/claude-session";
import { isCloudMessageText, writeStartMessage } from "@minsky/domain/session/cloud/join-message";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import { writeWorkerAssignment } from "@minsky/domain/session/cloud/worker-assignment";
import {
  readWorkerRecord,
  workerReports,
  writeWorkerRecord,
  type WorkerRecord,
} from "@minsky/domain/session/cloud/worker-record";
import {
  translateCloudWorkspaceReceipt,
  type ClaudeWorkspaceProvider,
  type ClaudeWorkspaceResult,
  type CloudWorkspaceOperation,
} from "@minsky/domain/session/cloud/workspace-provider";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { SessionProviderInterface } from "@minsky/domain/session/types";
import { updateTaskSpecFromParams } from "@minsky/domain/tasks/commands/mutation-commands";
import { normalizeTaskIdInput } from "@minsky/domain/tasks/commands/shared-helpers";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import { isSessionWorkspace } from "@minsky/domain/workspace";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { type CommandParameterMap, type InferParams } from "../../command-registry";
import {
  findClaude,
  isMachineOnline,
  loadCloudSettings,
  realClaudeCloudProvider,
  type CloudSettings,
} from "../session/claude-cloud-provider";
import { emitSessionStartedEvent, workspaceActor } from "../session/workspace-events";
import { sessionStartCallerDir } from "../session/session-start-caller-dir";
import { startDispatchSession, type DispatchSessionStarter } from "./dispatch-session-start";

const DEFAULT_WAIT_SECONDS = 1800;
const POLL_MS = 30_000;
const STOPPED_AFTER_MS = 10 * 60_000;
const NAME_LIMIT = 100;
const IN_PROGRESS = "IN-PROGRESS";
const IN_REVIEW = "IN-REVIEW";

const params = {
  taskId: {
    schema: z.string(),
    description:
      "The task: READY for its first worker, or one whose text already names a cloud worker.",
    required: true,
  },
  instructions: {
    schema: z.string().optional(),
    description:
      "First call: added at the end of the assignment. Later calls: required, and sent to the " +
      "same worker exactly as they stand.",
    required: false,
  },
  wait: {
    schema: z.boolean().optional(),
    description:
      "Send nothing; wait until the worker has reported, the task is IN-REVIEW, the machine " +
      "has stopped, or the time is over. Meant for a terminal, in the background.",
    required: false,
  },
  timeoutSeconds: {
    schema: z.number().int().positive().optional(),
    description: `With wait: how long at most. ${DEFAULT_WAIT_SECONDS} when not given.`,
    required: false,
  },
} satisfies CommandParameterMap;

type Params = InferParams<typeof params>;

export interface CloudDeps {
  taskService(): TaskServiceInterface;
  sessionProvider(): Promise<SessionProviderInterface>;
  startWorkspace: DispatchSessionStarter;
  workspaceStarted(ids: { sessionId: string; taskId: string }, source?: string): Promise<void>;
  settings(directory: string): Promise<CloudSettings>;
  hasClaude(): boolean;
  /** Where `claude` runs: the main checkout, which is the server's own folder. */
  directory(): string;
  provider(options: CloudSettings & { directory: string; name: string }): ClaudeWorkspaceProvider;
  /** Null when this Mac's Tailscale client gives no status. */
  isOnline(machine: string, workerTag: string): Promise<boolean | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** One call, with what it has read about the task. */
interface Call {
  taskId: string;
  title: string;
  status: string;
  record?: WorkerRecord;
}

function checkParams({ wait, instructions }: Params): void {
  if (wait && instructions !== undefined) {
    throw new ValidationError("`wait` sends nothing: give `instructions` in a call without it.");
  }
  if (instructions !== undefined && isCloudMessageText(instructions)) {
    throw new ValidationError(
      "These instructions begin like a message for the machine's hook, which would take them."
    );
  }
}

async function specOf(deps: CloudDeps, taskId: string): Promise<string> {
  return (await deps.taskService().getTaskSpecContent(taskId)).content;
}

async function readCall(deps: CloudDeps, taskId: string): Promise<Call> {
  const task = await deps.taskService().getTask(taskId);
  if (!task) throw new ValidationError(`There is no task ${taskId}.`);
  const reading = readWorkerRecord(await specOf(deps, taskId));
  if (reading.kind === "unreadable") {
    throw new ValidationError(
      `The line under "## Cloud worker" in ${taskId} cannot be read, so no worker is started ` +
        "or addressed. Repair the line, or remove the section if there is no worker."
    );
  }
  const record = reading.kind === "record" ? reading.record : undefined;
  return { taskId, title: task.title, status: task.status, record };
}

/** The checks of a call that sends something. None of them changes anything. */
function checkSending(
  deps: CloudDeps,
  call: Call,
  { instructions }: Params,
  settings: CloudSettings,
  directory: string
): void {
  const { taskId, status, record } = call;
  if (!record && status !== "READY") {
    throw new ValidationError(
      `Task ${taskId} is ${status} and names no cloud worker: a first worker needs a READY task.`
    );
  }
  if (record && status !== IN_PROGRESS && status !== IN_REVIEW) {
    throw new ValidationError(
      `Task ${taskId} is ${status}: its cloud worker is addressed only while it is ` +
        `${IN_PROGRESS} or ${IN_REVIEW}.`
    );
  }
  if (record?.assignedAt && !instructions?.trim()) {
    throw new ValidationError(
      `Task ${taskId} has a cloud worker with an assignment: give \`instructions\` for it, or ` +
        "`wait` to wait for it."
    );
  }
  if (isSessionWorkspace(directory)) {
    throw new ValidationError(
      "Run this from the main checkout, not from a workspace: Claude Code does not trust a " +
        "workspace's folder and stops at a question."
    );
  }
  if (!settings.workerTag) {
    throw new ValidationError("No worker tag is set (claudeCloud.workerTag).");
  }
  if (!settings.hasCredential) {
    throw new ValidationError(
      "No Tailscale credential is stored. Request it with credentials.request for the provider " +
        "tailscale."
    );
  }
  if (!deps.hasClaude()) {
    throw new ValidationError("No `claude` program on PATH or at ~/.local/bin/claude.");
  }
}

async function saveRecord(deps: CloudDeps, taskId: string, record: WorkerRecord): Promise<void> {
  const current = await specOf(deps, taskId);
  const write = (spec: string) => writeWorkerRecord(spec, record);
  await updateTaskSpecFromParams(
    { taskId, spec: write(current), basedOn: current, rebuild: write },
    { taskService: deps.taskService() }
  );
}

/** `done` only when the receipt proves it; `unconfirmed` may be running at the provider. */
function sentState(
  operation: CloudWorkspaceOperation,
  launchId: string,
  receipt: ClaudeWorkspaceResult,
  conversationId?: string
): { state: "done" | "not-sent" | "unconfirmed"; issues: string[] } {
  const { outcome, issues } = translateCloudWorkspaceReceipt({
    provider: "claude-cloud",
    operation,
    expectedLaunchId: launchId,
    expectedConversationId: conversationId,
    receipt,
  });
  const done = outcome === (operation === "start" ? "created" : "accepted");
  const notSent = outcome === "not_submitted" || outcome === "rejected";
  return { state: done ? "done" : notSent ? "not-sent" : "unconfirmed", issues };
}

function waitCommandOf(taskId: string): string {
  return `minsky tasks dispatch-cloud ${taskId} --wait`;
}

function placeOf({ sessionId, machine, workspaceId }: WorkerRecord) {
  return { sessionId, link: claudeSessionUrl(sessionId), machine, workspaceId };
}

/** The task's workspace and a new cloud session, saved in the task as soon as it has an id. */
async function startWorker(
  deps: CloudDeps,
  call: Call,
  provider: ClaudeWorkspaceProvider,
  directory: string,
  source: string | undefined
) {
  const { taskId } = call;
  const workspace = await deps.startWorkspace({
    taskId,
    callerDir: sessionStartCallerDir({ interface: source }),
    sessionProvider: await deps.sessionProvider(),
    taskService: deps.taskService(),
  });
  const workspaceId = workspace?.sessionId;
  if (!workspaceId) throw new Error(`Session start failed for task ${taskId}`);
  await deps.workspaceStarted({ sessionId: workspaceId, taskId }, source);

  const launchId = crypto.randomUUID();
  let record: WorkerRecord | undefined;
  const receipt = await provider.start(
    { launchId, directory, environmentId: null, brief: writeStartMessage() },
    async ({ conversationId }) => {
      record = {
        sessionId: conversationId,
        machine: `claude-cloud-${deviceSuffix(conversationId)}`,
        workspaceId,
        reportsBefore: 0,
        wasInReview: false,
      };
      await saveRecord(deps, taskId, record);
    }
  );
  const { state, issues } = sentState("start", launchId, receipt);
  if (state === "done" && record) return { record };

  const { sessionId } = receipt;
  const saved = readWorkerRecord(await specOf(deps, taskId)).kind === "record";
  const advice =
    state === "not-sent"
      ? `Nothing reached Claude. To try again, delete the workspace ${workspaceId} and set the ` +
        "task to PLANNING, then READY."
      : saved
        ? "Look at the session. If it is there, this call again goes on with it."
        : "Look for a new session on claude.ai before anything else: this call starts no second one.";
  return {
    failure: {
      success: false,
      step: "start",
      outcome: state === "done" ? "unconfirmed" : state,
      error: `The start is not confirmed (${issues.join(", ") || "no detail"}). ${advice}`,
      workspaceId,
      ...(sessionId ? { sessionId, link: claudeSessionUrl(sessionId) } : {}),
    },
  };
}

/** Connect the machine, then send the assignment, or a later call's instructions. */
async function assign(
  deps: CloudDeps,
  call: Call & { record: WorkerRecord },
  provider: ClaudeWorkspaceProvider,
  directory: string,
  instructions: string | undefined
) {
  const { taskId, title, record } = call;
  const conversationId = record.sessionId;
  const connection = await provider.connect({ conversationId, directory });
  if (connection.status === "failed") {
    return {
      success: false,
      step: "connection",
      failedStep: connection.failedStep,
      error: `${connection.message}. No assignment was sent; this call again goes on.`,
      notes: connection.notes,
      ...placeOf(record),
    };
  }

  const spec = await specOf(deps, taskId);
  const status = (await deps.taskService().getTask(taskId))?.status;
  // Saved before the message goes: a report that comes at once then counts as new, and a
  // call that breaks off here does not send the message a second time.
  await saveRecord(deps, taskId, {
    ...record,
    assignedAt: new Date(deps.now()).toISOString(),
    reportsBefore: workerReports(spec).length,
    wasInReview: status === IN_REVIEW,
  });
  const launchId = crypto.randomUUID();
  const brief = record.assignedAt
    ? (instructions ?? "")
    : writeWorkerAssignment({ taskId, title, instructions });
  const receipt = await provider.send({ launchId, conversationId, directory, brief });
  const { state, issues } = sentState("send", launchId, receipt, conversationId);
  const answer = { ...placeOf(record), waitCommand: waitCommandOf(taskId) };
  if (state === "done") return { success: true, taskId, ...answer, notes: connection.notes };

  if (state === "not-sent") await saveRecord(deps, taskId, record);
  const advice =
    state === "not-sent"
      ? "Claude did not take it, so this call again sends it."
      : "It may have arrived, so it is not sent again. Look at the session.";
  return {
    success: false,
    step: "assignment",
    outcome: state,
    error: `The message is not confirmed (${issues.join(", ") || "no detail"}). ${advice}`,
    ...answer,
  };
}

/** What the adapter tells a call. */
interface CallContext {
  interface?: string;
  onProgress?: (message: string) => void;
}

async function waitForWorker(
  deps: CloudDeps,
  call: Call,
  timeoutSeconds: number,
  onProgress: CallContext["onProgress"]
) {
  const { taskId, record } = call;
  if (!record?.assignedAt) {
    throw new ValidationError(`Task ${taskId} has no assignment at a cloud worker to wait for.`);
  }
  const { workerTag } = await deps.settings(deps.directory());
  if (!workerTag) throw new ValidationError("No worker tag is set (claudeCloud.workerTag).");
  const deadline = deps.now() + timeoutSeconds * 1000;
  const answer = { success: true, taskId, ...placeOf(record) };
  let offlineSince: number | undefined;
  for (;;) {
    const reports = workerReports(await specOf(deps, taskId)).slice(record.reportsBefore);
    if (reports.length > 0) {
      return { ...answer, ended: "reported", report: reports.join("\n\n") };
    }
    const status = (await deps.taskService().getTask(taskId))?.status;
    if (status === IN_REVIEW && !record.wasInReview) return { ...answer, ended: "pull-request" };

    const online = await deps.isOnline(record.machine, workerTag);
    const now = deps.now();
    offlineSince = online === false ? (offlineSince ?? now) : undefined;
    if (offlineSince !== undefined && now - offlineSince >= STOPPED_AFTER_MS) {
      return { ...answer, ended: "stopped" };
    }
    if (now >= deadline) return { ...answer, ended: "timeout" };
    // Keeps an MCP request from its idle limit.
    onProgress?.(`Waiting for the cloud worker of ${taskId}.`);
    await deps.sleep(Math.min(POLL_MS, deadline - now));
  }
}

async function run(deps: CloudDeps, p: Params, context: CallContext | undefined) {
  const source = context?.interface;
  checkParams(p);
  const call = await readCall(deps, normalizeTaskIdInput(p.taskId));
  if (p.wait) {
    const timeoutSeconds = p.timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
    return waitForWorker(deps, call, timeoutSeconds, context?.onProgress);
  }

  const directory = deps.directory();
  const settings = await deps.settings(directory);
  checkSending(deps, call, p, settings, directory);
  const name = safeTruncate(
    `${call.taskId} ${call.title}`.replace(/\p{Cc}/gu, " "),
    NAME_LIMIT,
    "head"
  );
  const provider = deps.provider({ ...settings, directory, name });
  if (call.record) {
    return assign(deps, { ...call, record: call.record }, provider, directory, p.instructions);
  }
  const started = await startWorker(deps, call, provider, directory, source);
  if (!started.record) return started.failure;
  const assigned = { ...call, record: started.record };
  return assign(deps, assigned, provider, directory, p.instructions);
}

export function createTasksDispatchCloudCommand(deps: CloudDeps) {
  return {
    id: "tasks.dispatch-cloud",
    name: "dispatch-cloud",
    description:
      "Give a READY task to a worker in Claude's cloud: workspace, session, connection and " +
      "assignment in one call. The same call with instructions wakes that worker; with wait it " +
      "waits for its end.",
    parameters: params,
    // It starts workers on the signed-in plan and messages them, which cannot be taken back.
    mutating: true,
    execute: (p: InferParams<typeof params>, context?: CallContext) => run(deps, p, context),
  };
}

/** The parts of a running Minsky. */
export function realCloudDeps(
  taskService: CloudDeps["taskService"],
  sessionProvider: CloudDeps["sessionProvider"],
  persistence: () => PersistenceProvider
): CloudDeps {
  return {
    taskService,
    sessionProvider,
    startWorkspace: startDispatchSession,
    workspaceStarted: (ids, source) =>
      emitSessionStartedEvent(persistence, ids, workspaceActor(undefined, source)),
    settings: loadCloudSettings,
    hasClaude: () => findClaude() !== undefined,
    directory: () => process.cwd(),
    provider: realClaudeCloudProvider,
    isOnline: isMachineOnline,
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
  };
}
