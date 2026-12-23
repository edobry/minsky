/**
 * Shared helpers for cockpit web tests (mt#5409).
 *
 * Replaces the per-file `createTestQueryClient` copies and the plain
 * `{ ok, json }` `jsonResponse` stub.
 */
import { QueryClient } from "@tanstack/react-query";

export interface TestQueryClientOptions {
  /**
   * When set, `queries.gcTime` is applied. Omitted by default, which leaves
   * TanStack's own default cache lifetime in place.
   */
  gcTime?: number;
  /** When true, `mutations: { retry: false }` is also applied. */
  disableMutationRetry?: boolean;
}

/**
 * Build a QueryClient for tests. With no arguments the options are
 * `{ queries: { retry: false } }`; the other two shapes used across the suite are
 * `{ gcTime: 0 }` and `{ gcTime: 0, disableMutationRetry: true }`.
 */
export function createTestQueryClient(options: TestQueryClientOptions = {}): QueryClient {
  const queries: { retry: false; gcTime?: number } = { retry: false };
  if (options.gcTime !== undefined) queries.gcTime = options.gcTime;
  return new QueryClient({
    defaultOptions: options.disableMutationRetry
      ? { queries, mutations: { retry: false } }
      : { queries },
  });
}

/** Plain `{ ok, json }` fetch-response stub cast to `Response`. */
export function jsonResponse(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}
