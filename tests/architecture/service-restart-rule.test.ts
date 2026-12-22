/**
 * A local service restarts for a merge only when it loads one of the changed files, on this
 * checkout: the services' real start files, imports, migrations and manifests.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { filesThatRestart } from "@minsky/domain/deployment/restart-rule";
import { filesThatStaleTheReviewer } from "@minsky/domain/deployment/reviewer-restart-rule";
import { filesThatStaleTheOpsDaemon } from "../../src/commands/ops/staleness-exit";
import { StalenessDetector } from "../../src/mcp/staleness-detector";

const REPO_ROOT = join(import.meta.dir, "..", "..");
/** Imported by modules the services import, not by the services themselves. */
const INDIRECT_IMPORT = "packages/domain/src/errors/base-errors.ts";

/** Whether the Minsky server, started from this checkout, restarts for these changed files. */
async function mcpDaemonRestartsFor(changed: string[]): Promise<boolean> {
  let headReads = 0;
  const detector = new StalenessDetector(REPO_ROOT, (cmd) => {
    if (cmd === "git rev-parse HEAD") return headReads++ === 0 ? "started" : "moved";
    return changed.map((file) => `${file}\0`).join("");
  });
  detector.getStaleWarning();
  await detector.settled();
  return detector.isCurrentlyStale();
}

describe("a merge that changes only files the service does not load", () => {
  test("the reviewer keeps running", () => {
    expect(
      filesThatStaleTheReviewer([
        "packages/domain/src/setup/hook-provisioning.ts",
        "packages/domain/src/errors/network-errors.test.ts",
        "services/reviewer/src/server.test.ts",
        "services/reviewer/README.md",
        "services/reviewer/Dockerfile",
        "packages/domain/src/rules/corpus/json-parsing.mdc",
        "package.json",
        "infra/index.ts",
      ])
    ).toEqual([]);
  });

  test("the Minsky server keeps running", async () => {
    expect(
      await mcpDaemonRestartsFor([
        "src/commands/ops/loop-host.ts",
        "src/cockpit/server.ts",
        "src/cockpit/web/App.tsx",
        "src/mcp/server.test.ts",
        "src/cockpit/CLAUDE.md",
        "package.json",
        "bun.lock",
      ])
    ).toBe(false);
  });

  test("the ops daemon keeps running", () => {
    expect(
      filesThatStaleTheOpsDaemon(
        ["src/commands/mcp/start-command.ts", "src/mcp/shim/entry.ts", "src/cockpit/CLAUDE.md"],
        REPO_ROOT
      )
    ).toEqual([]);
  });
});

describe("a merge that changes a file the service loads", () => {
  test("the reviewer restarts for its own code, an indirect import and what it reads at run time", () => {
    const files = [
      "services/reviewer/src/server.ts",
      "services/reviewer/scripts/local-start.ts",
      INDIRECT_IMPORT,
      "packages/shared/src/safe-truncate.ts",
      // Read, not imported. The first does not exist yet: it is what a merge would add.
      "services/reviewer/migrations/pg/9999_new.sql",
      "services/reviewer/migrations/pg/meta/_journal.json",
      "packages/domain/src/storage/migrations/pg/9999_new.sql",
      "services/reviewer/package.json",
      "packages/domain/package.json",
      "tsconfig.json",
      "bun.lock",
    ];
    expect(filesThatStaleTheReviewer(files)).toEqual(files);
  });

  test("the Minsky server restarts", async () => {
    expect(await mcpDaemonRestartsFor(["src/mcp/server.ts"])).toBe(true);
    const files = [
      "src/adapters/shared/commands/index.ts",
      INDIRECT_IMPORT,
      "packages/domain/src/storage/migrations/pg/9999_new.sql",
      "packages/domain/src/rules/corpus/json-parsing.mdc",
      "services/reviewer/deploy.config.ts",
    ];
    expect(filesThatRestart("minsky-mcp", files, REPO_ROOT)).toEqual(files);
  });

  test("the ops daemon restarts", () => {
    const files = ["src/commands/ops/loop-host.ts", INDIRECT_IMPORT, "package.json", "bun.lock"];
    expect(filesThatStaleTheOpsDaemon(files, REPO_ROOT)).toEqual(files);
  });
});
