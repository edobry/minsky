import { describe, expect, test } from "bun:test";
import { installedRuntime, interpreterSearchPath } from "./typecheck-inputs";
import {
  runWithProof,
  splitTypecheckOutput,
  type ProofStore,
  type TypecheckRequest,
} from "./typecheck-proof";

const root = "/work";
const checker = "/work/node_modules/.bin/tsgo";
const request: TypecheckRequest = {
  root,
  checker,
  args: ["--noEmit", "--checkers", "2"],
  waitUntil: 42,
  caller: "validation",
};
const listing = "/work/consumer.ts\n/work/global.d.ts\n";
const footer = "Files: 2\nLines: 31\nTotal time: 0.15s\n";
const trace = [
  "======== Resolving module './global' from '/work/consumer.ts'. ========",
  "File '/work/global.d.ts' exists.",
  "======== Module name './global' was successfully resolved to '/work/global.d.ts'. ========",
  "",
].join("\n");
const output = { stdout: trace + listing + footer, stderr: "" };

function fixture() {
  let generation = "first";
  let saved = "";
  const checks: boolean[] = [];
  const store: ProofStore = {
    lock: async () => () => {},
    read: () => saved,
    write: (_, value) => {
      saved = value;
    },
    fingerprint: () => generation,
    now: () => 10,
  };
  function run(input = request, report: typeof output | null = output) {
    return runWithProof(store, input, async (record) => {
      checks.push(Boolean(record));
      if (report) record?.save(report);
    });
  }
  return {
    store,
    run,
    checks,
    corrupt: () => {
      saved = saved.slice(0, -2);
    },
    change: () => {
      generation = "second";
    },
  };
}

describe("interpreter search for local type checks", () => {
  test("recognizes only versioned native fnm and nvm layouts under the account home", () => {
    const home = "/Users/dev";
    const fnm = `${home}/.local/share/fnm/node-versions`;
    const target = `${fnm}/v23.4.0/installation/bin/node`;
    expect(installedRuntime(target, home)).toBe(true);
    expect(installedRuntime(`${home}/.nvm/versions/node/v23.4.0/bin/node`, home)).toBe(true);
    expect(installedRuntime("/opt/homebrew/Cellar/node/23.4.0/bin/node", home)).toBe(true);
    expect(installedRuntime(target, "/Users/other")).toBe(false);
    expect(installedRuntime(`${fnm}/current/installation/bin/node`, home)).toBe(false);
    expect(installedRuntime(`${fnm}/v23.4.0/bin/node`, home)).toBe(false);
    expect(installedRuntime(`${home}/.nvm/versions/node/v23.4.0/installation/bin/node`, home)).toBe(
      false
    );
    expect(installedRuntime(`${home}/.local/share/fnm/shims/node`, home)).toBe(false);
  });

  test.each([undefined, "", ":/bin", "/bin:", "/bin::/usr/bin", ".", "tools:/bin", "/bin:../bin"])(
    "refuses a missing or working-directory-dependent search path %p",
    (PATH) => {
      expect(interpreterSearchPath({ PATH })).toBeUndefined();
    }
  );

  test("accepts absolute entries with spaces unless the runtime has loader overrides", () => {
    const PATH = "/opt/tool chain/bin:/usr/bin";
    expect(interpreterSearchPath({ PATH })).toBe(PATH);
    expect(interpreterSearchPath({ PATH, NODE_OPTIONS: "--require ./init" })).toBeUndefined();
    expect(interpreterSearchPath({ PATH, NODE_PATH: "/opt/modules" })).toBeUndefined();
    expect(interpreterSearchPath({ PATH, LD_PRELOAD: "custom.so" })).toBeUndefined();
    expect(interpreterSearchPath({ PATH, DYLD_LIBRARY_PATH: "/opt/native" })).toBeUndefined();
  });
});

describe("local typecheck proof", () => {
  test("only removes an independently counted compiler list, preserving diagnostics", () => {
    const diagnostic = "/work/consumer.ts(7,8): error TS2322: wrong type\n";
    expect(splitTypecheckOutput(diagnostic + listing + footer)).toEqual({
      diagnostics: diagnostic,
      files: ["/work/consumer.ts", "/work/global.d.ts"],
    });
    expect(splitTypecheckOutput(trace + diagnostic + listing + footer).diagnostics).toBe(
      diagnostic
    );
    const warning = "checker warning\n";
    const quoted = `${diagnostic.replace("consumer", "consumer's")}detail ========\n`;
    expect(splitTypecheckOutput(warning + trace + quoted + listing + footer).diagnostics).toBe(
      warning + quoted
    );
    for (const stdout of [listing, `/work/global.d.ts\n${footer}`, `${listing}Files: 2\n`]) {
      expect(splitTypecheckOutput(stdout)).toEqual({ diagnostics: stdout });
    }
  });

  test("shares a clean success only with the same workspace, binary, project and argv", async () => {
    const { run, checks } = fixture();
    await run();
    await run();
    expect(checks).toEqual([true]);
    for (const change of [
      { root: "/another" },
      { checker: "/another/checker" },
      { args: [...request.args, "-p", "other.json"] },
      { args: ["--noEmit"] },
    ]) {
      await run({ ...request, ...change });
    }
    expect(checks).toHaveLength(5);
  });

  test("separates successful validation from a commit selecting a different interpreter", async () => {
    const { run, checks, store } = fixture();
    const original = "/first/node";
    store.interpreter = original;
    store.ancestors = () => ({ interpreter: original, identity: "unchanged" });
    await run();
    await run({ ...request, caller: "commit" });
    expect(checks).toEqual([true]);
    store.interpreter = "/other/node";
    await run({ ...request, caller: "commit" });
    expect(checks).toEqual([true, false]);
    // The interpreter has changed before admission. No new evidence may be published.
    await run();
    expect(checks).toEqual([true, false, false]);
  });

  test.each(["lock", "read", "write"])(
    "a launcher change during %s prevents reuse",
    async (phase) => {
      const { store, run, checks } = fixture();
      const interpreter = "/first/node";
      store.interpreter = interpreter;
      let identity = "original";
      store.ancestors = () => ({ interpreter, identity });
      if (phase !== "write") await run();
      const fingerprint = store.fingerprint;
      if (phase === "lock") {
        store.lock = async () => {
          identity = "changed";
          return () => {};
        };
      } else {
        store.fingerprint = (...args) => {
          identity = "changed";
          return fingerprint(...args);
        };
      }
      if (phase === "write") {
        await run();
        identity = "original";
        store.fingerprint = fingerprint;
      }
      await run({ ...request, caller: "commit" });
      expect(checks).toEqual([true, false]);
    }
  );

  test("checks optional targets in full without taking a proof lock or collecting inventory", async () => {
    const { run, checks, store } = fixture();
    let locks = 0;
    store.lock = async () => {
      locks++;
      return () => {};
    };
    const scripts = { ...request, args: [...request.args, "-p", "tsconfig.scripts.json"] };
    await run(scripts);
    await run(scripts);
    expect(checks).toEqual([false, false]);
    expect(locks).toBe(0);
  });

  test("checks again after corruption, incomplete output, warnings or failure", async () => {
    const { run, checks, corrupt } = fixture();
    await run();
    corrupt();
    await run(request, null);
    await run(request, { ...output, stdout: "" });
    await run(request, { ...output, stdout: "/outside/file.ts\n" });
    await run(request, { ...output, stderr: "warning" });
    await run();
    expect(checks).toHaveLength(6);
  });

  test("checks after a stamp changes, including a restored edit during the run", async () => {
    const { store, run, change, checks } = fixture();
    await run();
    change();
    store.fingerprint = (_request, _files, started) => (started <= 10 ? undefined : "second");
    await run();
    store.now = () => 20;
    await run();
    await run();
    expect(checks).toEqual([true, true, true]);
  });

  test("never trusts missing or external native resolution evidence", async () => {
    const { run, checks } = fixture();
    for (const evidence of [
      "",
      trace.replace("File '/work", "File '/outside"),
      trace.replace("File '/work", "File '/work/.git"),
    ]) {
      await run(request, { stdout: evidence + listing + footer, stderr: "" });
    }
    await run();
    await run();
    expect(checks).toEqual([true, true, true, true]);
  });

  test("a missing resolution footer cannot publish even with a complete file count", async () => {
    const { run, checks } = fixture();
    const unclosed = trace.slice(0, trace.lastIndexOf("======== Module name"));
    await run(request, { stdout: unclosed + trace + listing + footer, stderr: "" });
    await run();
    expect(checks).toEqual([true, true]);
  });

  test("a waiter validates the current inputs after the holder publishes", async () => {
    const { store, run, change, checks } = fixture();
    const waiting = Promise.withResolvers<void>();
    let locks = 0;
    store.lock = async (key, until) => {
      expect(key).toBeString();
      expect(until).toBe(request.waitUntil);
      if (++locks > 1) await waiting.promise;
      return () => waiting.resolve();
    };
    await Promise.all([run(), run()]);
    expect(checks).toHaveLength(1);
    store.lock = async () => {
      change();
      return () => {};
    };
    await run();
    expect(checks).toHaveLength(2);
  });

  test("no lock or broken storage falls back, a killed checker throws once and unlocks", async () => {
    const { store, checks, run } = fixture();
    store.lock = async () => undefined;
    await run();
    store.lock = async () => {
      throw new Error("unavailable");
    };
    await run();
    expect(checks).toEqual([false, false]);
    let releases = 0;
    store.lock = async () => () => {
      releases++;
    };
    const failed = runWithProof(store, request, async () => {
      throw new Error("SIGKILL");
    });
    await expect(failed).rejects.toThrow("SIGKILL");
    expect(releases).toBe(1);
    await run();
    expect(checks).toHaveLength(3);
  });
});
