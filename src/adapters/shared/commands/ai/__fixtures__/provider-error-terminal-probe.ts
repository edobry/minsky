/**
 * Child process for `provider-error-terminal.test.ts` (mt#5779, mt#5780).
 *
 * Runs the real refresh and completion paths against a loopback endpoint and hands the failure to
 * the real CLI error handler, so the parent reads what a terminal would show. The in-process test
 * harness silences the logger's Console transports, which is why this cannot run inside it.
 *
 * Everything sensitive here is a synthetic marker. The result line carries counts, booleans and
 * fields this code authored, never a marker value.
 */
import "reflect-metadata";
import { createServer, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { DefaultAICompletionService } from "@minsky/domain/ai/completion-service";
import { DefaultAIConfigurationService } from "@minsky/domain/ai/config-service";
import { DefaultModelCacheService } from "@minsky/domain/ai/model-cache/cache-service";
import { MorphModelFetcher } from "@minsky/domain/ai/model-cache/fetchers/morph-fetcher";
import { refreshSingleProvider, refreshAllProviders } from "@minsky/domain/ai/provider-operations";
import { handleCliError } from "../../../../cli/utils/error-handler";

export const MARKERS = {
  key: "sk-synthetic-KEYMARKER",
  status: "STATUSMARKER",
  body: "BODYMARKER",
} as const;

export const RESULT_PREFIX = "@@RESULT ";

export interface ProbeScenario {
  kind: "refresh-single" | "refresh-all" | "thrown" | "stream";
  /** Listing response status for the refresh kinds. */
  status?: number;
  statusText?: string;
  /** For the refresh kinds: the connection check fails before any listing. */
  rejectValidation?: boolean;
  /** For `thrown`: the message of an error with no HTTP status. */
  message?: string;
  provider?: "morph" | "anthropic";
  /** For `stream`: the error payload the provider sends inside its 200 response. */
  event?: Record<string, unknown>;
  terminal?: boolean;
}

function countMarkers(text: string): number {
  return Object.values(MARKERS).reduce((sum, marker) => sum + text.split(marker).length - 1, 0);
}

function sendEventStream(response: ServerResponse, scenario: ProbeScenario): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (scenario.provider === "anthropic") {
    const data = JSON.stringify({ type: "error", error: scenario.event });
    response.end(`event: error\ndata: ${data}\n\n`);
    return;
  }
  response.end(`data: ${JSON.stringify({ error: scenario.event })}\n\ndata: [DONE]\n\n`);
}

async function run(scenario: ProbeScenario): Promise<void> {
  const home = process.env.HOME;
  if (!home?.includes("mt5779-home-") || homedir() !== home) {
    throw new Error("probe requires an isolated HOME");
  }
  // A wrong or ignored base URL would send the request to the real provider. Refuse instead.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1") {
      return Promise.reject(new Error("probe refused a request outside loopback"));
    }
    return realFetch(input, init);
  }) as typeof fetch;
  if (scenario.terminal) {
    Object.defineProperty(process.stderr, "isTTY", { value: true });
  }

  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    if (scenario.kind === "stream") return sendEventStream(response, scenario);
    // A refresh validates first and lists second.
    if (scenario.rejectValidation || requests % 2 === 0) {
      response.writeHead(scenario.status ?? 500, scenario.statusText ?? MARKERS.status);
      response.end(`${MARKERS.body} ${MARKERS.key}`);
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  const baseURL = `http://127.0.0.1:${address.port}/v1`;

  const provider = scenario.provider ?? "morph";
  const cacheService = new DefaultModelCacheService({
    cacheDir: join(home, ".cache", "minsky", "models"),
  });
  cacheService.registerFetcher(new MorphModelFetcher());
  if (scenario.kind === "thrown") {
    cacheService.registerFetcher({
      provider,
      validateConnection: async () => true,
      fetchModels: async () => {
        throw new Error(scenario.message);
      },
      getModelCapabilities: async () => [],
    });
  }
  // The configuration service reads `baseUrl`, unlike the model fetchers.
  const configuration = {
    getConfig: () => ({
      ai: { providers: { [provider]: { apiKey: MARKERS.key, baseUrl: baseURL } } },
    }),
  };
  const configService = new DefaultAIConfigurationService(configuration);

  let failure: unknown;
  try {
    if (scenario.kind === "stream") {
      const completion = new DefaultAICompletionService(configuration);
      // Drained: the failure is what matters.
      await Array.fromAsync(completion.stream({ provider, prompt: "synthetic prompt" }));
    } else if (scenario.kind === "refresh-all") {
      await refreshAllProviders(
        configService,
        cacheService,
        { providers: { [provider]: {} } } as Parameters<typeof refreshAllProviders>[2],
        true
      );
    } else {
      await refreshSingleProvider(configService, cacheService, provider, true);
    }
  } catch (error) {
    failure = error;
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }

  const described = failure as
    | { name?: string; code?: string; message?: string; statusCode?: number; details?: unknown }
    | undefined;
  const result = {
    failed: failure !== undefined,
    name: described?.name,
    code: described?.code,
    statusCode: described?.statusCode,
    messageMarkers: countMarkers(described?.message ?? ""),
    detailMarkers: countMarkers(JSON.stringify(described?.details ?? null)),
    message: countMarkers(described?.message ?? "") === 0 ? described?.message : undefined,
  };
  process.stdout.write(`\n${RESULT_PREFIX}${JSON.stringify(result)}\n`);
  // What the CLI does with a command's rejection. It exits the process.
  if (failure !== undefined) handleCliError(failure);
}

if (import.meta.main) {
  await run(JSON.parse(process.argv[2] ?? "") as ProbeScenario);
  process.exit(0);
}
