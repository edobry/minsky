/**
 * Child process for `model-listing-diagnostics.test.ts` (mt#5744).
 *
 * Drives the real cache service and fetchers against a loopback endpoint, so the parent can read
 * what actually reaches stdout and stderr. The in-process test harness silences the logger's
 * Console transports, which is why this cannot run inside the test process.
 *
 * Everything sensitive here is a synthetic marker. The only result line carries counts and
 * booleans, never a marker value. The cache lives under the HOME the parent chose.
 */
import "reflect-metadata";
import { createServer, type RequestListener } from "node:http";
import { homedir } from "node:os";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { DefaultModelCacheService } from "../cache-service";
import { AnthropicModelFetcher } from "../fetchers/anthropic-fetcher";
import { MorphModelFetcher } from "../fetchers/morph-fetcher";
import { OpenAIModelFetcher } from "../fetchers/openai-fetcher";
import type { ModelFetcher } from "../types";
import { refreshProviderModelsInBackground } from "../../model-catalog";
import { DefaultAICompletionService } from "../../completion-service";

export const MARKERS = {
  key: "sk-synthetic-KEYMARKER",
  query: "QUERYMARKER",
  status: "STATUSMARKER",
  body: "BODYMARKER",
} as const;

export const RESULT_PREFIX = "@@RESULT ";

export interface ProbeScenario {
  provider: "morph" | "openai" | "anthropic";
  kind:
    | "success"
    | "http-failure"
    | "validation-failure"
    | "unreachable"
    | "invalid-json"
    | "nested-cause"
    | "malformed-metadata";
  echoKey?: boolean;
  /** Simulate an operator's terminal, where HUMAN mode discards domain diagnostics. */
  terminal?: boolean;
}

function thrownError(kind: "nested-cause" | "malformed-metadata"): Error {
  const text = `${MARKERS.status} ${MARKERS.key} ?token=${MARKERS.query}`;
  if (kind === "nested-cause") {
    const cause = Object.assign(new Error(text), { statusCode: 503, path: text });
    return new Error(text, { cause });
  }
  const error = Object.assign(new Error(text), {
    statusCode: text,
    code: text,
    details: { error: MARKERS.body },
  });
  error.name = text;
  return error;
}

function createFetcher(scenario: ProbeScenario): ModelFetcher {
  const { provider, kind } = scenario;
  if (kind === "nested-cause" || kind === "malformed-metadata") {
    return {
      provider,
      validateConnection: async () => true,
      fetchModels: async () => {
        throw thrownError(kind);
      },
      getModelCapabilities: async () => [],
    };
  }
  if (provider === "openai") {
    return new OpenAIModelFetcher({ fetchLimitsCatalog: async () => null });
  }
  return provider === "anthropic" ? new AnthropicModelFetcher() : new MorphModelFetcher();
}

async function run(scenario: ProbeScenario): Promise<void> {
  const home = process.env.HOME;
  // The completion service's own cache lives under homedir(), so both must be the isolated one.
  if (!home?.includes("mt5744-home-") || homedir() !== home) {
    throw new Error("probe requires an isolated HOME");
  }
  if (scenario.terminal) {
    Object.defineProperty(process.stderr, "isTTY", { value: true });
  }

  let requests = 0;
  const answer: RequestListener = (_request, response) => {
    requests += 1;
    // Each refresh validates first and lists second.
    const listing = requests % 2 === 0;
    const echo = scenario.echoKey ? ` ${MARKERS.key}` : "";
    const statusText = `${MARKERS.status}${echo}`;
    const failValidation = scenario.kind === "validation-failure";
    if (failValidation || (listing && scenario.kind === "http-failure")) {
      response.writeHead(500, statusText);
      response.end(`${MARKERS.body}${echo}`);
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    if (listing && scenario.kind === "invalid-json") {
      response.end(`${MARKERS.body}${echo}`);
      return;
    }
    response.end(JSON.stringify({ data: [{ id: "morph-v3-large", object: "model" }] }));
  };
  const server = createServer(answer);
  if (scenario.kind === "unreachable") {
    // Drops every connection but stays open: a released port could be taken by a server that answers.
    server.on("connection", (socket) => socket.destroy());
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  const baseURL = `http://127.0.0.1:${address.port}/v1?token=${MARKERS.query}`;
  // A server of another process may ask for the same port at any time, and it would answer.
  const secondServer = createServer(answer);
  const secondServerGotPort = await new Promise<boolean>((resolve) => {
    secondServer.once("error", () => resolve(false));
    secondServer.listen(address.port, "127.0.0.1", () => resolve(true));
  });

  // The default location, so the completion service's lookup reads what this refresh wrote.
  const cacheDir = join(home, ".cache", "minsky", "models");
  const service = new DefaultModelCacheService({ cacheDir });
  service.registerFetcher(createFetcher(scenario));
  const config = { apiKey: MARKERS.key, baseURL, timeout: 5000 };

  try {
    // The wired background path, then the two callers that see the propagated failure.
    await refreshProviderModelsInBackground(
      scenario.provider,
      { apiKey: config.apiKey, baseURL } as Parameters<typeof refreshProviderModelsInBackground>[1],
      service
    );
    await service.refreshAllProviders({ [scenario.provider]: config });

    let propagatedError = "";
    try {
      await service.refreshProvider(scenario.provider, config);
    } catch (error) {
      propagatedError = error instanceof Error ? error.message : String(error);
    }

    // The supported lookup, only after success: after a failure it would refresh again.
    let lookedUpModelIds: string[] = [];
    if (scenario.kind === "success") {
      const completion = new DefaultAICompletionService({
        loadConfiguration: async () => ({
          resolved: { ai: { providers: { [scenario.provider]: { ...config, enabled: true } } } },
        }),
      });
      lookedUpModelIds = (await completion.getAvailableModels(scenario.provider)).map((m) => m.id);
    }

    const stored = (await service.getCacheMetadata()).providers[scenario.provider];
    const metadataFile = String(await readFile(join(cacheDir, ".cache-metadata.json"), "utf-8"));
    const lastError = stored?.lastError;
    const count = (marker: string) => metadataFile.split(marker).length - 1;

    const result = {
      secondServerGotPort,
      failed: propagatedError !== "",
      propagatedCarriesStatusText: propagatedError.includes(MARKERS.status),
      lastFetchSuccessful: stored?.lastFetchSuccessful ?? null,
      lastErrorType: typeof lastError,
      lastErrorLength: lastError?.length ?? 0,
      lastErrorHas500: lastError?.includes("HTTP 500") ?? false,
      lastErrorHas503: lastError?.includes("HTTP 503") ?? false,
      cachedModels: (await service.getCachedModels(scenario.provider)).length,
      lookedUpModelIds,
      metadataMarkers: {
        key: count(MARKERS.key),
        query: count(MARKERS.query),
        status: count(MARKERS.status),
        body: count(MARKERS.body),
      },
    };
    process.stdout.write(`\n${RESULT_PREFIX}${JSON.stringify(result)}\n`);
  } finally {
    server.close();
    secondServer.close();
    await rm(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await run(JSON.parse(process.argv[2] ?? "") as ProbeScenario);
  process.exit(0);
}
