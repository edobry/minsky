import { existsSync, realpathSync } from "node:fs";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { RepositoryBackendType } from "@minsky/domain/repository";
import {
  SessionStartParametersSchema,
  SessionUpdateParametersSchema,
} from "@minsky/domain/schemas/session-schemas";
import { compareLiveCloveInputs } from "@minsky/domain/session/clove/completion";
import { checkoutCloveFixture, fixtureCompletion } from "@minsky/domain/session/clove/local";
import { runChecked } from "@minsky/domain/session/clove/seed";
import { fixtureOperation } from "@minsky/domain/session/clove/storage";
import { workspaceId, type CloveVolume } from "@minsky/domain/session/clove/volume";
import type { ClovePilot } from "@minsky/domain/session/clove/workspace";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import {
  refreshDependenciesIfLockfileChanged,
  updateSessionImpl,
} from "@minsky/domain/session/session-update-operations";
import { startSessionImpl } from "@minsky/domain/session/start-session-operations";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { taskIdToBranchName } from "@minsky/domain/tasks/task-id";
import { isManagedPath, localProbe } from "@minsky/domain/utils/managed-workspace-path";
import { discoverNestedPackages } from "@minsky/domain/utils/package-manager";
import { FakeWorkspaceUtils } from "@minsky/domain/workspace/fake-workspace-utils";
import { verifyWorkerSetup } from "../../src/adapters/shared/commands/session/local-clove";
import { createTasksDispatchCommand } from "../../src/adapters/shared/commands/tasks/dispatch-command";
import {
  CONTROL,
  DIRECT,
  DISPATCH,
  RECOVER,
  ensure,
  verifyInstallation,
  verifyOutputs,
  type Project,
} from "./project";

const BUN = "bun";
const CLOVE = "clove";
const RETRY = "retry";

// A synthetic harness identity selects prompt generation only. There is no launcher or tracker.
export function offlineDispatchInput(binary: string) {
  return {
    taskId: DISPATCH,
    type: "implementation" as const,
    cloveBinary: binary,
    instructions: "Inspect the generated offline workspace files.",
    callerActorId: `com.anthropic.claude-code:conv:${crypto.randomUUID()}`,
    premiseClaim: "The local origin has a newer main with the same install inputs.",
    premiseFalsifier: "Compare the advertised main and fixture source commit with the seed.",
    premiseEvidence: "The new source commit was published and read back from the private origin.",
    title: undefined,
    description: undefined,
    parentTaskId: undefined,
    scope: undefined,
    scopeNotes: undefined,
    principalHoldQuote: undefined,
    intent: undefined,
    model: undefined,
    json: false,
    targetClient: undefined,
    reasoningEffort: undefined,
    workerContext: undefined,
    workerCatalog: undefined,
    workerNewFiles: undefined,
    workerTestFiles: undefined,
    billingRoute: undefined,
  };
}

export function workflow(state: string, binary: string, project: Project) {
  const { source, remote, workspacePath, service: gitService } = project;
  const sessionDB = new FakeSessionProvider();
  sessionDB.getRepoPath = async (record) => workspacePath(workspaceId.parse(record.sessionId));
  sessionDB.getSessionWorkdir = async (id) => workspacePath(id);
  const taskService = new FakeTaskService({
    workspacePath: source,
    initialTasks: [DISPATCH, RECOVER].map((id) => ({
      id,
      title: "Offline workspace fixture",
      status: TASK_STATUS.READY,
    })),
  });
  const completion = fixtureCompletion(state, verifyOutputs);
  // The merge deliberately holds compilation until local edits have been restored.
  // Check install outputs inside the update, then all generated files again on reuse.
  const installation = fixtureCompletion(state, verifyInstallation);
  const isManaged = (path: string, id?: string) => isManagedPath(path, id, localProbe(state));
  const volumes = new Map<string, CloveVolume>();
  const pilot: ClovePilot = {
    async checkout(input, reference) {
      ensure(reference === source && input.repository === remote);
      const result = await checkoutCloveFixture(input, state, binary);
      // This fixture requires positive evidence of reuse. A fallback is a failed smoke.
      ensure(result.status === "checked-out");
      volumes.set(input.id, result.volume);
      return result;
    },
    publish: completion.publishCloveWorkspace,
    verify: completion.verifyPreparedCloveWorkspace,
  };
  const installDependencies = async (cwd: string) => {
    ensure(realpathSync(cwd).startsWith(`${state}/`));
    await runChecked({
      executable: realpathSync(process.execPath),
      cwd,
      home: state,
      args: ["install", "--offline", "--no-env-file", "--frozen-lockfile", "--backend=copyfile"],
    });
    return { success: true };
  };
  const installNestedDependencies = async (cwd: string) => {
    // Both nested packages must be linked by the frozen root install.
    ensure(discoverNestedPackages(cwd).length === 0);
    return { attempted: 0, succeeded: 0, failed: 0, results: [] };
  };
  const start = async (branch: string, task?: string) => {
    const ordinary = branch === CONTROL;
    const opened = await startSessionImpl(
      SessionStartParametersSchema.parse({
        task,
        sessionId: task ? undefined : crypto.randomUUID(),
        branch,
        repo: source,
        packageManager: BUN,
        quiet: true,
        recover: task === RECOVER,
      }),
      {
        sessionDB,
        taskService,
        gitService,
        workspacePath,
        isManaged,
        workspaceUtils: new FakeWorkspaceUtils(),
        installDependencies,
        installNestedDependencies,
        clove: ordinary ? undefined : pilot,
        // Exercise configured-origin + reference-clone selection with a local-only transport.
        getRepositoryBackend: async () => ({
          repoUrl: remote,
          backendType: RepositoryBackendType.GITHUB,
        }),
        db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
        fs: {
          exists: existsSync,
          async rm() {
            throw new Error("Retain unexpected fixture state");
          },
        },
      }
    );
    ensure(opened.dependencies.status === "installed" && opened.compile.status === "compiled");
    ensure(ordinary ? !opened.setup : opened.setup?.source === CLOVE && opened.setup.ready);
    return opened;
  };

  async function managed(id: string) {
    const path = workspacePath(id);
    const volume = volumes.get(id);
    ensure(volume && isManaged(path, id));
    await completion.verifyLocalCloveDependencies(id, path);
    return { id, path, volume };
  }

  async function dispatch() {
    const persistence = new FakePersistenceProvider();
    const noEdges = async () => [];
    const readOnly = async () => {
      throw new Error("Unexpected graph write");
    };
    const graph = new TaskGraphService({
      findEdge: async () => false,
      createEdge: readOnly,
      deleteEdge: readOnly,
      deleteEdgesFrom: readOnly,
      upsertParent: readOnly,
      listFrom: noEdges,
      listTo: noEdges,
      getAllRelationships: noEdges,
      getRelationshipsForTasks: noEdges,
      getAncestorChain: noEdges,
      transaction: readOnly,
    });
    let verified = false;
    const command = createTasksDispatchCommand(
      () => persistence,
      async () => sessionDB,
      () => graph,
      () => taskService,
      undefined,
      async ({ taskId, clove, sessionProvider, taskService: tasks }) => {
        ensure(
          taskId === DISPATCH && clove && sessionProvider === sessionDB && tasks === taskService
        );
        return start(taskIdToBranchName(taskId), taskId);
      },
      undefined,
      async (id, path, setup) => {
        ensure(path === workspacePath(id) && isManaged(path, id));
        const checked = await verifyWorkerSetup(id, path, setup, {
          managed: isManaged,
          verify: completion.verifyLocalCloveDependencies,
        });
        verified = checked?.source === CLOVE && checked.ready;
        return checked;
      }
    );
    const response = await command.execute(offlineDispatchInput(binary), { interface: "cli" });
    ensure(
      response.success && "prompt" in response && typeof response.prompt === "string" && verified
    );
    const worker = await managed(workspaceId.parse(response.sessionId));
    ensure(
      "sessionDir" in response &&
        response.sessionDir === worker.path &&
        response.prompt.includes(worker.id) &&
        response.prompt.includes(worker.path)
    );
    return worker;
  }

  async function update(
    id: string,
    expected: "unchanged" | "refreshed" | "verification" | typeof RETRY
  ) {
    const updated = await updateSessionImpl(
      SessionUpdateParametersSchema.parse({
        sessionId: id,
        branch: "main",
        noPush: true,
        dryRun: false,
      }),
      {
        sessionDB,
        gitService,
        isManaged,
        getCurrentSession: async () => undefined,
        clove: {
          resume: async (key, path) => {
            ensure(key === id && path === workspacePath(key));
            return fixtureOperation(state, key, "resume");
          },
          verifyInputs: installation.verifyCloveUpdateInputs,
          verifyTarget: completion.verifyCloveUpdateTarget,
          begin: completion.beginCloveUpdate,
          compare: compareLiveCloveInputs,
        },
        refreshDependencies: (cwd, service, before, _defaults, env, compare, repair) =>
          refreshDependenciesIfLockfileChanged(
            cwd,
            service,
            before,
            {
              installDependencies,
              installNestedDependencies,
              detectPackageManager: () => BUN,
              cli: () => {},
            },
            env,
            compare,
            repair
          ),
      }
    );
    ensure(
      updated.setup?.source === CLOVE &&
        updated.setup.ready === (expected !== "verification") &&
        updated.setup.reason === (expected === RETRY ? "unchanged" : expected) &&
        (expected === RETRY ? !updated.stashRestore : updated.stashRestore?.restored)
    );
    if (expected === "verification") {
      const reusable = await completion.verifyLocalCloveDependencies(id, workspacePath(id)).then(
        () => true,
        () => false
      );
      ensure(!reusable);
    } else {
      await managed(id);
    }
  }

  return {
    dispatch,
    update,
    async verifyReady(id: string) {
      await managed(id);
    },
    async ordinary() {
      const record = await start(CONTROL);
      const id = workspaceId.parse(record.sessionId);
      const path = workspacePath(id);
      ensure(!isManaged(path, id) && realpathSync(path) === path);
      return path;
    },
    async direct() {
      const record = await start(DIRECT);
      return managed(workspaceId.parse(record.sessionId));
    },
    async recover() {
      const record = await start(project.recoveredBranch, RECOVER);
      return managed(workspaceId.parse(record.sessionId));
    },
  };
}
