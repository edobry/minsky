/**
 * Child process for `provider-error-terminal.test.ts` (mt#5779, mt#5780, mt#6146).
 *
 * Also hands the CLI error handler real database errors and coded errors that are not from a
 * database, to see which of them it heads "Database error".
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
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

import { DefaultAICompletionService } from "@minsky/domain/ai/completion-service";
import { DefaultAIConfigurationService } from "@minsky/domain/ai/config-service";
import { DefaultModelCacheService } from "@minsky/domain/ai/model-cache/cache-service";
import { AnthropicModelFetcher } from "@minsky/domain/ai/model-cache/fetchers/anthropic-fetcher";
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
  /** `cache-all` is the cache service's own bulk refresh, with the thrown failure. */
  kind:
    | "refresh-single"
    | "refresh-all"
    | "thrown"
    | "cache-all"
    | "stream"
    | "complete"
    | "cli-error";
  /** The listing request is aborted, as its time limit would abort it. */
  abortListing?: boolean;
  /** Listing response status for the refresh kinds. */
  status?: number;
  statusText?: string;
  /** For the refresh kinds: the connection check fails before any listing. */
  rejectValidation?: boolean;
  /** For `thrown`: the message of an error with no HTTP status. */
  message?: string;
  /** For `thrown`: the runtime's name or code on that error. */
  errorName?: string;
  errorCode?: string;
  /** A file stands where the cache folder belongs, so nothing can be cached. */
  blockCacheDir?: boolean;
  /** For `complete`: the body of the provider's HTTP error, sent with `status`. */
  body?: Record<string, unknown>;
  /** For `cli-error`: which error to hand to the CLI. */
  cliError?: CliErrorKind;
  provider?: "morph" | "anthropic";
  /** For `stream`: the error payload the provider sends inside its 200 response. */
  event?: Record<string, unknown>;
  terminal?: boolean;
}

export type CliErrorKind =
  | "coded"
  | "socket"
  | "postgres"
  | "postgres-wrapped"
  | "postgres-deep"
  | "drizzle-unreachable"
  | "driver-connection"
  | "sqlite";

const DUPLICATE = { message: "duplicate key value", code: "23505", severity: "ERROR" };

/** A port that was free a moment ago, so a connection to it is refused. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

async function cliFailure(kind: CliErrorKind): Promise<unknown> {
  const serverError = () => Object.assign(new postgres.PostgresError(DUPLICATE.message), DUPLICATE);
  switch (kind) {
    case "coded":
      return Object.assign(new Error("the provider refused"), { code: "COMPLETION_ERROR" });
    case "socket":
      return Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
    case "postgres":
      return serverError();
    case "postgres-wrapped":
      return new Error("Failed to save the task", { cause: serverError() });
    case "postgres-deep":
      return new Error("Failed to save the task", {
        cause: new Error("the repository failed", { cause: serverError() }),
      });
    case "driver-connection":
      return Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
    case "drizzle-unreachable": {
      const port = await closedPort();
      const client = postgres({ host: "127.0.0.1", port, user: "u", database: "d", max: 1 });
      try {
        await drizzle(client).execute(sql`select 1`);
      } catch (error) {
        return error;
      } finally {
        await client.end({ timeout: 0 });
      }
      throw new Error("the closed port accepted a connection");
    }
    case "sqlite": {
      const database = new Database(":memory:");
      try {
        database.run("select * from no_such_table");
      } catch (error) {
        return error;
      } finally {
        database.close();
      }
      throw new Error("the broken statement ran");
    }
  }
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
  let sent = 0;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1") {
      return Promise.reject(new Error("probe refused a request outside loopback"));
    }
    // The connection check goes through; the listing after it is cut off.
    sent += 1;
    if (scenario.abortListing && sent === 2) {
      return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    }
    return realFetch(input, init);
  }) as typeof fetch;
  if (scenario.terminal) {
    Object.defineProperty(process.stderr, "isTTY", { value: true });
  }

  if (scenario.kind === "cli-error") {
    await rm(home, { recursive: true, force: true });
    handleCliError(await cliFailure(scenario.cliError ?? "coded"));
  }

  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    if (scenario.kind === "stream") return sendEventStream(response, scenario);
    if (scenario.kind === "complete") {
      response.writeHead(scenario.status ?? 500, { "content-type": "application/json" });
      response.end(JSON.stringify(scenario.body));
      return;
    }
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
  cacheService.registerFetcher(new AnthropicModelFetcher());
  if (scenario.blockCacheDir) {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, ".cache"), "");
  }
  if (scenario.kind === "thrown" || scenario.kind === "cache-all") {
    cacheService.registerFetcher({
      provider,
      validateConnection: async () => true,
      fetchModels: async () => {
        if (scenario.blockCacheDir) return [];
        throw Object.assign(
          new Error(scenario.message),
          scenario.errorName ? { name: scenario.errorName } : {},
          scenario.errorCode ? { code: scenario.errorCode } : {}
        );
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
    if (scenario.kind === "complete") {
      const completion = new DefaultAICompletionService(configuration);
      await completion.complete({ provider, prompt: "synthetic prompt" });
    } else if (scenario.kind === "stream") {
      const completion = new DefaultAICompletionService(configuration);
      // Drained: the failure is what matters.
      await Array.fromAsync(completion.stream({ provider, prompt: "synthetic prompt" }));
    } else if (scenario.kind === "cache-all") {
      await cacheService.refreshAllProviders({ [provider]: { apiKey: MARKERS.key } });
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
