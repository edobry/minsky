// eslint-disable-next-line custom/no-real-fs-in-tests -- staging and directory locks operate on actual private files
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- create a disposable staging directory
import { tmpdir } from "os";
import { basename, join } from "path";
import { migrationAssetDigest } from "@minsky/shared/native-asset-digest";
import { describe, expect, test } from "bun:test";
import {
  ATTEMPT,
  PREPARE_LIMIT_MS,
  cacheDirectory,
  linkedCli,
  readRecord,
  requestBuild,
} from "./cli-aot-cache";
import {
  nativeStepOptions,
  createRefreshSteps,
  refresh,
  type RefreshSteps,
} from "./cli-aot-refresh";
import { buildNativeReadAssets } from "./native-distribution-build";

const head = "b".repeat(40);
const candidate = "/private/minsky-candidate";
function scenario(overrides: Partial<RefreshSteps> = {}) {
  const log: string[] = [];
  const steps: RefreshSteps = {
    lock: () => {
      log.push("lock");
      return () => {
        log.push("release");
      };
    },
    revision: () => head,
    current: () => false,
    backoff: () => false,
    status: (value, phase) => {
      log.push(`${phase}:${value}`);
    },
    reserve: () => candidate,
    compile: (file, rev) => {
      log.push(`compile:${file}:${rev}`);
    },
    identity: () => "stamp",
    verify: (file) => {
      log.push(`verify:${file}`);
    },
    publish: (file, rev, stamp) => {
      log.push(`publish:${file}:${rev}:${stamp}`);
    },
    discard: (file) => {
      log.push(`discard:${file}`);
    },
    ...overrides,
  };
  return { log, steps };
}

describe("linked CLI preparation", () => {
  test("the compiler and both probes have hard limits, private input and no inherited output", () => {
    const compile = nativeStepOptions("compile", "/repo", "/cache");
    const probe = nativeStepOptions("probe", "/probe", "/probe");
    expect(compile.cwd).toBe("/repo");
    expect(compile.env.HOME).toBe("/cache");
    expect(compile.stdout).toBe("ignore");
    expect(compile.timeout).toBe(600_000);
    expect(probe.cwd).toBe("/probe");
    expect(probe.env.HOME).toBe("/probe");
    expect(probe.stdout).toBe("pipe");
    expect(probe.timeout).toBe(60_000);
    for (const opts of [compile, probe]) {
      expect(opts.killSignal).toBe("SIGKILL");
      expect(opts.stdin).toBe("ignore");
      expect(opts.stderr).toBe("ignore");
      expect(
        Object.keys(opts.env).every((key) =>
          ["PATH", "HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"].includes(key)
        )
      ).toBe(true);
    }
  });

  /* eslint-disable custom/no-real-fs-in-tests -- These three integration cases need the actual
     shipped asset tree and OS locks on private directories. Each owns its cleanup. */
  test("stages the migration payload, parser and shipped rules without generating other assets", () => {
    // The stager uses the filesystem Bun will actually embed.
    const assets = mkdtempSync(join(tmpdir(), "minsky-read-assets-"));
    try {
      const root = join(import.meta.dir, "../..");
      buildNativeReadAssets(root, assets);
      expect(readdirSync(assets).sort()).toEqual(["rules", "storage"]);
      expect(migrationAssetDigest(join(assets, "storage/migrations/pg"))).toBe(
        migrationAssetDigest(join(root, "packages/domain/src/storage/migrations/pg"))
      );
      expect(statSync(join(assets, "storage/libpg-query.wasm")).size).toBeGreaterThan(0);
      const rules = readdirSync(join(root, "packages/domain/src/rules/corpus")).filter((f) =>
        f.endsWith(".mdc")
      );
      expect(rules.length).toBeGreaterThan(0);
      expect(
        readdirSync(join(assets, "rules/corpus"))
          .filter((f) => f.endsWith(".mdc"))
          .sort()
      ).toEqual(rules.sort());
    } finally {
      rmSync(assets, { recursive: true, force: true });
    }
  });

  test("real workers coalesce, recover unpublished files and preserve the previous release on failure", () => {
    const root = mkdtempSync(join(tmpdir(), "minsky-worker-"));
    try {
      const dir = cacheDirectory(root, true);
      if (!dir) throw new Error("no private cache");
      const steps = createRefreshSteps(root, dir);
      const release = steps.lock();
      if (!release) throw new Error("failed to acquire uncontended lock");
      try {
        expect(createRefreshSteps(root, dir).lock()).toBeUndefined();
      } finally {
        release();
      }
      const compile = (file: string) => writeFileSync(file, "verified", { mode: 0o700 });
      const fixture = { ...steps, revision: () => head, compile, verify: () => {} };
      refresh(fixture);
      const selected = linkedCli.active(root, head);
      expect(selected).toBeString();
      if (!selected) throw new Error("Missing verified executable");
      expect(readRecord(dir, ATTEMPT)).toBe("");
      // A prior interrupted preparation left a binary but did not publish it.
      const orphan = steps.reserve();
      compile(orphan);
      writeFileSync(join(dir, "other"), "not managed");
      const next = "d".repeat(40);
      refresh({
        ...fixture,
        revision: () => next,
        verify: () => {
          throw Error("probe failed");
        },
      });
      expect(linkedCli.active(root, head)).toBe(selected);
      expect(linkedCli.backoff(root, next)).toBe(true);
      expect(readRecord(dir, ATTEMPT)).toContain("failed");
      expect(readdirSync(dir).sort()).toEqual(
        ["attempt.json", "current.json", basename(selected), "other"].sort()
      );
      const later = "e".repeat(40);
      refresh({ ...fixture, revision: () => later });
      expect(linkedCli.active(root, later)).toBeString();
      expect(linkedCli.active(root, head)).toBeUndefined();
      expect(readRecord(dir, ATTEMPT)).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a request is coalesced even if the detached helper never starts", () => {
    const root = mkdtempSync(join(tmpdir(), "minsky-no-builder-"));
    try {
      const dir = cacheDirectory(root, true);
      if (!dir) throw new Error("no private cache");
      let requests = 0;
      const launch = () => {
        requests++;
      };
      let nowMs = 10_000;
      const worker = createRefreshSteps(root, dir, () => nowMs);
      const release = worker.lock();
      if (!release) throw new Error("expected lock");
      try {
        requestBuild(root, head, launch, nowMs);
        expect(requests).toBe(0);
      } finally {
        release();
      }
      requestBuild(root, head, launch, nowMs);
      requestBuild(root, head, launch, nowMs);
      expect(requests).toBe(1);
      expect(linkedCli.backoff(root, head, nowMs)).toBe(true);
      expect(worker.backoff(head)).toBe(false);
      nowMs += 100;
      worker.status(head, "failed");
      expect(worker.backoff(head)).toBe(true);
      requestBuild(root, head, launch, nowMs);
      expect(requests).toBe(1);
      // A failed helper gets a full retry interval from the failure, including the last millisecond.
      nowMs += PREPARE_LIMIT_MS - 1;
      expect(worker.backoff(head)).toBe(true);
      requestBuild(root, head, launch, nowMs);
      expect(requests).toBe(1);
      nowMs++;
      expect(worker.backoff(head)).toBe(false);
      requestBuild(root, head, launch, nowMs);
      expect(requests).toBe(2);
      // A new revision bypasses the previous revision's request immediately.
      requestBuild(root, "a".repeat(40), launch, nowMs);
      expect(requests).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /* eslint-enable custom/no-real-fs-in-tests */

  test("verifies the final path and identity before activating", () => {
    const { log, steps } = scenario();
    refresh(steps);
    expect(log).toEqual([
      "lock",
      `building:${head}`,
      `compile:${candidate}:${head}`,
      `verify:${candidate}`,
      `publish:${candidate}:${head}:stamp`,
      "release",
    ]);
  });

  test("a concurrent request cannot release a lock it did not acquire", () => {
    const { log, steps } = scenario({ lock: () => undefined });
    refresh(steps);
    expect(log).toEqual([]);
  });

  test("a delayed worker checks for a winner, dirty tree or recent failure under the lock", () => {
    for (const override of [
      { current: () => true },
      { revision: () => undefined },
      { backoff: () => true },
    ]) {
      const { log, steps } = scenario(override);
      refresh(steps);
      expect(log).toEqual(["lock", "release"]);
    }
  });

  test("discard if checkout, executable or permission changes during the build", () => {
    let revisions = 0;
    let stamps = 0;
    for (const override of [
      { revision: () => (++revisions === 1 ? head : "a".repeat(40)) },
      { identity: () => (++stamps === 1 ? "stamp" : "replaced") },
      { identity: () => undefined },
    ]) {
      const { log, steps } = scenario(override);
      refresh(steps);
      expect(log.some((x) => x.startsWith("publish:"))).toBe(false);
      expect(log).toContain(`discard:${candidate}`);
      expect(log.at(-1)).toBe("release");
    }
  });

  for (const field of ["compile", "verify", "publish"] as const) {
    test(`failed ${field} leaves the previous selection and retires only the candidate`, () => {
      const { log, steps } = scenario({
        [field]: () => {
          throw Error("private compiler output");
        },
      });
      refresh(steps);
      expect(log).toContain(`failed:${head}`);
      expect(log).toContain(`discard:${candidate}`);
      expect(
        log.some((x) => x.includes("private compiler output") || x.startsWith("publish:"))
      ).toBe(false);
      expect(log.at(-1)).toBe("release");
    });
  }
});
