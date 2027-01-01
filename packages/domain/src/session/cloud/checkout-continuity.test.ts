import { describe, expect, test } from "bun:test";
import {
  REQUIRED_IMPLEMENTATION_CAPABILITIES,
  REQUIRED_IMPLEMENTATION_PUBLICATION_ROUTES,
  REQUIRED_IMPLEMENTATION_ROUTES,
  checkCloudCheckoutContinuity,
  type CloudCheckoutConflictReason,
  type CloudCheckoutContinuityExpectation,
  type CloudCheckoutObservation,
  type CloudCheckoutPriorState,
  type CloudCheckoutUnavailableReason,
} from "./checkout-continuity";

const TASK_ID = "mt#9001";
const SESSION_ID = "ws-continuity-9001";
const REPOSITORY = "example/synth-repo";
const BRANCH = "task/mt-9001";
const CONTROLLER_ROOT = "/control/synth-repo";
const CONTROLLER_HOST = "controller-host";
const WORKER_ROOT = "/cloud/worker-checkout";
const WORKER_HOST_A = "cloud-host-a";
const WORKER_HOST_B = "cloud-host-b";
const BINDING = "minsky-cloud-worker";
const OWNER = "lead-supervisor";
const VERSION_1 = "live-v1";
const VERSION_2 = "live-v2";
const RUN_1 = "run-assignment-1";
const RUN_2 = "run-assignment-2";

const BASE_REVISION = "a".repeat(40);
const COMMIT_2 = "b".repeat(40);
const OTHER_REVISION = "c".repeat(40);

const CLEAN_INDEX = "1".repeat(64);
const CLEAN_WORKTREE = "2".repeat(64);
const STAGED_INDEX = "3".repeat(64);
const MODIFIED_WORKTREE = "4".repeat(64);
const DRIFTED_INDEX = "5".repeat(64);
const DRIFTED_WORKTREE = "6".repeat(64);

const SHELL_MARKER = "shell-marker-1";
const FILE_MARKER = "file-marker-1";
const WRITE_MARKER = "write-marker-1";
const REPLACE_MARKER = "replace-marker-1";

const SENTINEL_PATH = "/private/sentinel-worker/secret-dir";
const SENTINEL_MESSAGE = "SENTINEL_SECRET_WORKER_TEXT_9918";

const REASON_REVISION_MISMATCH: CloudCheckoutConflictReason = "revision_mismatch";
const REASON_INDEX_DIGEST_MISMATCH: CloudCheckoutConflictReason = "index_digest_mismatch";
const REASON_CLEANUP_MISMATCH: CloudCheckoutConflictReason = "cleanup_mismatch";
const REASON_REQUIRED_TOOL_UNAVAILABLE: CloudCheckoutUnavailableReason =
  "required_tool_unavailable";
const REASON_MALFORMED_OBSERVATION: CloudCheckoutUnavailableReason = "malformed_observation";
const REASON_MISSING_PUBLICATION: CloudCheckoutUnavailableReason = "missing_publication_route";
const REASON_INVALID_EXPECTATION: CloudCheckoutUnavailableReason = "invalid_expectation";

const SCOPE = ["packages/domain/src/session/cloud/checkout-continuity.ts"] as const;

interface FixtureOptions {
  host?: string;
  root?: string;
  repository?: string;
  branch?: string;
  baseRevision?: string;
  revision?: string;
  runId?: string;
  taskId?: string;
  sessionId?: string;
  owner?: string;
  version?: string;
  binding?: string;
  clean?: boolean;
  index?: string;
  worktree?: string;
}

function makeObservation(options: FixtureOptions = {}): CloudCheckoutObservation {
  const host = options.host ?? WORKER_HOST_A;
  const root = options.root ?? WORKER_ROOT;
  const repository = options.repository ?? REPOSITORY;
  const branch = options.branch ?? BRANCH;
  const revision = options.revision ?? BASE_REVISION;
  const runId = options.runId ?? RUN_1;
  const taskId = options.taskId ?? TASK_ID;
  const sessionId = options.sessionId ?? SESSION_ID;
  const owner = options.owner ?? OWNER;
  const version = options.version ?? VERSION_1;
  const binding = options.binding ?? BINDING;
  const clean = options.clean ?? true;
  const index = options.index ?? CLEAN_INDEX;
  const worktree = options.worktree ?? CLEAN_WORKTREE;

  const location = { host, root };
  const checkout = { ...location, repository, revision, runId };
  const live = { taskId, sessionId, owner, version };
  const bound = { ...location, binding };
  const snapshot = { index, worktree, probesAbsent: true as const };

  return {
    checkout,
    branch,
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
        binding,
        taskId,
        sessionId,
        read: REPLACE_MARKER,
      },
      session_pr_create: {
        ...checkout,
        operation: "session_pr_create",
        binding,
        taskId,
        sessionId,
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

function makeFirstExpectation(options: FixtureOptions = {}): CloudCheckoutContinuityExpectation {
  const repository = options.repository ?? REPOSITORY;
  const taskId = options.taskId ?? TASK_ID;
  const sessionId = options.sessionId ?? SESSION_ID;
  return {
    controller: {
      repository,
      taskId,
      sessionId,
      root: CONTROLLER_ROOT,
      scope: SCOPE,
    },
    live: {
      taskId,
      sessionId,
      owner: options.owner ?? OWNER,
      version: options.version ?? VERSION_1,
    },
    checkout: {
      host: options.host ?? WORKER_HOST_A,
      root: options.root ?? WORKER_ROOT,
      repository,
      runId: options.runId ?? RUN_1,
    },
    branch: options.branch ?? BRANCH,
    baseRevision: options.baseRevision ?? BASE_REVISION,
    mode: "first",
    binding: options.binding ?? BINDING,
    shellMarker: SHELL_MARKER,
    fileMarker: FILE_MARKER,
    writeMarker: WRITE_MARKER,
    replaceMarker: REPLACE_MARKER,
    controllerHost: CONTROLLER_HOST,
  };
}

function makePriorState(overrides: Partial<CloudCheckoutPriorState> = {}): CloudCheckoutPriorState {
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
    ...overrides,
  };
}

function makeResumeExpectation(
  priorState: CloudCheckoutPriorState = makePriorState(),
  options: FixtureOptions = {}
): CloudCheckoutContinuityExpectation {
  const first = makeFirstExpectation({ runId: RUN_2, version: VERSION_2, ...options });
  return { ...first, mode: "resume", priorState };
}

describe("checkCloudCheckoutContinuity", () => {
  test.each([
    { name: "capabilities", required: REQUIRED_IMPLEMENTATION_CAPABILITIES },
    { name: "routes", required: REQUIRED_IMPLEMENTATION_ROUTES },
    { name: "publication", required: REQUIRED_IMPLEMENTATION_PUBLICATION_ROUTES },
  ])("protects the mandatory $name from runtime changes", ({ required }) => {
    expect(Object.isFrozen(required)).toBe(true);
    expect(Reflect.deleteProperty(required, "0")).toBe(false);
  });

  test("a revoked observation yields a bounded refusal", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const result = checkCloudCheckoutContinuity(makeFirstExpectation(), proxy);
    expect(result).toMatchObject({
      status: "unavailable",
      reason: REASON_MALFORMED_OBSERVATION,
      grantsLaunch: false,
    });
  });

  describe("lost work on a clean replacement checkout", () => {
    test("rejects a clean replacement checkout at base after a newer unpushed commit and edits", () => {
      const prior = makePriorState({
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      });
      const expectation = makeResumeExpectation(prior);
      const cleanReplacement = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: BASE_REVISION,
        index: CLEAN_INDEX,
        worktree: CLEAN_WORKTREE,
        clean: true,
      });

      const result = checkCloudCheckoutContinuity(expectation, cleanReplacement);

      expect(result.status).toBe("conflicting");
      expect(result.grantsLaunch).toBe(false);
      if (result.status === "conflicting") {
        expect(result.reason).toBe(REASON_REVISION_MISMATCH);
      }
    });

    test("rejects a clean replacement checkout at base when prior work had uncommitted edits only", () => {
      const prior = makePriorState({
        revision: BASE_REVISION,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      });
      const expectation = makeResumeExpectation(prior);
      const cleanReplacement = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: BASE_REVISION,
        index: CLEAN_INDEX,
        worktree: CLEAN_WORKTREE,
        clean: true,
      });

      const result = checkCloudCheckoutContinuity(expectation, cleanReplacement);

      expect(result.status).toBe("conflicting");
      expect(result.grantsLaunch).toBe(false);
      if (result.status === "conflicting") {
        expect(result.reason).toBe(REASON_INDEX_DIGEST_MISMATCH);
      }
    });
  });

  describe("first assignment verification", () => {
    test("verifies a matching clean first checkout and never grants launch permission", () => {
      const result = checkCloudCheckoutContinuity(makeFirstExpectation(), makeObservation());

      expect(result.status).toBe("verified");
      expect(result.grantsLaunch).toBe(false);
      if (result.status === "verified") {
        expect(result.mode).toBe("first");
        expect(result.checkout).toEqual({
          host: WORKER_HOST_A,
          root: WORKER_ROOT,
          repository: REPOSITORY,
          branch: BRANCH,
          baseRevision: BASE_REVISION,
          revision: BASE_REVISION,
          runId: RUN_1,
          clean: true,
        });
        expect(result.routes).toEqual([...REQUIRED_IMPLEMENTATION_ROUTES]);
        expect(result.publicationRoutes).toEqual([...REQUIRED_IMPLEMENTATION_PUBLICATION_ROUTES]);
        expect(result.state).toEqual({
          revision: BASE_REVISION,
          index: CLEAN_INDEX,
          worktree: CLEAN_WORKTREE,
          clean: true,
          probesAbsent: true,
        });
        expect(result.continuityRecord).toEqual({
          sessionId: SESSION_ID,
          repository: REPOSITORY,
          branch: BRANCH,
          baseRevision: BASE_REVISION,
          revision: BASE_REVISION,
          index: CLEAN_INDEX,
          worktree: CLEAN_WORKTREE,
          clean: true,
          host: WORKER_HOST_A,
        });
      }
    });

    test("withholds dispatch when branch, base, run, cleanliness, repository, host, or root differs", () => {
      const expectation = makeFirstExpectation();
      const cases: Array<{
        label: string;
        observation: CloudCheckoutObservation;
        reason: CloudCheckoutConflictReason;
      }> = [
        {
          label: "branch",
          observation: makeObservation({ branch: "task/mt-other" }),
          reason: "branch_mismatch",
        },
        {
          label: "base revision",
          observation: makeObservation({ revision: OTHER_REVISION }),
          reason: REASON_REVISION_MISMATCH,
        },
        {
          label: "dirty first checkout",
          observation: makeObservation({ clean: false }),
          reason: "dirty_first_checkout",
        },
        {
          label: "runId",
          observation: makeObservation({ runId: "run-wrong" }),
          reason: "run_mismatch",
        },
        {
          label: "repository",
          observation: makeObservation({ repository: "example/other-repo" }),
          reason: "repository_mismatch",
        },
        {
          label: "host",
          observation: makeObservation({ host: WORKER_HOST_B }),
          reason: "host_mismatch",
        },
        {
          label: "root",
          observation: makeObservation({ root: "/cloud/different-root" }),
          reason: "root_mismatch",
        },
      ];

      for (const entry of cases) {
        const result = checkCloudCheckoutContinuity(expectation, entry.observation);
        expect(result.status, entry.label).toBe("conflicting");
        expect(result.grantsLaunch, entry.label).toBe(false);
        if (result.status === "conflicting") {
          expect(result.reason, entry.label).toBe(entry.reason);
        }
      }
    });

    test("withholds dispatch when any live task, workspace, owner, or version field differs", () => {
      const expectation = makeFirstExpectation();
      const cases: Array<{
        label: string;
        observation: CloudCheckoutObservation;
        reason: CloudCheckoutConflictReason;
      }> = [
        {
          label: "taskId",
          observation: makeObservation({ taskId: "mt#9999" }),
          reason: "task_mismatch",
        },
        {
          label: "sessionId",
          observation: makeObservation({ sessionId: "ws-other" }),
          reason: "workspace_mismatch",
        },
        {
          label: "owner",
          observation: makeObservation({ owner: "other-owner" }),
          reason: "live_owner_mismatch",
        },
        {
          label: "version",
          observation: makeObservation({ version: "stale-v0" }),
          reason: "live_version_mismatch",
        },
      ];

      for (const entry of cases) {
        const result = checkCloudCheckoutContinuity(expectation, entry.observation);
        expect(result.status, entry.label).toBe("conflicting");
        if (result.status === "conflicting") {
          expect(result.reason, entry.label).toBe(entry.reason);
        }
      }
    });

    test("withholds dispatch when required worker routes, markers, or publication destinations fail", () => {
      const expectation = makeFirstExpectation();

      for (const routeName of REQUIRED_IMPLEMENTATION_ROUTES) {
        const missingRoute = makeObservation();
        delete missingRoute.routes[routeName];
        const result = checkCloudCheckoutContinuity(expectation, missingRoute);
        expect(result.status, `missing ${routeName}`).toBe("unavailable");
        if (result.status === "unavailable") {
          expect(result.reason, `missing ${routeName}`).toBe("missing_required_route");
        }
      }

      const wrongBeforeMarker = makeObservation();
      wrongBeforeMarker.routes.session_write_file = {
        host: WORKER_HOST_A,
        root: WORKER_ROOT,
        binding: BINDING,
        before: "stale-before",
        read: WRITE_MARKER,
      };
      const badBeforeResult = checkCloudCheckoutContinuity(expectation, wrongBeforeMarker);
      expect(badBeforeResult.status).toBe("conflicting");
      if (badBeforeResult.status === "conflicting") {
        expect(badBeforeResult.reason).toBe("route_mismatch");
      }

      const wrongProbeMarker = makeObservation();
      wrongProbeMarker.files = { host: WORKER_HOST_A, root: WORKER_ROOT, read: "old-shell-marker" };
      const badProbeResult = checkCloudCheckoutContinuity(expectation, wrongProbeMarker);
      expect(badProbeResult.status).toBe("conflicting");
      if (badProbeResult.status === "conflicting") {
        expect(badProbeResult.reason).toBe("probe_marker_mismatch");
      }

      for (const pubName of REQUIRED_IMPLEMENTATION_PUBLICATION_ROUTES) {
        const missingPub = makeObservation();
        if (missingPub.publication) {
          delete missingPub.publication[pubName];
        }
        const result = checkCloudCheckoutContinuity(expectation, missingPub);
        expect(result.status, `missing ${pubName}`).toBe("unavailable");
        if (result.status === "unavailable") {
          expect(result.reason, `missing ${pubName}`).toBe(REASON_MISSING_PUBLICATION);
        }
      }

      const omittedPublication = makeObservation();
      delete omittedPublication.publication;
      const omittedPubResult = checkCloudCheckoutContinuity(expectation, omittedPublication);
      expect(omittedPubResult.status).toBe("unavailable");
      if (omittedPubResult.status === "unavailable") {
        expect(omittedPubResult.reason).toBe(REASON_MISSING_PUBLICATION);
      }

      const wrongPubMarker = makeObservation();
      if (wrongPubMarker.publication?.session_pr_create) {
        wrongPubMarker.publication.session_pr_create = {
          ...wrongPubMarker.publication.session_pr_create,
          read: "stale-marker",
        };
      }
      const badPubResult = checkCloudCheckoutContinuity(expectation, wrongPubMarker);
      expect(badPubResult.status).toBe("conflicting");
      if (badPubResult.status === "conflicting") {
        expect(badPubResult.reason).toBe("publication_mismatch");
      }
    });

    test("withholds dispatch when any required capability is unverified, unavailable, or weakened", () => {
      const expectation = makeFirstExpectation();

      for (const capability of REQUIRED_IMPLEMENTATION_CAPABILITIES) {
        for (const state of ["unverified", "unavailable"] as const) {
          const observation = makeObservation();
          observation.tools[capability] = state;
          const result = checkCloudCheckoutContinuity(expectation, observation);
          expect(result.status, `${capability}:${state}`).toBe("unavailable");
          if (result.status === "unavailable") {
            expect(result.reason, `${capability}:${state}`).toBe(REASON_REQUIRED_TOOL_UNAVAILABLE);
          }
        }
      }

      const extraCapExpectation: CloudCheckoutContinuityExpectation = {
        ...expectation,
        requiredCapabilities: ["memory_get"],
      };
      const missingMemoryGet = makeObservation();
      missingMemoryGet.tools.memory_get = "unverified";
      const extraResult = checkCloudCheckoutContinuity(extraCapExpectation, missingMemoryGet);
      expect(extraResult.status).toBe("unavailable");
      if (extraResult.status === "unavailable") {
        expect(extraResult.reason).toBe(REASON_REQUIRED_TOOL_UNAVAILABLE);
      }

      // Empty requiredCapabilities cannot weaken baseline implementation requirements.
      const weakenedAttempt: CloudCheckoutContinuityExpectation = {
        ...expectation,
        requiredCapabilities: [],
      };
      const missingExec = makeObservation();
      missingExec.tools.session_exec = "unavailable";
      const stillRefused = checkCloudCheckoutContinuity(weakenedAttempt, missingExec);
      expect(stillRefused.status).toBe("unavailable");
      if (stillRefused.status === "unavailable") {
        expect(stillRefused.reason).toBe(REASON_REQUIRED_TOOL_UNAVAILABLE);
      }
    });

    test("withholds dispatch on cleanup drift, cleanup host mismatch, probe presence, or local tool", () => {
      const expectation = makeFirstExpectation();

      const indexDrift = makeObservation();
      indexDrift.cleanup = {
        ...indexDrift.cleanup,
        after: { ...indexDrift.cleanup.after, index: DRIFTED_INDEX },
      };
      const indexResult = checkCloudCheckoutContinuity(expectation, indexDrift);
      expect(indexResult.status).toBe("conflicting");
      if (indexResult.status === "conflicting") {
        expect(indexResult.reason).toBe(REASON_CLEANUP_MISMATCH);
      }

      const worktreeDrift = makeObservation();
      worktreeDrift.cleanup = {
        ...worktreeDrift.cleanup,
        after: { ...worktreeDrift.cleanup.after, worktree: DRIFTED_WORKTREE },
      };
      const worktreeResult = checkCloudCheckoutContinuity(expectation, worktreeDrift);
      expect(worktreeResult.status).toBe("conflicting");
      if (worktreeResult.status === "conflicting") {
        expect(worktreeResult.reason).toBe(REASON_CLEANUP_MISMATCH);
      }

      const wrongCleanupHost = makeObservation();
      wrongCleanupHost.cleanup = { ...wrongCleanupHost.cleanup, host: WORKER_HOST_B };
      const hostResult = checkCloudCheckoutContinuity(expectation, wrongCleanupHost);
      expect(hostResult.status).toBe("conflicting");
      if (hostResult.status === "conflicting") {
        expect(hostResult.reason).toBe(REASON_CLEANUP_MISMATCH);
      }

      const probeLeftBehind = {
        ...makeObservation(),
        cleanup: {
          host: WORKER_HOST_A,
          root: WORKER_ROOT,
          before: { index: CLEAN_INDEX, worktree: CLEAN_WORKTREE, probesAbsent: true },
          after: { index: CLEAN_INDEX, worktree: CLEAN_WORKTREE, probesAbsent: false },
        },
      };
      const probeResult = checkCloudCheckoutContinuity(expectation, probeLeftBehind);
      expect(probeResult.status).toBe("unavailable");
      if (probeResult.status === "unavailable") {
        expect(probeResult.reason).toBe(REASON_MALFORMED_OBSERVATION);
      }

      const localTool = makeObservation();
      localTool.shell = { host: CONTROLLER_HOST, root: WORKER_ROOT, read: FILE_MARKER };
      const localResult = checkCloudCheckoutContinuity(expectation, localTool);
      expect(localResult.status).toBe("conflicting");
      if (localResult.status === "conflicting") {
        expect(localResult.reason).toBe("host_mismatch");
      }
    });
  });

  describe("resume continuity and host reconnect", () => {
    test("preserves a matching newer unpushed commit and pending edits across turns", () => {
      const prior = makePriorState();
      const expectation = makeResumeExpectation(prior);
      const observation = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      });

      const result = checkCloudCheckoutContinuity(expectation, observation);

      expect(result.status).toBe("verified");
      expect(result.grantsLaunch).toBe(false);
      if (result.status === "verified") {
        expect(result.mode).toBe("resume");
        expect(result.checkout.baseRevision).toBe(BASE_REVISION);
        expect(result.checkout.revision).toBe(COMMIT_2);
        expect(result.checkout.clean).toBe(false);
        expect(result.state).toEqual({
          revision: COMMIT_2,
          index: STAGED_INDEX,
          worktree: MODIFIED_WORKTREE,
          clean: false,
          probesAbsent: true,
        });
      }
    });

    test("preserves a clean newer unpushed commit and rejects reset to base", () => {
      const prior = makePriorState({
        revision: COMMIT_2,
        index: CLEAN_INDEX,
        worktree: CLEAN_WORKTREE,
        clean: true,
      });
      const expectation = makeResumeExpectation(prior);
      const retained = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: CLEAN_INDEX,
        worktree: CLEAN_WORKTREE,
        clean: true,
      });

      const okResult = checkCloudCheckoutContinuity(expectation, retained);
      expect(okResult.status).toBe("verified");

      const resetToBase = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: BASE_REVISION,
        index: CLEAN_INDEX,
        worktree: CLEAN_WORKTREE,
        clean: true,
      });
      const failResult = checkCloudCheckoutContinuity(expectation, resetToBase);
      expect(failResult.status).toBe("conflicting");
      if (failResult.status === "conflicting") {
        expect(failResult.reason).toBe(REASON_REVISION_MISMATCH);
      }
    });

    test("allows reconnect on a new controller-identified host when content and routes match", () => {
      const prior = makePriorState({ host: WORKER_HOST_A });
      const reconnectedRoot = "/cloud/reconnected-checkout";
      const expectation = makeResumeExpectation(prior, {
        host: WORKER_HOST_B,
        root: reconnectedRoot,
      });
      const observation = makeObservation({
        host: WORKER_HOST_B,
        root: reconnectedRoot,
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      });

      const result = checkCloudCheckoutContinuity(expectation, observation);

      expect(result.status).toBe("verified");
      expect(result.grantsLaunch).toBe(false);
      if (result.status === "verified") {
        expect(result.checkout.host).toBe(WORKER_HOST_B);
        expect(result.checkout.revision).toBe(COMMIT_2);
        expect(result.continuityRecord.host).toBe(WORKER_HOST_B);
      }
    });

    test("fails separately when the commit, staged changes, remaining local edits, or cleanliness is lost", () => {
      const expectation = makeResumeExpectation(makePriorState());

      const lostCommit = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: BASE_REVISION,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: true,
      });
      const lostCommitResult = checkCloudCheckoutContinuity(expectation, lostCommit);
      expect(lostCommitResult.status).toBe("conflicting");
      if (lostCommitResult.status === "conflicting") {
        expect(lostCommitResult.reason).toBe(REASON_REVISION_MISMATCH);
      }

      const lostStaged = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: CLEAN_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: true,
      });
      const lostStagedResult = checkCloudCheckoutContinuity(expectation, lostStaged);
      expect(lostStagedResult.status).toBe("conflicting");
      if (lostStagedResult.status === "conflicting") {
        expect(lostStagedResult.reason).toBe(REASON_INDEX_DIGEST_MISMATCH);
      }

      const lostWorktree = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: CLEAN_WORKTREE,
        clean: true,
      });
      const lostWorktreeResult = checkCloudCheckoutContinuity(expectation, lostWorktree);
      expect(lostWorktreeResult.status).toBe("conflicting");
      if (lostWorktreeResult.status === "conflicting") {
        expect(lostWorktreeResult.reason).toBe("worktree_digest_mismatch");
      }

      const flippedClean = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: true,
      });
      const flippedCleanResult = checkCloudCheckoutContinuity(expectation, flippedClean);
      expect(flippedCleanResult.status).toBe("conflicting");
      if (flippedCleanResult.status === "conflicting") {
        expect(flippedCleanResult.reason).toBe("cleanliness_mismatch");
      }
    });
  });

  describe("prior state integrity, malformed proof, worker overrides, and redaction", () => {
    test("rejects missing prior record on resume and unexpected prior record on first assignment", () => {
      const missingPrior = {
        ...makeFirstExpectation({ runId: RUN_2, version: VERSION_2 }),
        mode: "resume" as const,
      };
      const observation = makeObservation({ runId: RUN_2, version: VERSION_2 });
      const missingResult = checkCloudCheckoutContinuity(missingPrior, observation);
      expect(missingResult.status).toBe("unavailable");
      if (missingResult.status === "unavailable") {
        expect(missingResult.reason).toBe("missing_prior_state");
      }

      const unexpectedPrior = {
        ...makeFirstExpectation(),
        priorState: makePriorState(),
      } as unknown as CloudCheckoutContinuityExpectation;
      const unexpectedResult = checkCloudCheckoutContinuity(unexpectedPrior, makeObservation());
      expect(unexpectedResult.status).toBe("conflicting");
      if (unexpectedResult.status === "conflicting") {
        expect(unexpectedResult.reason).toBe("unexpected_prior_state");
      }
    });

    test("rejects a prior record swapped from another workspace, repository, branch, or base", () => {
      const observation = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      });

      const swapCases: Array<{
        label: string;
        prior: CloudCheckoutPriorState;
        reason: CloudCheckoutConflictReason;
      }> = [
        {
          label: "workspace",
          prior: makePriorState({ sessionId: "ws-different-workspace" }),
          reason: "prior_state_workspace_mismatch",
        },
        {
          label: "repository",
          prior: makePriorState({ repository: "example/other-repo" }),
          reason: "prior_state_repository_mismatch",
        },
        {
          label: "branch",
          prior: makePriorState({ branch: "task/mt-other" }),
          reason: "prior_state_branch_mismatch",
        },
        {
          label: "baseRevision",
          prior: makePriorState({ baseRevision: OTHER_REVISION }),
          reason: "prior_state_base_mismatch",
        },
      ];

      for (const entry of swapCases) {
        const result = checkCloudCheckoutContinuity(
          makeResumeExpectation(entry.prior),
          observation
        );
        expect(result.status, entry.label).toBe("conflicting");
        if (result.status === "conflicting") {
          expect(result.reason, entry.label).toBe(entry.reason);
        }
      }
    });

    test("rejects invalid controller expectations, scope escapes, and overlapping roots", () => {
      const observation = makeObservation();

      const dupMarkers: CloudCheckoutContinuityExpectation = {
        ...makeFirstExpectation(),
        writeMarker: FILE_MARKER,
      };
      const dupMarkerResult = checkCloudCheckoutContinuity(dupMarkers, observation);
      expect(dupMarkerResult.status).toBe("unavailable");
      if (dupMarkerResult.status === "unavailable") {
        expect(dupMarkerResult.reason).toBe(REASON_INVALID_EXPECTATION);
      }

      const badScope: CloudCheckoutContinuityExpectation = {
        ...makeFirstExpectation(),
        controller: {
          ...makeFirstExpectation().controller,
          scope: ["../outside.ts"],
        },
      };
      const badScopeResult = checkCloudCheckoutContinuity(badScope, observation);
      expect(badScopeResult.status).toBe("unavailable");
      if (badScopeResult.status === "unavailable") {
        expect(badScopeResult.reason).toBe(REASON_INVALID_EXPECTATION);
      }

      const conflictingController: CloudCheckoutContinuityExpectation = {
        ...makeFirstExpectation(),
        live: { ...makeFirstExpectation().live, taskId: "mt#other" },
      };
      const conflictResult = checkCloudCheckoutContinuity(conflictingController, observation);
      expect(conflictResult.status).toBe("conflicting");
      if (conflictResult.status === "conflicting") {
        expect(conflictResult.reason).toBe("expectation_conflict");
      }

      const overlappingRootExpectation = makeFirstExpectation({ root: CONTROLLER_ROOT });
      const overlappingRootObservation = makeObservation({ root: CONTROLLER_ROOT });
      const overlapResult = checkCloudCheckoutContinuity(
        overlappingRootExpectation,
        overlappingRootObservation
      );
      expect(overlapResult.status).toBe("conflicting");
      if (overlapResult.status === "conflicting") {
        expect(overlapResult.reason).toBe("root_mismatch");
      }
    });

    test("rejects malformed digests and malformed observations", () => {
      const expectation = makeResumeExpectation();

      for (const badDigest of ["", "abc", "A".repeat(64), "g".repeat(64), "1".repeat(63)]) {
        const badPriorResult = checkCloudCheckoutContinuity(
          makeResumeExpectation(makePriorState({ index: badDigest })),
          makeObservation({
            runId: RUN_2,
            version: VERSION_2,
            revision: COMMIT_2,
            index: STAGED_INDEX,
            worktree: MODIFIED_WORKTREE,
            clean: false,
          })
        );
        expect(badPriorResult.status, `prior digest ${badDigest}`).toBe("unavailable");
        if (badPriorResult.status === "unavailable") {
          expect(badPriorResult.reason).toBe("malformed_prior_state");
        }

        const badObservedResult = checkCloudCheckoutContinuity(
          expectation,
          makeObservation({
            runId: RUN_2,
            version: VERSION_2,
            revision: COMMIT_2,
            index: badDigest,
            worktree: MODIFIED_WORKTREE,
            clean: false,
          })
        );
        expect(badObservedResult.status, `observed digest ${badDigest}`).toBe("unavailable");
        if (badObservedResult.status === "unavailable") {
          expect(badObservedResult.reason).toBe(REASON_MALFORMED_OBSERVATION);
        }
      }

      for (const missing of [null, undefined]) {
        const result = checkCloudCheckoutContinuity(expectation, missing);
        expect(result.status).toBe("unavailable");
        if (result.status === "unavailable") {
          expect(result.reason).toBe("missing_observation");
        }
      }

      for (const malformed of ["not-an-object", 42, [], {}]) {
        const result = checkCloudCheckoutContinuity(expectation, malformed);
        expect(result.status).toBe("unavailable");
        if (result.status === "unavailable") {
          expect(result.reason).toBe(REASON_MALFORMED_OBSERVATION);
        }
      }
    });

    test("evaluates both checkWorkerCheckout and continuity against one parsed snapshot", () => {
      const expectation = makeResumeExpectation(makePriorState());
      const base = makeObservation({
        runId: RUN_2,
        version: VERSION_2,
        revision: COMMIT_2,
        index: CLEAN_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      });
      let reads = 0;
      const beforeSnapshot = {
        worktree: MODIFIED_WORKTREE,
        probesAbsent: true as const,
        get index(): string {
          reads += 1;
          return reads === 1 ? CLEAN_INDEX : STAGED_INDEX;
        },
      };
      const observation = {
        ...base,
        cleanup: {
          ...base.cleanup,
          before: beforeSnapshot,
          after: { index: CLEAN_INDEX, worktree: MODIFIED_WORKTREE, probesAbsent: true as const },
        },
      };

      const result = checkCloudCheckoutContinuity(expectation, observation);

      expect(reads).toBe(1);
      expect(result.status).toBe("conflicting");
      if (result.status === "conflicting") {
        expect(result.reason).toBe(REASON_INDEX_DIGEST_MISMATCH);
      }
    });

    test("rejects an observation that tries to supply a conflicting expectation", () => {
      const expectation = makeFirstExpectation();
      const observationWithOverride = {
        ...makeObservation(),
        expected: {
          branch: "task/mt-attacker",
          required: [],
          checkout: {
            host: WORKER_HOST_B,
            root: SENTINEL_PATH,
            repository: "attacker/repo",
            revision: OTHER_REVISION,
            runId: "attacker-run",
          },
        },
      };

      const result = checkCloudCheckoutContinuity(expectation, observationWithOverride);

      expect(result.status).toBe("conflicting");
      expect(result.grantsLaunch).toBe(false);
      if (result.status === "conflicting") {
        expect(result.reason).toBe("worker_supplied_expectation");
      }
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(SENTINEL_PATH);
      expect(serialized).not.toContain("attacker");
    });

    test("never leaks sentinel paths, worker text, raw records, or exception messages in refusals", () => {
      const expectation = makeFirstExpectation();
      const leakyObservation = makeObservation({ root: SENTINEL_PATH, owner: SENTINEL_MESSAGE });
      leakyObservation.files = { host: WORKER_HOST_A, root: SENTINEL_PATH, read: SENTINEL_MESSAGE };

      const mismatchResult = checkCloudCheckoutContinuity(expectation, leakyObservation);
      expect(mismatchResult.status).toBe("conflicting");
      const mismatchSerialized = JSON.stringify(mismatchResult);
      expect(mismatchSerialized).not.toContain(SENTINEL_PATH);
      expect(mismatchSerialized).not.toContain(SENTINEL_MESSAGE);

      const malformedWithSentinel = {
        ...makeObservation(),
        branch: `${SENTINEL_PATH}\n${SENTINEL_MESSAGE}`,
      };
      const malformedResult = checkCloudCheckoutContinuity(expectation, malformedWithSentinel);
      expect(malformedResult.status).toBe("unavailable");
      const malformedSerialized = JSON.stringify(malformedResult);
      expect(malformedSerialized).not.toContain(SENTINEL_PATH);
      expect(malformedSerialized).not.toContain(SENTINEL_MESSAGE);

      const throwingObservation: Record<string, unknown> = {};
      Object.defineProperty(throwingObservation, "checkout", {
        enumerable: true,
        get() {
          throw new Error(`exploded at ${SENTINEL_PATH}: ${SENTINEL_MESSAGE}`);
        },
      });
      const throwingResult = checkCloudCheckoutContinuity(expectation, throwingObservation);
      expect(throwingResult.status).toBe("unavailable");
      const throwingSerialized = JSON.stringify(throwingResult);
      expect(throwingSerialized).not.toContain(SENTINEL_PATH);
      expect(throwingSerialized).not.toContain(SENTINEL_MESSAGE);
    });
  });
});
