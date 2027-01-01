import { installedCodex as installedClient } from "@minsky/domain/capacity/codex-client";
import { z } from "zod";
import { ValidationError } from "@minsky/domain/errors";
import {
  catalogError,
  parseWorkerModels,
  type CatalogClient,
  type WorkerModel,
} from "@minsky/domain/session/worker-preparation";
import { processMcpTransports } from "../../../../mcp/transport-locality";
import { createVersionRunner, resolveHostReadTrust } from "../capacity";
import { GROK_USAGE_MS, grokInvocation } from "../grok-usage";

// Same probe budget as capacity.plans. The current Codex listing includes ~860 KiB of instructions.
const PROBE_MS = 10_000;

/** Grok's 2.x helper can take ~42s to close; usage reads already wait 60s. */
export function catalogProbeMs(client: CatalogClient): number {
  return client === "grok" ? GROK_USAGE_MS : PROBE_MS;
}
const CATALOG_BYTES = 2 * 1024 * 1024;
const reportedModels = z
  .array(
    z
      .object({
        model: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
        efforts: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)),
      })
      .strict()
  )
  .min(1);

export function reportedWorkerModels(value: string): WorkerModel[] {
  try {
    return reportedModels.parse(JSON.parse(value));
  } catch {
    throw new ValidationError(
      "Invalid workerCatalog. Pass a JSON array of {model, efforts} entries from the worker picker."
    );
  }
}

// Reuse the capacity client's executable filter for worker clients. Bun prepends project binaries.
export function modelCommand(
  client: CatalogClient,
  searchPath: string | undefined,
  find: (name: string, path: string) => string | null
): string[] {
  const program = client === "antigravity" ? "agy" : client;
  const binary = installedClient(searchPath, (path) => find(program, path));
  if (!binary) throw catalogError(client);
  if (client === "grok") return [binary, "models"];
  return client === "codex"
    ? [binary, "debug", "models"]
    : [binary, "--settings", '{"useG1Credits":false}', "models"];
}

/** No user-supplied arguments, task data, or model turns. Keep raw client output local. */
export async function localWorkerModels(
  client: CatalogClient,
  callerInterface: string | undefined
): Promise<WorkerModel[]> {
  if (
    resolveHostReadTrust(callerInterface, processMcpTransports.transports(), process.env).kind !==
    "local"
  ) {
    throw new ValidationError(
      "This connection cannot read the local model list. Supply workerCatalog from the current picker for an existing workspace or connect through the authenticated personal MCP daemon."
    );
  }
  const grok =
    client === "grok"
      ? grokInvocation(process.env, (path) => Bun.which("grok", { PATH: path }))
      : null;
  if (client === "grok" && !grok) throw catalogError(client);
  const command = modelCommand(client, grok?.env.PATH ?? process.env.PATH, (program, path) =>
    Bun.which(program, { PATH: path })
  );
  const probeMs = catalogProbeMs(client);
  const query = createVersionRunner(
    () =>
      Bun.spawn(command, {
        ...(grok && { cwd: grok.env.HOME, env: grok.env }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: probeMs,
        // Grok usage reads use SIGTERM so a slow helper can close; SIGKILL can strand it.
        killSignal: client === "grok" ? "SIGTERM" : "SIGKILL",
      }),
    CATALOG_BYTES,
    {
      ms: probeMs,
      set: (callback, ms) => setTimeout(callback, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
  );
  try {
    const result = await query();
    if (result.exitCode === 0) return parseWorkerModels(client, result.stdout);
  } catch {
    // The error and raw output may contain the client's private configuration.
    throw catalogError(client);
  }
  throw catalogError(client);
}
