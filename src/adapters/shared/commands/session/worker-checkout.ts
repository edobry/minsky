import { ValidationError } from "@minsky/domain/errors";
import { PARENT_PUBLISHES, type AuthorPathKind } from "@minsky/domain/session/parent-publication";
import type { GeneratePromptParams } from "@minsky/domain/session/prompt-generation";
import {
  defaultScopedRuleLoader,
  type ScopedRuleLoader,
} from "@minsky/domain/session/scoped-rules";
import {
  checkWorkerCheckout,
  requireWorkerTools,
  type CheckoutController,
  type CheckedWorkerCheckout,
} from "@minsky/domain/session/worker-checkout";
import { workerReadOnly } from "@minsky/domain/session/worker-preparation";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import type { WorkerPlan, preparedWorker } from "./worker-handoff";

/** The host supplies these together for the selected checkout. Never deserialize them. */
export type WorkerCheckoutInspection = (checkout: CheckedWorkerCheckout) => {
  authorPathKind: AuthorPathKind;
  scopedRuleLoader: ScopedRuleLoader;
};

/** Check before a synthetic plan could return early or a legacy dispatch could record a start. */
export function checkCheckoutTarget(raw: string | undefined, plan: WorkerPlan | undefined): void {
  if (raw !== undefined && plan?.target.workerContext !== "project") {
    throw new ValidationError("A worker checkout requires an explicit project worker.");
  }
}

export function checkoutForPrompt(
  raw: string | undefined,
  controller: Omit<CheckoutController, "scope" | "repository"> & {
    scope?: string;
    repository?: string;
  }
): CheckedWorkerCheckout | undefined {
  if (raw === undefined) return undefined;
  const { repository } = controller;
  if (!repository?.trim()) {
    throw new ValidationError(
      "Missing workspace repository. Verify the assignment before handing off."
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new ValidationError("Supply worker checkout evidence as JSON.", undefined, cause);
  }
  // Keep empty and duplicate entries visible to validation. The local parser permits both.
  const scope = controller.scope?.split(",").map((path) => path.trim()) ?? [];
  return checkWorkerCheckout({ ...controller, repository, scope }, parsed);
}

// Match rules using the worker's relative file list. All I/O stays on the controller.
function controllerRules(root: string, loader: ScopedRuleLoader): ScopedRuleLoader {
  return {
    listRuleFiles: (_, unread, view) => loader.listRuleFiles(root, unread, view),
    readRuleFile: (_, name) => loader.readRuleFile(root, name),
    fileExists: (_, path) => loader.fileExists(root, path),
    ...(loader.listCodexSources && {
      listCodexSources: (_, unread) => loader.listCodexSources?.(root, unread) ?? null,
    }),
    ...(loader.rulesAreGenerated && {
      rulesAreGenerated: () => loader.rulesAreGenerated?.(root) ?? false,
    }),
  };
}

// Require each endpoint that the renderer will tell this role to use. A provider
// shell can be in the right place while a separately registered MCP tool is not.
function toolsForBrief(params: GeneratePromptParams, checkout: CheckedWorkerCheckout) {
  const tools = ["session_read_file"] as const;
  const readOnly = workerReadOnly(params);
  const files = readOnly
    ? tools
    : ([...tools, "session_search_replace", "session_write_file"] as const);
  const parentPublishes = params.intent === PARENT_PUBLISHES;
  const implementation = params.type !== "audit" && params.type !== "review";
  const shell = parentPublishes
    ? Boolean(params.workerTestFiles?.length)
    : checkout.requiresExec || implementation;
  for (const file of files) {
    if (!checkout.routes.includes(file))
      throw new ValidationError(`Verify worker endpoint ${file}.`);
  }
  if (shell || checkout.requiresExec) {
    requireWorkerTools(checkout.tools, ["session_exec"]);
    if (!checkout.routes.includes("session_exec")) {
      throw new ValidationError("Verify worker endpoint session_exec.");
    }
  }
  // The intermediate brief commits, and the last one opens the PR. Check both
  // before preparing even the first batch. A parent-published author uses neither.
  if (implementation && !readOnly && !parentPublishes) {
    for (const name of ["session_commit", "session_pr_create"] as const) {
      if (!checkout.publicationRoutes.includes(name)) {
        throw new ValidationError(`Verify the worker destination for ${name} before handoff.`);
      }
    }
  }
  return { files, shell };
}

/** Select paths before the ordinary renderer, batching, watermark and receipt run. */
export function prepareAtCheckout(
  params: GeneratePromptParams,
  checkout: CheckedWorkerCheckout | undefined,
  inspect?: WorkerCheckoutInspection
): GeneratePromptParams {
  if (!checkout) return params;
  const { sessionDir, scope } = params;
  const { live, root, repository, revision, host, runId } = checkout;
  if (
    !params.workerTarget ||
    params.sessionId !== live.sessionId ||
    !scope ||
    scope.length !== checkout.scope.length ||
    scope.some((file, index) => {
      const relative = checkout.scope[index]?.slice(root.length + 1);
      return file !== `${sessionDir}/${relative}`;
    })
  ) {
    throw new ValidationError("The target, workspace or file scope changed before preparation.");
  }

  const view = inspect?.(checkout);
  if (params.intent === PARENT_PUBLISHES) {
    if (!view?.authorPathKind || !view.scopedRuleLoader) {
      throw new ValidationError(
        "A scoped author needs worker file inspection and guidance from that checkout."
      );
    }
    if (params.workerTestFiles?.length) {
      requireWorkerTools(checkout.tools, ["bun", "session_exec"]);
    }
  }

  const workerTools = toolsForBrief(params, checkout);
  const instructions = [
    params.instructions,
    "",
    `Continue in the verified checkout for ${repository} at ${revision} on ${host} (run ${runId}).`,
    `Recheck the physical root, shell, file tools and live Minsky task ${live.taskId} on resume.`,
    `Use the verified Minsky connection ${checkout.binding} for this checkout. Stop if any prescribed tool resolves elsewhere.`,
    "Keep work in this checkout. Count commands by the machine that runs them.",
    "Follow the existing enrollment terms across jobs, including any specified cleanup or expiry.",
    checkoutLine(checkout),
  ].join("\n");

  return {
    ...params,
    workerTools,
    sessionDir: root,
    workspacePath: sessionDir,
    scope: checkout.scope,
    authorPathKind: view?.authorPathKind,
    scopedRuleLoader:
      view?.scopedRuleLoader ??
      controllerRules(sessionDir, params.scopedRuleLoader ?? defaultScopedRuleLoader),
    instructions,
  };
}

// Bind the checkout before the normal prompt digest is calculated. Command timings are
// observations about resource use and play no part in deciding where the work may run.
function checkoutLine(checkout: CheckedWorkerCheckout) {
  const {
    host,
    root,
    repository,
    revision,
    runId,
    live,
    scope,
    tools,
    binding,
    routes,
    publicationRoutes,
    requiresExec,
  } = checkout;
  return `Worker checkout record ${textDigest(
    JSON.stringify({
      host,
      root,
      repository,
      revision,
      runId,
      live,
      scope,
      tools,
      binding,
      routes,
      publicationRoutes,
      requiresExec,
    })
  )}`;
}

/** Existing provider conversations accept a continuation. Never start a local worker for one. */
export function checkoutHandoff(
  packet: ReturnType<typeof preparedWorker>,
  checkout: CheckedWorkerCheckout | undefined
) {
  if (!checkout) return packet;
  const { prepared, batchIdentities, required } = packet.handoff;
  // A caller can add checks for its assignment. It cannot omit tools needed by the
  // existing project receipt, even when only a task read was possible over HTTPS.
  requireWorkerTools(
    checkout.tools,
    required.filter((name) => name === "memory_search" || name === "memory_get")
  );
  if (required.includes("workspace-instructions"))
    requireWorkerTools(checkout.tools, ["workspace"]);
  if (required.includes("verify-hooks")) requireWorkerTools(checkout.tools, ["hooks"]);
  const { taskId, sessionId } = checkout.live;
  const matches = (body: string, digest?: string) =>
    body.includes(checkoutLine(checkout)) && textDigest(body) === digest;
  if (
    packet.taskId !== taskId ||
    packet.sessionId !== sessionId ||
    prepared.taskId !== taskId ||
    prepared.sessionId !== sessionId ||
    !matches(packet.prompt, prepared.promptDigest) ||
    packet.batches?.length !== batchIdentities?.length ||
    packet.batches?.some(
      (batch, index) => !matches(batch.prompt, batchIdentities?.[index]?.promptDigest)
    )
  ) {
    throw new ValidationError("The worker checkout and prepared instructions no longer match.");
  }
  return {
    ...packet,
    handoff: {
      ...packet.handoff,
      checkout,
      delivery: "handoff-required",
      launch: {
        runId: checkout.runId,
        host: checkout.host,
        input: "prompt",
        role: packet.agentType,
      },
      nextStep: [
        "Check ownership, slot, permissions, model and subscription on the existing worker.",
        "Verify effective scope, rules, hooks and tools in that checkout.",
        prepared.readOnly && "Confirm read-only enforcement before sending.",
        prepared.publication &&
          "Check each batch against the original files, role, tool limits and parent-only publication. Reconcile the complete diff and tool history on return.",
        "Send only the matching prompt to that run. Verify the return and recheck live state on resume.",
      ]
        .filter(Boolean)
        .join(" "),
    },
  };
}
