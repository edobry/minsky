/* eslint-disable custom/no-real-fs-in-tests -- the cockpit daemon's rule lives in Rust; reading that source is the only way to fail when it and the TypeScript copy differ */
/**
 * Each daemon's restart rule and its status card's verdict must agree (mt#5532).
 * The card side is the real `createCheckoutStalenessCheck` over an in-memory
 * checkout; the daemon side is the daemon's own staleness watcher.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import cockpitDeployment from "../../../services/cockpit/deploy.config";
import { StalenessExit } from "../../../services/reviewer/src/staleness-exit";
import { OpsStalenessExit } from "../../commands/ops/staleness-exit";
import { StalenessDetector } from "../../mcp/staleness-detector";
import {
  COCKPIT_EXCLUDED_DIRS,
  COCKPIT_MODULE_EXTENSIONS,
  COCKPIT_TEST_EXTENSIONS,
  EDITOR_TEMP_PREFIXES,
  EDITOR_TEMP_SUFFIXES,
  filesThatRestartTheCockpitDaemon,
} from "./restart-rules";
import { describeDeclaredTarget } from "./declared-target";
import { createCheckoutStalenessCheck, createServiceRuntimeReader } from "./service-runtime";

const RUNNING = "a".repeat(40);
const HEAD = "b".repeat(40);
/** This checkout: the rules follow the services' imports in it. */
const CHECKOUT = join(import.meta.dir, "..", "..", "..");
const BOUND_SECONDS = 120;
const POLL_MS = 30_000;

const MANIFEST_ONLY = ["package.json"];
const EVALS_ONLY = ["evals/feasibility/run.ts", "evals/feasibility/README.md"];
const SOURCE_CHANGE = ["src/mcp/server.ts"];

/** The changed files of the merge that raised mt#5532. */
const OBSERVED_MERGE = [".github/workflows/ci.yml", ...EVALS_ONLY, ...MANIFEST_ONLY];

/**
 * For each service that restarts itself, a change it restarts for and changes it does not. Every
 * case follows the service's imports twice, so what does not count is one case.
 */
const SELF_RESTARTING: Record<string, { restartsFor: string[]; ignores: string[] }> = {
  "minsky-mcp": {
    restartsFor: SOURCE_CHANGE,
    ignores: [
      ...OBSERVED_MERGE,
      "bun.lock",
      "tsconfig.json",
      "src/mcp/server.test.ts",
      "src/cockpit/web/App.tsx",
      "src/commands/ops/loop-host.ts",
      "services/reviewer/src/server.ts",
      "infra/index.ts",
    ],
  },
  reviewer: {
    restartsFor: ["services/reviewer/src/server.ts"],
    ignores: [
      ...OBSERVED_MERGE,
      ...SOURCE_CHANGE,
      "services/reviewer/src/server.test.ts",
      ".github/workflows/deploy-reviewer.yml",
      "infra/index.ts",
    ],
  },
  "minsky-ops": {
    restartsFor: MANIFEST_ONLY,
    ignores: [...EVALS_ONLY, "src/commands/mcp/start-command.ts", "docs/architecture.md"],
  },
};

function cardCheck(service: string, changed: string[], platform: string | null = "local") {
  return createCheckoutStalenessCheck(service, async () => ({
    platform,
    head: async () => HEAD,
    contains: async () => false,
    changedFiles: async () => changed,
    root: CHECKOUT,
  }));
}

async function cardSaysBehind(service: string, changed: string[]): Promise<boolean> {
  return (await cardCheck(service, changed)(RUNNING)).state === "behind";
}

/** The MCP daemon, run from this checkout, over a fake git. */
async function mcpDaemonRestarts(changed: string[]): Promise<boolean> {
  let revParses = 0;
  const detector = new StalenessDetector(CHECKOUT, (cmd) => {
    if (cmd === "git rev-parse HEAD") return revParses++ === 0 ? RUNNING : HEAD;
    return changed.map((file) => `${file}\0`).join("");
  });
  detector.getStaleWarning();
  await detector.settled();
  return detector.isCurrentlyStale();
}

const quietLog = { info: () => {}, warn: () => {} };

async function watcherRestarts(
  Watcher: typeof StalenessExit | typeof OpsStalenessExit,
  changed: string[]
): Promise<boolean> {
  let requested = false;
  const watcher = new Watcher({
    startCommit: RUNNING,
    inflightCount: () => 0,
    onPending: () => {},
    requestExit: () => {
      requested = true;
    },
    log: quietLog,
    repoRoot: CHECKOUT,
    env: {},
    readHead: () => HEAD,
    changedFiles: () => changed,
  });
  watcher.tick();
  await watcher.settled();
  watcher.tick();
  return requested;
}

const DAEMON_RESTARTS: Record<string, (changed: string[]) => Promise<boolean>> = {
  "minsky-mcp": mcpDaemonRestarts,
  reviewer: (changed) => watcherRestarts(StalenessExit, changed),
  "minsky-ops": (changed) => watcherRestarts(OpsStalenessExit, changed),
};

describe("the card's verdict is the daemon's verdict", () => {
  for (const [service, { restartsFor, ignores }] of Object.entries(SELF_RESTARTING)) {
    test(`${service}: both restart for ${restartsFor.join(", ")}`, async () => {
      expect(await DAEMON_RESTARTS[service]?.(restartsFor)).toBe(true);
      expect(await cardSaysBehind(service, restartsFor)).toBe(true);
    });

    test(`${service}: neither does for files it does not load`, async () => {
      expect(await DAEMON_RESTARTS[service]?.(ignores)).toBe(false);
      expect(await cardSaysBehind(service, ignores)).toBe(false);
    });
  }
});

/** Read the MCP or cockpit card twice, the second time past the restart bound. */
async function readPastTheBound(service: string, changed: string[]) {
  let now = 0;
  const reader = createServiceRuntimeReader({
    probe: async () => ({ ok: true, statusCode: 200, body: { commit: RUNNING } }),
    checkStaleness: cardCheck(service, changed),
    now: () => now,
    pollIntervalMs: POLL_MS,
  });
  const target = {
    processHealthUrl: "http://127.0.0.1:1/health",
    publicHealthUrl: null,
    restartCommand: null,
    restartExpectedWithinSeconds: BOUND_SECONDS,
  };
  await reader.read(target);
  now = BOUND_SECONDS * 1000 + POLL_MS + 1;
  return (await reader.read(target)).payload;
}

describe("the MCP card", () => {
  test("the merge that raised mt#5532 is current, with no anomaly", async () => {
    const payload = await readPastTheBound("minsky-mcp", OBSERVED_MERGE);
    expect(payload.checkout?.state).toBe("current");
    expect(payload.anomalies.restartOverdue).toBe(false);
  });

  test("a real source change still marks it behind and raises the anomaly after the bound", async () => {
    const payload = await readPastTheBound("minsky-mcp", SOURCE_CHANGE);
    expect(payload.checkout?.state).toBe("behind");
    expect(payload.anomalies.restartOverdue).toBe(true);
  });

  test("a hosted MCP service is compared by its deploy surface instead", async () => {
    const reading = await cardCheck("minsky-mcp", MANIFEST_ONLY, "railway")(RUNNING);
    expect(reading.state).toBe("behind");
  });
});

describe("the cockpit card follows the tray's backend watcher", () => {
  test("counts the source the watcher restarts for, and nothing else", async () => {
    for (const file of [
      "src/cockpit/server.ts",
      "src/mcp/server.ts",
      "src/generated/interceptor-catalog.json",
      "packages/domain/src/tasks/service.ts",
    ]) {
      expect(await cardSaysBehind("cockpit", [file])).toBe(true);
    }
    for (const file of [
      "package.json",
      "bun.lock",
      "tsconfig.json",
      "evals/feasibility/run.ts",
      "src/cockpit/web/App.tsx",
      "src/cockpit/server.test.ts",
      "packages/domain/src/transcripts/__fixtures__/sample.ts",
      "src/cockpit/CLAUDE.md",
      "src/.generated.ts",
      "src/#config.ts",
      ".github/workflows/deploy-reviewer.yml",
    ]) {
      expect(await cardSaysBehind("cockpit", [file])).toBe(false);
    }
    expect(filesThatRestartTheCockpitDaemon(SOURCE_CHANGE)).toEqual(SOURCE_CHANGE);
  });

  const watcher = readFileSync(
    join(import.meta.dir, "../../../cockpit-tray/src-tauri/src/watcher_backend.rs"),
    "utf8"
  );
  const rustStrings = (declaration: RegExp): string[] => {
    const body = declaration.exec(watcher)?.[1] ?? "";
    return [...body.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? "");
  };

  test("the copied lists match the watcher's", () => {
    expect([...COCKPIT_EXCLUDED_DIRS]).toEqual(
      rustStrings(/const BACKEND_WALK_EXCLUDES[^=]*=\s*\[([^\]]*)\]/)
    );
    expect([...COCKPIT_MODULE_EXTENSIONS]).toEqual(rustStrings(/const EXTS[^=]*=\s*\[([^\]]*)\]/));
    expect([...COCKPIT_TEST_EXTENSIONS]).toEqual(
      rustStrings(/const TEST_EXTS[^=]*=\s*\[([^\]]*)\]/)
    );
  });

  test("the copied editor-file exclusion matches the watcher's", () => {
    const predicate =
      /fn is_editor_temp_file[^{]*\{([^}]*)\}/.exec(
        readFileSync(
          join(import.meta.dir, "../../../cockpit-tray/src-tauri/src/watcher_web.rs"),
          "utf8"
        )
      )?.[1] ?? "";
    const literals = (method: string): string[] =>
      [...predicate.matchAll(new RegExp(`${method}\\(['"]([^'"]+)['"]\\)`, "g"))].map(
        (match) => match[1] ?? ""
      );
    expect([...EDITOR_TEMP_PREFIXES]).toEqual(literals("starts_with"));
    expect([...EDITOR_TEMP_SUFFIXES]).toEqual(literals("ends_with"));
    expect(watcher).toContain("is_backend_module_file(name) && !is_editor_temp_file(name)");
  });

  test("declares no restart bound, so a behind card raises no anomaly", () => {
    expect(describeDeclaredTarget(cockpitDeployment).restartExpectedWithinSeconds).toBeNull();
  });

  test("the watcher's roots are still src/ and packages/*/src", () => {
    expect(watcher).toContain('repo_root.join("src")\n}');
    expect(watcher).toContain('const WORKSPACE_PACKAGES_DIR: &str = "packages";');
    expect(watcher).toContain("let mut roots = vec![daemon_source_tree(repo_root)];");
    expect(watcher).toContain('.map(|e| e.path().join("src"))');
  });
});
