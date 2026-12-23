import { describe, test, expect } from "bun:test";
import { execFileSync } from "child_process";
import path from "path";

const ROOT = path.resolve(import.meta.dir, "../..");
const SRC = path.join(ROOT, "src");
const DOMAIN = path.join(ROOT, "packages/domain/src");

function sourceMatches(dir: string, pattern: string) {
  // A pipeline would report the final filter's exit status even if the search failed.
  const args = [
    "grep",
    "-rnHE",
    "--include=*.ts",
    "--exclude=*.test.ts",
    "--exclude-dir=node_modules",
    ...(dir === SRC ? ["--exclude-dir=tests"] : []),
    pattern,
    dir,
  ];
  // BSD grep can silently skip a missing root under --include. Require it at launch.
  const result = Bun.spawnSync(args, { cwd: dir, stderr: "pipe" });
  if (result.exitCode === 1 && !result.stderr.length && !result.stdout.length) return [];
  if (!result.success || result.stderr.length) {
    throw new Error(
      `grep failed in ${dir} (${result.signalCode ?? result.exitCode}): ${result.stderr}`
    );
  }

  return result.stdout
    .toString()
    .trimEnd()
    .split("\n")
    .map((line) => {
      const match = /^(.+?):(\d+):(.*)$/.exec(line);
      if (!match?.[1] || !match[2] || match[3] === undefined) {
        throw new Error(`Unexpected grep result: ${line}`);
      }
      return { file: match[1], lineNumber: Number(match[2]), text: match[3] };
    });
}

describe("DI enforcement", () => {
  describe("banned anti-patterns in production code", () => {
    const bannedPatterns = [
      "defaultInstance",
      "getAppContainer",
      "setAppContainer",
      "resolveProvider",
      "createSessionDeps",
      "getSharedSessionProvider",
      "session-provider-cache",
    ];

    for (const pattern of bannedPatterns) {
      test(`no '${pattern}' references outside comments`, () => {
        const violations = sourceMatches(SRC, pattern).filter(
          ({ text }) => !/^\s*(?:\/\/|\/\*|\*)/.test(text)
        );
        expect(violations).toEqual([]);
      });
    }
  });

  describe("domain singleton prevention", () => {
    const allowedSingletons = new Set([
      "gitOperationRegistry",
      "modularGitCommandsManager",
      "defaultLoader",
      "legacyConfig",
      "log",
      "EXEMPT_COMMANDS",
      "testConfigManager",
      // mt#2608: re-pointing this test at packages/domain/src (see comment
      // below) surfaced these three for the first time. Same class as
      // EXEMPT_COMMANDS above — plain readonly Set<string> constants, not
      // DI-managed singleton services.
      "HOSTED_SAFE_SESSION_COMMANDS",
      "KNOWN_TOP_LEVEL_KEYS",
      "HOOK_ONLY_ENV_VARS",
      // mt#3882 — the `operator-override` slice of HOOK_ONLY_ENV_VAR_CATEGORIES.
      // Same class as the entry above it.
      //
      // NOTE: this list duplicates `custom/no-domain-singleton`'s `allowedNames`
      // in `eslint.config.js` by hand, and nothing checks the two agree — adding
      // a constant there and not here fails only when this test runs. Left as-is
      // rather than fixed here: it is the same defect class mt#3882 exists to
      // retire, on a different pair of files, and folding it into this PR would
      // widen a scope the gate already bounded.
      "OPERATOR_OVERRIDE_ENV_VARS",
    ]);

    test("no export const x = new X() outside allowlist", () => {
      // mt#2108 moved the domain implementation to packages/domain/src;
      // src/domain now only holds a small calibration module (mt#2608).
      const unexpected = sourceMatches(DOMAIN, "export const .* = new ").filter(({ text }) => {
        const name = text.match(/export const (\w+)/)?.[1];
        return name && !allowedSingletons.has(name);
      });
      expect(unexpected).toEqual([]);
    });
  });

  describe("@injectable() decorator completeness", () => {
    test("all *Service/*Storage/*Adapter classes in domain have @injectable()", () => {
      const allowedMissing = new Set([
        "FakeGitService",
        "FakeTaskService",
        "MemoryVectorStorage",
        "SqliteStorage",
        "SessionMigrationService",
        // Error-handling utility classes (not DI services despite "Storage" in name)
        "StorageError",
        "StorageErrorClassifier",
        "StorageErrorRecovery",
        "StorageErrorMonitor",
        // mt#2608: re-pointing this test at packages/domain/src (mt#2108
        // moved the domain implementation there; this test previously
        // scanned the now-near-empty src/domain and silently found nothing)
        // surfaced these six pre-existing matches for the first time. All
        // six are constructed directly via `new X(...)` in production code
        // (session-merge-operations.ts, cockpit/server.ts,
        // adapters/shared/commands/{authorship,transcripts}.ts,
        // service-window-reaper.ts's own factory) — never resolved through
        // the tsyringe container — so @injectable() would be dead weight,
        // same rationale as the Storage* error-utility exceptions above.
        "AgentTranscriptIngestService",
        "AgentTranscriptService",
        "ServiceWindowReaper",
        // mt#2322/mt#2234: constructed directly via `new FollowUpService(db)`
        // in the cockpit follow-up sweeper / db-providers helper, never
        // resolved through the tsyringe container — same rationale as
        // AgentTranscriptIngestService above.
        "FollowUpService",
        // Error classes matching the loose "*Service*" substring pattern.
        "AmbiguousDeploymentServiceError",
        "NoDeploymentServicesError",
        "ServiceUnavailableError",
      ]);

      // mt#2108 moved the domain implementation to packages/domain/src;
      // src/domain now only holds a small calibration module (mt#2608).
      const classLines = sourceMatches(
        DOMAIN,
        "export class [[:alnum:]_]*(Service|Storage|Adapter)"
      );
      const missing: string[] = [];
      for (const { file, lineNumber, text } of classLines) {
        const className = text.match(/export class (\w+)/)?.[1];
        if (!className || allowedMissing.has(className)) continue;

        const prevLine =
          lineNumber > 1
            ? execFileSync("sed", ["-n", `${lineNumber - 1}p`, file], { encoding: "utf8" })
            : "";
        if (!prevLine.includes("@injectable()")) {
          missing.push(`${className} in ${file}:${lineNumber}`);
        }
      }

      expect(missing).toEqual([]);
    });
  });
});
