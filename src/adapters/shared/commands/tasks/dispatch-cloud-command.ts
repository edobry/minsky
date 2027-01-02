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
  latestWorkerReport,
  readWorkerRecord,
  workerReports,
  writeWorkerRecord,
  type WorkerRecord,
  type WorkerRecordReading,
  type WorkerState,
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
const CLOUD_WORKER_HEADING = "## Cloud worker";
const CLAUDE_CODE_URL = "https://claude.ai/code";
const SESSION_GONE_ADVICE = `Remove the line under "${CLOUD_WORKER_HEADING}" to start a new worker.`;
const SESSION_GONE_RE = /\b(?:session_archived|session_not_found)\b/;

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
  /** Runs `tick` every `ms` until the returned stop function is called. */
  every?: (ms: number, tick: () => void) => () => void;
}

type ReadableReading = Exclude<WorkerRecordReading, { kind: "unreadable" }>;

/** One call, with what it has read about the task. */
interface Call {
  taskId: string;
  title: string;
  status: string;
  reading: ReadableReading;
}

function startTimer(ms: number, tick: () => void): () => void {
  const timer = setInterval(tick, ms);
  return () => clearInterval(timer);
}

function sameReading(a: WorkerRecordReading, b: WorkerRecordReading): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "none" || a.kind === "unreadable") return true;
  if (a.kind === "starting" && b.kind === "starting") {
    return a.workspaceId === b.workspaceId && a.startedAt === b.startedAt;
  }
  if (a.kind === "not-started" && b.kind === "not-started") {
    return a.workspaceId === b.workspaceId;
  }
  if (a.kind === "record" && b.kind === "record") {
    const x = a.record;
    const y = b.record;
    return (
      x.sessionId === y.sessionId &&
      x.machine === y.machine &&
      x.workspaceId === y.workspaceId &&
      x.assignedAt === y.assignedAt &&
      x.reportsBefore === y.reportsBefore &&
      x.wasInReview === y.wasInReview
    );
  }
  return false;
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
      `The line under "${CLOUD_WORKER_HEADING}" in ${taskId} cannot be read, so no worker is ` +
        "started or addressed. Repair the line, or remove the section if there is no worker."
    );
  }
  return { taskId, title: task.title, status: task.status, reading };
}

/** The checks of a call that sends something. None of them changes anything. */
function checkSending(
  deps: CloudDeps,
  call: Call,
  { instructions }: Params,
  settings: CloudSettings,
  directory: string
): void {
  const { taskId, status, reading } = call;
  if (reading.kind === "starting") {
    throw new ValidationError(
      `Task ${taskId} has a cloud worker start in progress since ${reading.startedAt}. ` +
        `A session may already exist: look at ${CLAUDE_CODE_URL}. If none exists, remove the ` +
        `line under "${CLOUD_WORKER_HEADING}" before trying again.`
    );
  }
  if (reading.kind === "none" && status !== "READY") {
    throw new ValidationError(
      `Task ${taskId} is ${status} and names no cloud worker: a first worker needs a READY task.`
    );
  }
  if (reading.kind === "not-started" && status !== "READY" && status !== IN_PROGRESS) {
    throw new ValidationError(
      `Task ${taskId} is ${status}: retrying a cloud worker start needs a READY or ` +
        `${IN_PROGRESS} task.`
    );
  }
  if (reading.kind === "record") {
    if (status !== IN_PROGRESS && status !== IN_REVIEW) {
      throw new ValidationError(
        `Task ${taskId} is ${status}: its cloud worker is addressed only while it is ` +
          `${IN_PROGRESS} or ${IN_REVIEW}.`
      );
    }
    if (reading.record.assignedAt && !instructions?.trim()) {
      throw new ValidationError(
        `Task ${taskId} has a cloud worker with an assignment: give \`instructions\` for it, or ` +
          "`wait` to wait for it."
      );
    }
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

/** Writes the next worker state only if the line still matches `expected` (also on rebuild). */
async function saveRecord(
  deps: CloudDeps,
  taskId: string,
  expected: WorkerRecordReading,
  build: (spec: string) => WorkerState
): Promise<WorkerState> {
  const current = await specOf(deps, taskId);
  let written: WorkerState | undefined;
  const write = (spec: string): string => {
    if (!sameReading(readWorkerRecord(spec), expected)) {
      throw new ValidationError(
        `The line under "${CLOUD_WORKER_HEADING}" in ${taskId} changed while this call was ` +
          "running, so nothing was written."
      );
    }
    written = build(spec);
    return writeWorkerRecord(spec, written);
  };
  await updateTaskSpecFromParams(
    { taskId, spec: write(current), basedOn: current, rebuild: write },
    { taskService: deps.taskService() }
  );
  if (!written) throw new Error(`The cloud worker's line in ${taskId} was not written.`);
  return written;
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

/** The task's workspace and a new cloud session, marked `starting` before `provider.start`. */
async function startWorker(
  deps: CloudDeps,
  call: Call & { reading: { kind: "none" } | { kind: "not-started"; workspaceId: string } },
  provider: ClaudeWorkspaceProvider,
  directory: string,
  source: string | undefined
) {
  const { taskId, reading } = call;
  let workspaceId: string;
  if (reading.kind === "not-started") {
    workspaceId = reading.workspaceId;
  } else {
    const workspace = await deps.startWorkspace({
      taskId,
      callerDir: sessionStartCallerDir({ interface: source }),
      sessionProvider: await deps.sessionProvider(),
      taskService: deps.taskService(),
    });
    if (!workspace?.sessionId) throw new Error(`Session start failed for task ${taskId}`);
    workspaceId = workspace.sessionId;
    await deps.workspaceStarted({ sessionId: workspaceId, taskId }, source);
  }

  const starting: WorkerState = {
    kind: "starting",
    workspaceId,
    startedAt: new Date(deps.now()).toISOString(),
  };
  await saveRecord(deps, taskId, reading, () => starting);

  const launchId = crypto.randomUUID();
  let record: WorkerRecord | undefined;
  let saved = false;
  let saveTried = false;
  let seenSessionId: string | undefined;

  const trySaveSession = async (sessionId: string): Promise<boolean> => {
    saveTried = true;
    const candidate: WorkerRecord = {
      sessionId,
      machine: `claude-cloud-${deviceSuffix(sessionId)}`,
      workspaceId,
      reportsBefore: 0,
      wasInReview: false,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await saveRecord(deps, taskId, starting, () => ({ kind: "record", record: candidate }));
        record = candidate;
        saved = true;
        return true;
      } catch {
        // intentional-swallow: retried once; if both fail, the link and id are returned in text.
      }
    }
    return false;
  };

  let state: "done" | "not-sent" | "unconfirmed";
  let issues: string[];
  let receiptSessionId: string | undefined;
  try {
    const receipt = await provider.start(
      { launchId, directory, environmentId: null, brief: writeStartMessage() },
      async ({ conversationId }) => {
        seenSessionId = conversationId;
        await trySaveSession(conversationId);
      }
    );
    ({ state, issues } = sentState("start", launchId, receipt));
    receiptSessionId = receipt.sessionId;
  } catch {
    // intentional-swallow: an error during start may have created a session; leave `starting`.
    state = "unconfirmed";
    issues = [];
  }

  const sessionId = seenSessionId ?? receiptSessionId;
  if (sessionId && !saved && !saveTried) await trySaveSession(sessionId);
  if (state === "done" && saved && record) return { record };

  const detail = issues.join(", ") || "no detail";
  if (sessionId && !saved) {
    const link = claudeSessionUrl(sessionId);
    const lead =
      state === "done"
        ? `Session ${sessionId} (${link}) was created, but its line could not be written ` +
          `to ${taskId}.`
        : `The start is not confirmed (${detail}), and the line for session ${sessionId} ` +
          `(${link}) could not be written to ${taskId}.`;
    return {
      failure: {
        success: false,
        step: "start",
        outcome: state === "done" ? "unconfirmed" : state,
        error:
          `${lead} Look at ${link} and repair or remove the line under ` +
          `"${CLOUD_WORKER_HEADING}" before calling again.`,
        workspaceId,
        sessionId,
        link,
      },
    };
  }

  if (state === "not-sent" && !sessionId) {
    await saveRecord(deps, taskId, starting, () => ({ kind: "not-started", workspaceId }));
    return {
      failure: {
        success: false,
        step: "start",
        outcome: "not-sent",
        error:
          `The start is not confirmed (${detail}). Nothing reached Claude. ` +
          `The same call again will start a session in workspace ${workspaceId}.`,
        workspaceId,
      },
    };
  }

  const advice =
    saved && sessionId
      ? `Look at the session (${claudeSessionUrl(sessionId)}). If it is there, this call ` +
        "again goes on with it."
      : `Look for a new session on ${CLAUDE_CODE_URL} before anything else: this call starts no ` +
        `second one. If none exists, remove the line under "${CLOUD_WORKER_HEADING}".`;
  return {
    failure: {
      success: false,
      step: "start",
      outcome: state === "done" ? "unconfirmed" : state,
      error: `The start is not confirmed (${detail}). ${advice}`,
      workspaceId,
      ...(sessionId ? { sessionId, link: claudeSessionUrl(sessionId) } : {}),
    },
  };
}

/** Connect the machine, then send the assignment, or a later call's instructions. */
async function assign(
  deps: CloudDeps,
  call: { taskId: string; title: string; record: WorkerRecord },
  provider: ClaudeWorkspaceProvider,
  directory: string,
  instructions: string | undefined,
  onProgress: CallContext["onProgress"]
) {
  const { taskId, title, record } = call;
  const conversationId = record.sessionId;
  const stopProgress = onProgress
    ? (deps.every ?? startTimer)(POLL_MS, () => {
        try {
          onProgress(`Connecting the cloud worker of ${taskId}.`);
        } catch {
          // intentional-swallow: a progress callback error must not escape a timer tick.
        }
      })
    : undefined;
  let connection;
  try {
    connection = await provider.connect({ conversationId, directory });
  } finally {
    stopProgress?.();
  }
  if (connection.status === "failed") {
    const gone = connection.failedStep === "send" && SESSION_GONE_RE.test(connection.message);
    const advice = gone
      ? `No assignment was sent; repeating will not help. ${SESSION_GONE_ADVICE}`
      : "No assignment was sent; this call again goes on.";
    return {
      success: false,
      step: "connection",
      failedStep: connection.failedStep,
      error: `${connection.message}. ${advice}`,
      notes: connection.notes,
      ...placeOf(record),
    };
  }

  const status = (await deps.taskService().getTask(taskId))?.status;
  const assignedAt = new Date(deps.now()).toISOString();
  // Saved before the message goes: reports are counted on the exact text written, and a call that
  // breaks off here does not send the message a second time.
  const saved = await saveRecord(deps, taskId, { kind: "record", record }, (spec) => ({
    kind: "record",
    record: {
      ...record,
      assignedAt,
      reportsBefore: workerReports(spec).length,
      wasInReview: status === IN_REVIEW,
    },
  }));
  const launchId = crypto.randomUUID();
  const brief = record.assignedAt
    ? (instructions ?? "")
    : writeWorkerAssignment({ taskId, title, instructions });
  let state: "done" | "not-sent" | "unconfirmed";
  let issues: string[];
  try {
    const receipt = await provider.send({ launchId, conversationId, directory, brief });
    ({ state, issues } = sentState("send", launchId, receipt, conversationId));
  } catch {
    // intentional-swallow: a throw during send may have reached Claude; report as unconfirmed.
    state = "unconfirmed";
    issues = [];
  }
  const answer = { ...placeOf(record), waitCommand: waitCommandOf(taskId) };
  if (state === "done") return { success: true, taskId, ...answer, notes: connection.notes };

  if (state === "not-sent") {
    await saveRecord(deps, taskId, saved, () => ({ kind: "record", record }));
  }
  const gone = issues.includes("session_archived") || issues.includes("session_not_found");
  const advice = gone
    ? `Repeating this call will not help. ${SESSION_GONE_ADVICE}`
    : state === "not-sent"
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
  const { taskId, reading } = call;
  if (reading.kind !== "record" || !reading.record.assignedAt) {
    throw new ValidationError(`Task ${taskId} has no assignment at a cloud worker to wait for.`);
  }
  const { record } = reading;
  const { workerTag } = await deps.settings(deps.directory());
  if (!workerTag) throw new ValidationError("No worker tag is set (claudeCloud.workerTag).");
  const deadline = deps.now() + timeoutSeconds * 1000;
  const answer = { success: true, taskId, ...placeOf(record) };
  let offlineSince: number | undefined;
  for (;;) {
    const reports = workerReports(await specOf(deps, taskId));
    if (reports.length > record.reportsBefore) {
      return { ...answer, ended: "reported", report: latestWorkerReport(reports) };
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

async function run(
  deps: CloudDeps,
  active: Set<string>,
  p: Params,
  context: CallContext | undefined
) {
  const source = context?.interface;
  checkParams(p);
  const taskId = normalizeTaskIdInput(p.taskId);
  if (p.wait) {
    const call = await readCall(deps, taskId);
    const timeoutSeconds = p.timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
    return waitForWorker(deps, call, timeoutSeconds, context?.onProgress);
  }
  if (active.has(taskId)) {
    throw new ValidationError(`Another cloud dispatch for ${taskId} is already running.`);
  }
  active.add(taskId);
  try {
    const call = await readCall(deps, taskId);
    const directory = deps.directory();
    const settings = await deps.settings(directory);
    checkSending(deps, call, p, settings, directory);
    const name = safeTruncate(
      `${call.taskId} ${call.title}`.replace(/\p{Cc}/gu, " "),
      NAME_LIMIT,
      "head"
    );
    const provider = deps.provider({ ...settings, directory, name });
    if (call.reading.kind === "record") {
      return await assign(
        deps,
        { taskId: call.taskId, title: call.title, record: call.reading.record },
        provider,
        directory,
        p.instructions,
        context?.onProgress
      );
    }
    if (call.reading.kind !== "none" && call.reading.kind !== "not-started") {
      throw new ValidationError(`Unexpected worker state for ${taskId}.`);
    }
    const started = await startWorker(
      deps,
      { ...call, reading: call.reading },
      provider,
      directory,
      source
    );
    if (!started.record) return started.failure;
    return await assign(
      deps,
      { taskId: call.taskId, title: call.title, record: started.record },
      provider,
      directory,
      p.instructions,
      context?.onProgress
    );
  } finally {
    active.delete(taskId);
  }
}

export function createTasksDispatchCloudCommand(deps: CloudDeps) {
  const active = new Set<string>();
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
    execute: (p: InferParams<typeof params>, context?: CallContext) =>
      run(deps, active, p, context),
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
    every: startTimer,
  };
}
