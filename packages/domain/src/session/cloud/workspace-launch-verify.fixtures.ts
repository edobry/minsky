import type {
  CloudCheckoutContinuityExpectation,
  CloudCheckoutObservation,
  CloudCheckoutPriorState,
} from "./checkout-continuity";

const TASK_ID = "mt#9001";
const SESSION_ID = "ws-continuity-9001";
const REPOSITORY = "example/synth-repo";
const BRANCH = "task/mt-9001";
const CONTROLLER_ROOT = "/control/synth-repo";
const CONTROLLER_HOST = "controller-host";
export const WORKER_ROOT = "/cloud/worker-checkout";
const WORKER_HOST_A = "cloud-host-a";
const BINDING = "minsky-cloud-worker";
const OWNER = "lead-supervisor";
const VERSION_1 = "live-v1";
const VERSION_2 = "live-v2";
export const RUN_1 = "run-assignment-1";
export const RUN_2 = "run-assignment-2";
export const BASE_REVISION = "a".repeat(40);
export const COMMIT_2 = "b".repeat(40);
const CLEAN_INDEX = "1".repeat(64);
const CLEAN_WORKTREE = "2".repeat(64);
export const STAGED_INDEX = "3".repeat(64);
export const MODIFIED_WORKTREE = "4".repeat(64);
const SHELL_MARKER = "shell-marker-1";
export const FILE_MARKER = "file-marker-1";
const WRITE_MARKER = "write-marker-1";
const REPLACE_MARKER = "replace-marker-1";
const SCOPE = ["packages/domain/src/session/cloud/checkout-continuity.ts"] as const;

export interface LaunchVerifyObservationOptions {
  revision?: string;
  runId?: string;
  version?: string;
  index?: string;
  worktree?: string;
  clean?: boolean;
  root?: string;
}

export function makeLaunchVerifyObservation(
  options: LaunchVerifyObservationOptions = {}
): CloudCheckoutObservation {
  const host = WORKER_HOST_A;
  const root = options.root ?? WORKER_ROOT;
  const revision = options.revision ?? BASE_REVISION;
  const runId = options.runId ?? RUN_1;
  const version = options.version ?? VERSION_1;
  const clean = options.clean ?? true;
  const index = options.index ?? CLEAN_INDEX;
  const worktree = options.worktree ?? CLEAN_WORKTREE;
  const location = { host, root };
  const checkout = { ...location, repository: REPOSITORY, revision, runId };
  const live = { taskId: TASK_ID, sessionId: SESSION_ID, owner: OWNER, version };
  const bound = { ...location, binding: BINDING };
  const snapshot = { index, worktree, probesAbsent: true as const };
  return {
    checkout,
    branch: BRANCH,
    clean,
    live,
    cleanup: { ...location, before: snapshot, after: snapshot },
    shell: { ...location, read: FILE_MARKER },
    files: { ...location, read: SHELL_MARKER },
    routes: {
      session_read_file: { ...bound, read: SHELL_MARKER },
      session_write_file: { ...bound, before: FILE_MARKER, read: WRITE_MARKER },
      session_search_replace: { ...bound, before: WRITE_MARKER, read: REPLACE_MARKER },
      session_exec: { ...bound, read: FILE_MARKER },
    },
    publication: {
      session_commit: {
        ...checkout,
        operation: "session_commit",
        binding: BINDING,
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        read: REPLACE_MARKER,
      },
      session_pr_create: {
        ...checkout,
        operation: "session_pr_create",
        binding: BINDING,
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        read: REPLACE_MARKER,
      },
    },
    tools: {
      bun: "exercised",
      hooks: "exercised",
      workspace: "exercised",
      session_exec: "exercised",
      memory_search: "exercised",
      memory_get: "exercised",
    },
    steps: [{ name: "probe", host, durationMs: 42 }],
  };
}

export function makeLaunchVerifyFirstExpectation(
  runId: string = RUN_1
): CloudCheckoutContinuityExpectation {
  return {
    controller: {
      repository: REPOSITORY,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      root: CONTROLLER_ROOT,
      scope: SCOPE,
    },
    live: { taskId: TASK_ID, sessionId: SESSION_ID, owner: OWNER, version: VERSION_1 },
    checkout: {
      host: WORKER_HOST_A,
      root: WORKER_ROOT,
      repository: REPOSITORY,
      runId,
    },
    branch: BRANCH,
    baseRevision: BASE_REVISION,
    mode: "first",
    binding: BINDING,
    shellMarker: SHELL_MARKER,
    fileMarker: FILE_MARKER,
    writeMarker: WRITE_MARKER,
    replaceMarker: REPLACE_MARKER,
    controllerHost: CONTROLLER_HOST,
  };
}

export function makeLaunchVerifyPriorState(): CloudCheckoutPriorState {
  return {
    sessionId: SESSION_ID,
    repository: REPOSITORY,
    branch: BRANCH,
    baseRevision: BASE_REVISION,
    revision: COMMIT_2,
    index: STAGED_INDEX,
    worktree: MODIFIED_WORKTREE,
    clean: false,
    host: WORKER_HOST_A,
  };
}

export function makeLaunchVerifyResumeExpectation(): CloudCheckoutContinuityExpectation {
  return {
    ...makeLaunchVerifyFirstExpectation(RUN_2),
    live: { taskId: TASK_ID, sessionId: SESSION_ID, owner: OWNER, version: VERSION_2 },
    mode: "resume",
    priorState: makeLaunchVerifyPriorState(),
  };
}

export function firstAssignmentContinuityFixture() {
  return {
    expectation: makeLaunchVerifyFirstExpectation(),
    observation: makeLaunchVerifyObservation(),
  };
}
