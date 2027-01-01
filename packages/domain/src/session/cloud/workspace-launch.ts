import { isAbsolute } from "node:path";
import {
  isValidConversationId,
  translateCloudWorkspaceReceipt,
  type AnyCloudWorkspaceProvider,
  type CloudWorkspaceConnectResult,
  type CloudWorkspaceLaunchEvidence,
  type CloudWorkspaceProviderId,
  type CloudWorkspaceSessionCallback,
  type CloudWorkspaceSendRequest,
} from "./workspace-provider";

export interface CloudWorkspaceTarget {
  readonly provider: CloudWorkspaceProviderId;
  readonly workspaceId: string;
  readonly environmentId: string | null;
  readonly initialLaunchId: string;
}

export interface ConfirmedCloudWorkspace extends CloudWorkspaceTarget {
  readonly conversationId: string;
}

type StoredWorkspace = ConfirmedCloudWorkspace & { readonly setup: "pending" | "ready" };

type Reservation = { kind: "busy" } | { kind: "existing" | "reserved"; workspaceId: string };

interface Assignment {
  workspace: ConfirmedCloudWorkspace;
  launchId: string;
  brief: string;
}

type Connection = Extract<CloudWorkspaceConnectResult, { status: "connected" }>;

/**
 * Bound to one checked project, task, repository, branch and base by the controller.
 * The store compares those fields as well as the explicit identity below.
 */
export interface CloudWorkspaceLaunchDeps {
  provider: AnyCloudWorkspaceProvider;
  /** Only the committed winner may return reserved. */
  reserve(target: CloudWorkspaceTarget): Promise<Reservation>;
  /** Save the early identity as pending. This cannot authorize dispatch. */
  confirm(workspace: ConfirmedCloudWorkspace): Promise<boolean>;
  /** Atomically promote this exact pending binding after a matching terminal receipt. */
  markReady(workspace: ConfirmedCloudWorkspace): Promise<boolean>;
  /** Read identity and setup state together. Return null for an unrelated or missing row. */
  load(workspaceId: string): Promise<StoredWorkspace | null>;
  /** Claim a new assignment once. A persisted conversation alone is never permission. */
  admit(workspace: ConfirmedCloudWorkspace, launchId: string): Promise<boolean>;
  /** Check live access and checkout on the connected machine before releasing the brief. */
  verify(
    workspace: ConfirmedCloudWorkspace,
    launchId: string,
    connection: Connection
  ): Promise<Assignment | null>;
}

export interface CloudWorkspaceSetup {
  target: CloudWorkspaceTarget;
  directory: string;
  setupBrief: string;
}

export interface CloudWorkspaceDispatch {
  workspaceId: string;
  directory: string;
  launchId: string;
}

type NotDelivered =
  | { status: "uncertain"; evidence?: CloudWorkspaceLaunchEvidence }
  | { status: "not_submitted" | "rejected"; evidence: CloudWorkspaceLaunchEvidence };

export type CloudWorkspaceSetupResult =
  | { status: "invalid" | "busy" }
  | { status: "existing"; workspaceId: string }
  | {
      status: "confirmed";
      workspace: ConfirmedCloudWorkspace;
      evidence: CloudWorkspaceLaunchEvidence;
    }
  | NotDelivered;

export type CloudWorkspaceDispatchResult =
  | { status: "withheld" }
  | { status: "accepted" | "turn_completed"; evidence: CloudWorkspaceLaunchEvidence }
  | NotDelivered;

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9]/.test(value) && !/[^a-zA-Z0-9._:-]/.test(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.includes("\0");
}

function validDirectory(value: string): boolean {
  return typeof value === "string" && isAbsolute(value) && !/\p{Cc}/u.test(value);
}

function valid(target: CloudWorkspaceTarget, provider: CloudWorkspaceProviderId) {
  return (
    (provider === "codex-cloud" || provider === "claude-cloud") &&
    target.provider === provider &&
    identifier(target.workspaceId) &&
    identifier(target.initialLaunchId) &&
    (identifier(target.environmentId) ||
      (provider === "claude-cloud" && target.environmentId === null))
  );
}

function snapshot({ workspaceId, provider, initialLaunchId, environmentId }: CloudWorkspaceTarget) {
  return Object.freeze({ workspaceId, provider, initialLaunchId, environmentId });
}

function matches(expected: ConfirmedCloudWorkspace, row: ConfirmedCloudWorkspace | null) {
  return (
    row !== null &&
    row.workspaceId === expected.workspaceId &&
    row.initialLaunchId === expected.initialLaunchId &&
    row.conversationId === expected.conversationId &&
    row.environmentId === expected.environmentId &&
    row.provider === expected.provider
  );
}

async function save(workspace: ConfirmedCloudWorkspace, deps: CloudWorkspaceLaunchDeps) {
  try {
    if ((await deps.confirm(workspace)) !== true) return false;
  } catch {
    // intentional-swallow: the reply may have been lost after commit. Read back once below.
  }
  const row = await deps.load(workspace.workspaceId);
  return row?.setup === "pending" && matches(workspace, row);
}

function ready(workspace: ConfirmedCloudWorkspace, row: StoredWorkspace | null) {
  return row?.setup === "ready" && matches(workspace, row);
}

async function finishSetup(workspace: ConfirmedCloudWorkspace, deps: CloudWorkspaceLaunchDeps) {
  try {
    return (await deps.markReady(workspace)) === true;
  } catch {
    // intentional-swallow: a lost commit reply permits one read, never a second promotion.
    try {
      return ready(workspace, await deps.load(workspace.workspaceId));
    } catch {
      // intentional-swallow: no authoritative result is available.
      return false;
    }
  }
}

/** The callback and the terminal receipt must independently identify the same launch. */
function observe(target: CloudWorkspaceTarget, deps: CloudWorkspaceLaunchDeps) {
  let closed = false;
  let conflict = false;
  let workspace: ConfirmedCloudWorkspace | undefined;
  let pending: Promise<boolean> | undefined;
  const announce: CloudWorkspaceSessionCallback = async (event) => {
    if (closed || conflict) return;
    if (
      event.launchId !== target.initialLaunchId ||
      !isValidConversationId(target.provider, event.conversationId) ||
      (workspace && workspace.conversationId !== event.conversationId)
    ) {
      conflict = true;
      return;
    }
    if (!workspace) {
      const identity = Object.freeze({ ...target, conversationId: event.conversationId });
      workspace = identity;
      // Publish the pending operation before any collaborator can re-enter the callback.
      pending = Promise.resolve()
        .then(() => save(identity, deps))
        .catch(() => {
          // intentional-swallow: a failed authoritative read leaves the setup unresolved.
          return false;
        });
    }
    await pending;
  };
  return {
    announce,
    close() {
      closed = true;
      return workspace?.conversationId;
    },
    async finish() {
      closed = true;
      const saved = await pending;
      return { workspace, saved, conflict };
    },
  };
}

async function setupReceipt(
  provider: AnyCloudWorkspaceProvider,
  input: CloudWorkspaceSetup,
  observer: ReturnType<typeof observe>
) {
  const { initialLaunchId: launchId, environmentId } = input.target;
  const request = { launchId, environmentId, directory: input.directory, brief: input.setupBrief };
  const expected = { operation: "start" as const, expectedLaunchId: launchId };
  if (provider.provider === "claude-cloud") {
    const receipt = await provider.start(request, observer.announce);
    return translateCloudWorkspaceReceipt({
      ...expected,
      expectedConversationId: observer.close(),
      provider: provider.provider,
      receipt,
    });
  }
  const receipt = await provider.start(request, observer.announce);
  return translateCloudWorkspaceReceipt({
    ...expected,
    expectedConversationId: observer.close(),
    provider: provider.provider,
    receipt,
  });
}

/** Submit setup once. Even a confirmed setup cannot send the assignment. */
export async function startCloudWorkspace(
  { target: proposed, directory, setupBrief }: CloudWorkspaceSetup,
  deps: CloudWorkspaceLaunchDeps
): Promise<CloudWorkspaceSetupResult> {
  const { provider } = deps;
  const target = snapshot(proposed);
  if (!valid(target, provider.provider) || !validDirectory(directory) || !text(setupBrief)) {
    return { status: "invalid" };
  }
  try {
    const result = await deps.reserve(target);
    if (result.kind === "busy") return { status: "busy" };
    if (result.kind === "existing" && identifier(result.workspaceId)) {
      return { status: "existing", workspaceId: result.workspaceId };
    }
    if (
      result.kind !== "reserved" ||
      result.workspaceId !== target.workspaceId ||
      provider.provider !== target.provider
    ) {
      return { status: "uncertain" };
    }
  } catch {
    // intentional-swallow: reservation may have committed. Never infer a win or retry.
    return { status: "uncertain" };
  }

  const observer = observe(target, deps);
  let evidence: CloudWorkspaceLaunchEvidence;
  try {
    evidence = await setupReceipt(provider, { target, directory, setupBrief }, observer);
  } catch {
    // intentional-swallow: an interrupted provider can still have announced a conversation.
    await observer.finish();
    return { status: "uncertain" };
  }
  const { workspace, saved, conflict } = await observer.finish();
  if (
    !conflict &&
    !workspace &&
    (evidence.outcome === "not_submitted" || evidence.outcome === "rejected")
  ) {
    return { status: evidence.outcome, evidence };
  }
  if (
    conflict ||
    !workspace ||
    !saved ||
    workspace.conversationId !== evidence.conversationId ||
    (evidence.outcome !== "created" && evidence.outcome !== "turn_completed") ||
    !(await finishSetup(workspace, deps))
  ) {
    return { status: "uncertain", evidence };
  }
  return { status: "confirmed", workspace, evidence };
}

/** Resolve the saved binding independently on every assignment, including the first one. */
export async function sendCloudWorkspaceAssignment(
  { workspaceId, launchId, directory }: CloudWorkspaceDispatch,
  deps: CloudWorkspaceLaunchDeps
): Promise<CloudWorkspaceDispatchResult> {
  const { provider } = deps;
  if (!identifier(workspaceId) || !identifier(launchId) || !validDirectory(directory)) {
    return { status: "withheld" };
  }

  let request: CloudWorkspaceSendRequest;
  try {
    const row = await deps.load(workspaceId);
    if (
      row?.setup !== "ready" ||
      row.workspaceId !== workspaceId ||
      row.initialLaunchId === launchId ||
      !valid(row, provider.provider) ||
      !isValidConversationId(provider.provider, row.conversationId)
    ) {
      return { status: "withheld" };
    }
    const { conversationId } = row;
    const workspace = Object.freeze({ ...snapshot(row), conversationId });
    if ((await deps.admit(workspace, launchId)) !== true) return { status: "withheld" };
    const connection = await provider.connect({ directory, conversationId });
    if (connection.status !== "connected") return { status: "withheld" };
    const assignment = await deps.verify(workspace, launchId, connection);
    if (
      !assignment ||
      assignment.launchId !== launchId ||
      !matches(workspace, assignment.workspace) ||
      !text(assignment.brief)
    ) {
      return { status: "withheld" };
    }
    request = { launchId, conversationId, directory, brief: assignment.brief };
    if (
      !ready(workspace, await deps.load(workspaceId)) ||
      provider.provider !== workspace.provider
    ) {
      return { status: "withheld" };
    }
  } catch {
    // intentional-swallow: live access or permission could not be established. No send.
    return { status: "withheld" };
  }

  const expected = {
    operation: "send" as const,
    expectedLaunchId: launchId,
    expectedConversationId: request.conversationId,
  };
  try {
    const evidence =
      provider.provider === "claude-cloud"
        ? translateCloudWorkspaceReceipt({
            ...expected,
            provider: "claude-cloud",
            receipt: await provider.send(request),
          })
        : translateCloudWorkspaceReceipt({
            ...expected,
            provider: "codex-cloud",
            receipt: await provider.send(request),
          });
    const status = evidence.outcome;
    if (
      status === "accepted" ||
      status === "turn_completed" ||
      status === "not_submitted" ||
      status === "rejected"
    ) {
      return { status, evidence };
    }
    return { status: "uncertain", evidence };
  } catch {
    // intentional-swallow: failure after handing off the brief cannot justify resubmission.
    return { status: "uncertain" };
  }
}
