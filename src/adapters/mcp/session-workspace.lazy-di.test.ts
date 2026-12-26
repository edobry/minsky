/**
 * Integration regression test for mt#1799: MCP session-file tools must
 * resolve sessionProvider at dispatch time, not registration time.
 *
 * Simulates the start-command sequence:
 *   1. registerSessionWorkspaceTools(mapper, container)   // before init
 *   2. container.initialize()                              // later
 *   3. handler dispatch
 *
 * The bug pattern (eager DI) captures `container.has("sessionProvider") === false`
 * at step 1 and throws on step 3. The fix's thunk-based DI re-queries the
 * container at step 3, picking up the post-init provider.
 */
import { describe, test, expect } from "bun:test";
import { registerSessionWorkspaceTools } from "./session-workspace";

type CapturedHandler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

function makeFakeCommandMapper(): {
  mapper: { addCommand: (cmd: { name: string; handler: CapturedHandler }) => void };
  handlers: Map<string, CapturedHandler>;
} {
  const handlers = new Map<string, CapturedHandler>();
  return {
    mapper: {
      addCommand: (cmd) => {
        handlers.set(cmd.name, cmd.handler);
      },
    },
    handlers,
  };
}

/**
 * Minimal AppContainerInterface stand-in. `has` and `get` consult a mutable
 * `provider` field so we can simulate "before init" (provider is undefined)
 * vs "after init" (provider is a real-ish value) without exercising the full
 * tsyringe container.
 */
function makeFakeContainer(): {
  container: {
    has: (key: string) => boolean;
    get: (key: string) => unknown;
  };
  setSessionProvider: (provider: unknown) => void;
} {
  let provider: unknown = undefined;
  return {
    container: {
      has: (key: string) => key === "sessionProvider" && provider !== undefined,
      get: (key: string) => {
        if (key !== "sessionProvider") throw new Error(`unexpected key ${key}`);
        return provider;
      },
    },
    setSessionProvider: (p) => {
      provider = p;
    },
  };
}

describe("session.list_directory", () => {
  const sessionId = "test-workspace";
  const root = "/fake/workspace";
  const nested = "src";
  const sourceFile = "index.ts";
  const entry = (name: string, directory = false) => ({ name, isDirectory: () => directory });

  function setup() {
    const { mapper, handlers } = makeFakeCommandMapper();
    const { container, setSessionProvider } = makeFakeContainer();
    const reads: string[] = [];
    const readDirectory = async (path: string) => {
      reads.push(path);
      if (path === root) return [entry("README.md"), entry(nested, true)];
      if (path === `${root}/${nested}`) {
        return [entry(sourceFile), entry(".hidden"), entry("lib", true), entry(".cache", true)];
      }
      throw new Error("Unexpected directory");
    };
    registerSessionWorkspaceTools(mapper as never, container as never, undefined, readDirectory);
    setSessionProvider({
      getSession: async (id: string) => (id === sessionId ? { sessionId } : undefined),
      getRepoPath: async () => root,
    });
    const list = handlers.get("session.list_directory");
    if (!list) throw new Error("Directory listing handler was not registered");
    return { list, reads };
  }

  test("omitting path lists the same workspace root as an explicit dot", async () => {
    const { list } = setup();
    const expected = {
      success: true,
      session: sessionId,
      path: ".",
      resolvedPath: "",
      files: ["README.md"],
      directories: [nested],
      totalEntries: 2,
    };

    expect(await list({ sessionId })).toMatchObject(expected);
    expect(await list({ sessionId, path: "." })).toMatchObject(expected);
  });

  test("lists only the nested children and includes hidden entries on request", async () => {
    const { list } = setup();
    const args = { sessionId, path: nested };

    expect(await list(args)).toMatchObject({
      success: true,
      path: nested,
      resolvedPath: nested,
      files: [sourceFile],
      directories: ["lib"],
      totalEntries: 2,
    });
    expect(await list({ ...args, showHidden: true })).toMatchObject({
      success: true,
      path: nested,
      resolvedPath: nested,
      files: [".hidden", sourceFile],
      directories: [".cache", "lib"],
      totalEntries: 4,
    });
  });

  test("rejects an outside path before reading any entries", async () => {
    const { list, reads } = setup();

    const result = await list({ sessionId, path: "../outside" });

    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("resolves outside"),
    });
    expect(result).not.toHaveProperty("files");
    expect(result).not.toHaveProperty("directories");
    expect(reads).toEqual([]);
  });

  test("an explicit null is invalid and does not select the root", async () => {
    const { list, reads } = setup();

    expect(await list({ sessionId, path: null })).toMatchObject({ success: false });
    expect(reads).toEqual([]);
  });

  test("an omitted path is reported as dot when the workspace is missing", async () => {
    const { list, reads } = setup();
    const missing = "missing-workspace";

    expect(await list({ sessionId: missing })).toMatchObject({
      success: false,
      details: { session: missing, path: "." },
    });
    expect(reads).toEqual([]);
  });
});

describe("registerSessionWorkspaceTools — lazy DI (mt#1799)", () => {
  test("session.read_file handler does NOT throw the eager-DI error after container init", async () => {
    const { mapper, handlers } = makeFakeCommandMapper();
    const { container, setSessionProvider } = makeFakeContainer();

    // Step 1: register BEFORE the container has sessionProvider. This is the
    // failure-mode setup — the bug captured undefined here and held forever.
    expect(container.has("sessionProvider")).toBe(false);
    registerSessionWorkspaceTools(mapper as never, container as never);

    // Step 2: simulate container.initialize() resolving sessionProvider.
    // The shape doesn't have to be real — we just need it to be non-undefined
    // so the thunk no longer returns undefined. The handler will fail later
    // (no real session DB, no real workspace) but with a DIFFERENT error.
    setSessionProvider({ getSession: () => Promise.resolve(undefined) });

    // Step 3: dispatch the handler.
    const handler = handlers.get("session.read_file");
    if (!handler) throw new Error("session.read_file handler not registered");

    // Handlers in session-workspace.ts wrap their bodies in try/catch and
    // return error response objects rather than throwing, so we need to
    // inspect BOTH possible failure surfaces: a thrown exception (rare) AND
    // the returned object's error field (typical). PR #1088 R1 caught that
    // looking at only the throw path can give a false-green pass.
    let caught: Error | undefined;
    let result: Record<string, unknown> | undefined;
    try {
      result = await handler({
        sessionId: "any-session-id",
        path: "package.json",
        should_read_entire_file: true,
      });
    } catch (e) {
      caught = e as Error;
    }

    // The handler may still fail because we have no real session storage,
    // but it MUST NOT surface the SessionPathResolver-requires-a-sessionProvider
    // error on EITHER path — that's the eager-DI bug we fixed.
    const haystack = JSON.stringify({
      thrown: caught?.message ?? "",
      returned: result ?? {},
    });
    expect(haystack).not.toContain("SessionPathResolver requires a sessionProvider");
  });

  test("the eager-DI bug pattern would have failed (sanity check on the test setup)", async () => {
    // Sanity: confirm the test setup is exercising the right sequence. If we
    // call registerSessionWorkspaceTools with NO sessionProvider available and
    // then dispatch WITHOUT ever calling setSessionProvider, the handler should
    // surface the lazy-resolver's diagnostic error (cause: thunk returned
    // undefined). This both proves the test wiring is correct AND that the
    // diagnostic-error path from mt#1799's spec fires.
    const { mapper, handlers } = makeFakeCommandMapper();
    const { container } = makeFakeContainer();

    registerSessionWorkspaceTools(mapper as never, container as never);

    const handler = handlers.get("session.read_file");
    if (!handler) throw new Error("session.read_file handler not registered");
    const result = await handler({
      sessionId: "any",
      path: "any",
      should_read_entire_file: true,
    });

    // Handlers in this module return an error response object rather than
    // throwing; the diagnostic Cause: should appear in result.error.
    const errorString = JSON.stringify(result);
    expect(errorString).toContain("stored provider thunk returned undefined");
  });
});
