import { describe, test, expect } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import path from "path";

const ROOT = path.resolve(import.meta.dir, "../..");
const SRC = path.join(ROOT, "src");
const DOMAIN = path.join(ROOT, "packages/domain/src");

/** A directory of the tree, or a made-up source for the tests of the search itself. */
type SearchTarget = string | { source: string };

function sourceMatches(target: SearchTarget, pattern: string, options: string[] = []) {
  const dir = typeof target === "string" ? target : undefined;
  // A pipeline would report the final filter's exit status even if the search failed.
  const args = [
    "grep",
    "-nHE",
    ...options,
    ...(dir ? ["-r", "--include=*.ts", "--exclude=*.test.ts", "--exclude-dir=node_modules"] : []),
    ...(dir === SRC ? ["--exclude-dir=tests"] : []),
    pattern,
    ...(dir ? [dir] : []),
  ];
  // BSD grep can silently skip a missing root under --include. Require it at launch.
  const [command = "grep", ...rest] = args;
  const result = spawnSync(command, rest, {
    cwd: dir ?? ROOT,
    // Empty for a directory: with `-r` and a path, grep does not read it.
    input: typeof target === "string" ? "" : target.source,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.status === 1 && !result.stderr && !result.stdout) return [];
  if (result.status !== 0 || result.stderr) {
    const cause = result.error?.message ?? result.signal ?? result.status;
    throw new Error(`grep failed in ${dir ?? "a made-up source"} (${cause}): ${result.stderr}`);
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

/** Each banned name, with what to do in place of it. */
const BANNED: Record<string, string> = {
  defaultInstance: "build the instance in the composition root and pass it in",
  getAppContainer: "take the AppContainerInterface as a parameter",
  setAppContainer: "pass the container to the code that needs it",
  resolveProvider: 'pass the provider in, from container.get("persistence" or "sessionProvider")',
  createSessionDeps: 'use container.get("sessionDeps")',
  getSharedSessionProvider: 'use container.get("sessionProvider")',
  "session-provider-cache": 'use container.get("sessionProvider")',
};

/**
 * Lines naming `name` as a whole word, comment lines left out. It is a text search, so a
 * trailing comment or a string literal that holds the whole name is reported too.
 */
function bannedReferences(target: SearchTarget, name: string): string[] {
  return sourceMatches(target, name, ["-w"])
    .filter(({ text }) => !/^\s*(?:\/\/|\/\*|\*)/.test(text))
    .map(({ file, lineNumber, text }) => `${file}:${lineNumber}: ${text} -- ${BANNED[name]}`);
}

describe("DI enforcement", () => {
  describe("banned anti-patterns in production code", () => {
    for (const name of Object.keys(BANNED)) {
      test(`no '${name}' references outside comment lines`, () => {
        expect(bannedReferences(SRC, name)).toEqual([]);
      });
    }
  });

  describe("the banned-name search", () => {
    const reported = (source: string, name = "resolveProvider") =>
      bannedReferences({ source }, name).length;

    test("does not report a longer identifier that holds the name", () => {
      expect(reported("const a = resolveProviderForMadeUpWidget(input);")).toBe(0);
      expect(reported("const a = made_resolveProvider(input);")).toBe(0);
      for (const name of Object.keys(BANNED)) {
        expect(reported(`const a = ${name}MadeUpSuffix;`, name)).toBe(0);
      }
    });

    test("reports a direct call, also beside a longer identifier", () => {
      expect(reported("const d = resolveProvider(input);")).toBe(1);
      expect(reported("resolveProviderForWidget(resolveProvider(input));")).toBe(1);
      expect(reported("this.resolveProvider();")).toBe(1);
    });

    test("reports the banned module where an import names it", () => {
      const source = 'import { x } from "./session-provider-cache";';
      expect(reported(source, "session-provider-cache")).toBe(1);
    });

    test("skips a comment line, and still reports a trailing comment and a string", () => {
      expect(reported("// resolveProvider(input);")).toBe(0);
      expect(reported("   * resolveProvider(input)")).toBe(0);
      // Telling these from code needs a parser. They err towards a report, never a miss.
      expect(reported("run(); // resolveProvider(input)")).toBe(1);
      expect(reported('const c = "resolveProvider";')).toBe(1);
    });

    test("names the file, the line and what to do instead", () => {
      expect(bannedReferences({ source: "x();\nresolveProvider();" }, "resolveProvider")).toEqual([
        `(standard input):2: resolveProvider(); -- ${BANNED["resolveProvider"]}`,
      ]);
    });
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
