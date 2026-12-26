/**
 * mt#4938 PR #3615 R3 BLOCKING regression tests for `MinskyMCPServer.getProdStateTouchRefresher()`.
 *
 * Split into its own file rather than appended to the already near-the-1500-line-limit
 * `server.test.ts` (mt#2592's `max-lines` guard) — same pattern as this directory's other
 * `server-*.test.ts` siblings (`server-in-flight-tool-calls.test.ts`,
 * `server-response-size-guard.test.ts`, `server-tool-name-resolution.test.ts`).
 *
 * R2's version gated STARTING the dynamic import behind an already-true
 * `container.has("persistence")` check, and only attempted construction from inside the
 * import's own one-shot `.then` callback. If persistence became available only AFTER that
 * callback had already run and found it unavailable, no LATER `touch()` call ever got another
 * chance — the memoized promise permanently short-circuited any second attempt, silently
 * disabling SC1's tool-path trigger for the rest of the process's life.
 *
 * The fix: the import is kicked off unconditionally and only the PROMISE is memoized;
 * `container.has("persistence")` is re-asked, fresh, on every call until a refresher exists,
 * and an unavailable/failed construction attempt is never cached as a terminal outcome.
 *
 * `getProdStateTouchRefresher` is private; accessed via cast, mirroring `server.test.ts`'s own
 * existing pattern for `createConfiguredServer`/`triggerStaleSignal`/etc. The dynamic import is
 * the REAL module (not mocked) — constructing a `ProdStateTouchRefresher` does no I/O itself
 * (only calling `.touch()` on it would), so this is safe and faithful without needing to fake
 * the import. Await the real import promise before checking how persistence is retried.
 */
import { describe, test, expect } from "bun:test";
import { createTestServer } from "./test-support/create-test-server";

describe("getProdStateTouchRefresher (mt#4938 PR #3615 R3)", () => {
  type RefresherHandle = { touch: (nowMs?: number) => void };

  async function makeServer() {
    return createTestServer({
      name: "Test Server",
      version: "1.0.0",
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
  }

  /** Minimal fake satisfying only the two container methods this method reads. */
  function fakeContainer(server: Awaited<ReturnType<typeof makeServer>>, availableAfter = 0) {
    const calls = { has: 0, get: 0 };
    server.setContainer({
      has: () => ++calls.has > availableAfter,
      get: () => {
        calls.get += 1;
        return {};
      },
    } as unknown as Parameters<typeof server.setContainer>[0]);
    return calls;
  }

  function getRefresher(server: Awaited<ReturnType<typeof makeServer>>): RefresherHandle | null {
    return (
      server as unknown as { getProdStateTouchRefresher: () => RefresherHandle | null }
    ).getProdStateTouchRefresher();
  }

  function getModulePromise(server: Awaited<ReturnType<typeof makeServer>>): Promise<unknown> {
    const loading = (server as unknown as { prodStateBootRefreshModule?: Promise<unknown> })
      .prodStateBootRefreshModule;
    if (!loading) throw new Error("Missing prod-state refresher import");
    return loading;
  }

  async function loadRefresher(
    server: Awaited<ReturnType<typeof makeServer>>,
    calls: ReturnType<typeof fakeContainer>
  ) {
    // The first call starts the import. The server has already registered the
    // callback which stores the resolved module when this await resumes.
    expect(getRefresher(server)).toBeNull();
    const loading = getModulePromise(server);
    expect(loading).toBeDefined();
    expect(calls).toEqual({ has: 0, get: 0 });
    await loading;
    expect(calls).toEqual({ has: 0, get: 0 });
  }

  test("persistence unavailable for the first two has() checks, available on the third: constructed exactly once, then cached", async () => {
    const server = await makeServer();
    const calls = fakeContainer(server, 2);

    await loadRefresher(server, calls);
    expect(getRefresher(server)).toBeNull();
    expect(calls.has).toBe(1);
    expect(getRefresher(server)).toBeNull();
    expect(calls).toEqual({ has: 2, get: 0 });
    const refresher = getRefresher(server);
    const hasCallsAtConstruction = calls.has;

    expect(refresher).not.toBeNull();
    expect(typeof refresher?.touch).toBe("function");
    // Exactly two FALSE has() checks preceded the TRUE one that triggered construction —
    // never cached as "unavailable", each call re-asked fresh.
    expect(hasCallsAtConstruction).toBe(3);
    expect(calls).toEqual({ has: 3, get: 1 });

    // Cached from here on: the same reference comes back, and has() is not consulted again.
    const hasCallsBeforeSecondCall = calls.has;
    const second = getRefresher(server);
    expect(second).toBe(refresher);
    expect(calls).toEqual({ has: hasCallsBeforeSecondCall, get: 1 });
  });

  test("persistence available from the start: constructed once, on the first call after the import resolves", async () => {
    const server = await makeServer();
    const calls = fakeContainer(server);

    await loadRefresher(server, calls);
    const refresher = getRefresher(server);

    expect(refresher).not.toBeNull();
    // Exactly one has() check — true immediately, so the first call that reaches it (once
    // the import has resolved) constructs right away; no earlier calls ever reached has() at
    // all (mod was still unresolved), and no later call re-checks it once cached.
    expect(calls).toEqual({ has: 1, get: 1 });
  });

  test("the module import is triggered at most once per server instance", async () => {
    const server = await makeServer();
    const calls = fakeContainer(server);

    getRefresher(server);
    const promiseAfterFirstCall = getModulePromise(server);
    expect(promiseAfterFirstCall).toBeDefined();

    // A second call BEFORE the import resolves must not kick off a second import.
    getRefresher(server);
    expect(getModulePromise(server)).toBe(promiseAfterFirstCall);

    expect(calls).toEqual({ has: 0, get: 0 });
    await promiseAfterFirstCall;
    expect(calls).toEqual({ has: 0, get: 0 });
    // …and a call AFTER it has resolved (and the refresher is cached) must not either.
    expect(getRefresher(server)).not.toBeNull();
    expect(getModulePromise(server)).toBe(promiseAfterFirstCall);
  });
});
