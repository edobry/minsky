import { join } from "node:path";
import { z } from "zod";
import { getConfiguration } from "@minsky/domain/configuration/index";
import type { SessionRecord } from "@minsky/domain/session/types";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { compareMigrationSources } from "@minsky/domain/persistence/migration-source-preview";
import { assertOrdinaryWorkspace, workspaceId } from "@minsky/domain/utils/managed-workspace-path";
import { getSessionsDir } from "@minsky/shared/paths";
import { CommandCategory, type SharedCommandRegistry } from "../command-registry";
import { readMigrationSources } from "./migration-preview-source";

const revision = z.string().regex(/^[0-9a-f]{40}$/);
const project = z.uuid().lowercase();
const parameters = {
  workspaceId: {
    schema: workspaceId,
    description: "Full registered workspace UUID",
    required: true,
  },
  projectId: { schema: project, description: "Expected project UUID", required: true },
  baseCommit: {
    schema: revision,
    description: "Full verified origin/main commit ID",
    required: true,
  },
  headCommit: { schema: revision, description: "Full committed workspace head ID", required: true },
  tree: {
    schema: z.literal("minsky").optional(),
    description: "Minsky tree only",
    required: false,
  },
};

const selection = z.strictObject({
  workspaceId,
  projectId: project,
  baseCommit: revision,
  headCommit: revision,
  tree: parameters.tree.schema,
});

function selectionFromWorkspace(
  record: SessionRecord | null | undefined,
  id: string,
  projectId: string
) {
  const repo = join(getSessionsDir(), id);
  const task = /^mt#([1-9]\d*)$/.exec(record?.taskId ?? "");
  if (
    !record ||
    record.sessionId !== id ||
    record.projectId !== projectId ||
    !task ||
    [record.repoPath, record.workspacePath, record.sessionPath].some(
      (path) => path !== undefined && path !== repo
    ) ||
    (record.backendType && record.backendType !== "github") ||
    !/^[\w.-]+\/[\w.-]+$/.test(record.repoName) ||
    record.repoUrl !== `https://github.com/${record.repoName}.git`
  ) {
    throw new Error("Expected a registered workspace for this project");
  }
  const branch = `task/mt-${task[1]}`;
  if (record.branch && record.branch !== branch) throw new Error("Workspace branch mismatch");
  return { repo, branch, origin: record.repoUrl };
}

async function readRegisteredSource(input: Parameters<typeof readMigrationSources>[0], id: string) {
  assertOrdinaryWorkspace(input.repo, id);
  const { before, after, verify } = await readMigrationSources({
    ...input,
    reference: getConfiguration().workspace?.mainPath,
  });
  return {
    before,
    after,
    verify: () => {
      assertOrdinaryWorkspace(input.repo, id);
      return verify();
    },
  };
}

export type PreviewReader = typeof readRegisteredSource;

export function registerMigrationPreview(
  registry: SharedCommandRegistry,
  container: AppContainerInterface | undefined,
  read: PreviewReader = readRegisteredSource
): void {
  registry.registerCommand({
    id: "persistence.preview-migrations",
    category: CommandCategory.PERSISTENCE,
    name: "preview-migrations",
    description:
      "Compare committed Minsky migrations with local origin/main. Source only. " +
      "Does not check the target ledger, grant approval or apply migrations.",
    requiresSetup: false,
    mutating: false,
    parameters,
    async execute(args) {
      const input = selection.safeParse(args);
      if (!input.success)
        throw new Error("Expected exact workspace, project and commits for the Minsky tree");
      const { workspaceId: id, projectId, baseCommit: base, headCommit: head } = input.data;
      if (!container?.has("sessionProvider")) throw new Error("Workspace registry unavailable");

      // The registered record is sufficient. getRepoPath may resume a managed checkout.
      const provider = container.get("sessionProvider");
      const resolve = async () =>
        selectionFromWorkspace(await provider.getSession(id), id, projectId);
      const workspace = await resolve();
      try {
        const { before, after, verify } = await read({ ...workspace, base, head }, id);
        const result = await compareMigrationSources(before, after);
        // Classification is asynchronous. Recheck the binding as well as the Git refs.
        const latest = await resolve();
        if (
          latest.branch !== workspace.branch ||
          latest.origin !== workspace.origin ||
          latest.repo !== workspace.repo
        ) {
          throw new Error("Workspace registration changed");
        }
        await verify();
        return {
          success: true,
          workspaceId: id,
          projectId,
          baseCommit: base,
          headCommit: head,
          ...result,
        };
      } catch {
        // Git messages and parser errors can contain untrusted paths or SQL.
        throw new Error(
          "Migration source comparison refused. Check the pinned commits and journal."
        );
      }
    },
  });
}
