import { describe, expect, test } from "bun:test";
import {
  evaluateMigrationFailure,
  parseApprovalRequiredMessage,
  type K8sObject,
} from "../../../../deploy/minikube/migration-alarm";
import {
  APPROVAL_REQUIRED_CODE,
  DEFAULT_TERMINATION_MESSAGE_PATH,
  MIGRATION_JOB_DATABASE_ENV_VAR,
  MIGRATION_JOB_TLS_DIR,
  MigrationApprovalRequiredError,
  MigrationRefusedError,
  TERMINATION_MESSAGE_MAX_BYTES,
  createExistingTerminationFileSink,
  formatApprovalRequiredMessage,
  isMigrationJobEnvironment,
  isOpsMigrationJobContext,
  isReviewerMigrationJobContext,
  isValidMigrationApprovalTag,
  reportOpsMigrationApprovalRequired,
  reportReviewerMigrationApprovalRequired,
  validateMigrationApprovalTags,
  writeApprovalRequiredTerminationMessage,
  type TerminationFileFs,
  type TerminationMessageSink,
} from "./migration-approval-message";

const FAKE_DB_URL = "postgres://migrate@db.local:5432/minsky";
const BUN_BIN = "/usr/local/bin/bun";
const DIST_MINSKY_JS = "/app/dist/minsky.js";
const OPS_ARGV = [BUN_BIN, DIST_MINSKY_JS, "persistence", "migrate", "--execute"];
const OPS_ARGV_WITH_RUN = [BUN_BIN, "run", "dist/minsky.js", "persistence", "migrate", "--execute"];
const REVIEWER_ARGV = [BUN_BIN, "/app/services/reviewer/scripts/migrate.ts"];
const FAKE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const FAKE_REVISION = `main@sha1:${FAKE_COMMIT}`;
const REVIEWER_IMAGE = `ghcr.io/edobry/minsky-reviewer:main-20261228-000000-${FAKE_COMMIT}`;
const LABEL_MIGRATION = "minsky.dev/migration";
const LABEL_FLUX_MIGRATION = "minsky.dev/flux-migration";

function makeMigrationJobEnv(
  overrides: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    KUBERNETES_SERVICE_HOST: "10.96.0.1",
    KUBERNETES_SERVICE_PORT: "443",
    HOME: "/tmp",
    NODE_ENV: "production",
    PORT: "3000",
    MINSKY_BUILD_COMMIT: FAKE_COMMIT,
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: MIGRATION_JOB_TLS_DIR,
    [MIGRATION_JOB_DATABASE_ENV_VAR]: FAKE_DB_URL,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function makeFakeTerminationFs(options?: {
  missing?: boolean;
  symlink?: boolean;
  permissionDenied?: boolean;
  isFile?: boolean;
  nlink?: number;
  missingNoFollow?: boolean;
  shortWriteBytes?: number;
  throwOnWrite?: Error;
  throwOnClose?: Error;
  initialContent?: string;
}) {
  const O_WRONLY = 1;
  const O_NOFOLLOW = 0x20000;
  const O_NONBLOCK = 0x800;
  const openCalls: { path: string; flags: number }[] = [];
  const truncateCalls: number[] = [];
  const closedFds: number[] = [];
  let content = options?.initialContent ?? "";
  let openFd = 0;

  const fsOps: TerminationFileFs = {
    constants: {
      O_WRONLY,
      ...(options?.missingNoFollow ? {} : { O_NOFOLLOW }),
      O_NONBLOCK,
    },
    openSync(path: string, flags: number): number {
      openCalls.push({ path, flags });
      if (options?.missing) {
        const err = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
        throw err;
      }
      if (options?.symlink) {
        const err = Object.assign(new Error("ELOOP: too many symbolic links"), { code: "ELOOP" });
        throw err;
      }
      if (options?.permissionDenied) {
        const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        throw err;
      }
      openFd = 42;
      return openFd;
    },
    fstatSync(fd: number) {
      if (fd !== openFd) throw new Error(`unexpected fd ${fd}`);
      return {
        isFile: () => options?.isFile ?? true,
        nlink: options?.nlink ?? 1,
        size: Buffer.byteLength(content, "utf8"),
      };
    },
    ftruncateSync(fd: number, len = 0): void {
      if (fd !== openFd) throw new Error(`unexpected fd ${fd}`);
      truncateCalls.push(len);
      content = Buffer.from(content, "utf8").subarray(0, len).toString("utf8");
    },
    writeSync(fd: number, buffer: Uint8Array, offset = 0, length = buffer.byteLength): number {
      if (fd !== openFd) throw new Error(`unexpected fd ${fd}`);
      if (options?.throwOnWrite) {
        content = Buffer.from(buffer.subarray(offset, offset + Math.min(8, length))).toString(
          "utf8"
        );
        throw options.throwOnWrite;
      }
      const count = options?.shortWriteBytes ?? length;
      content = Buffer.from(buffer.subarray(offset, offset + count)).toString("utf8");
      return count;
    },
    closeSync(fd: number): void {
      closedFds.push(fd);
      if (options?.throwOnClose) {
        throw options.throwOnClose;
      }
    },
  };

  return {
    fsOps,
    openCalls,
    truncateCalls,
    closedFds,
    getContent: () => content,
    flags: { O_WRONLY, O_NOFOLLOW, O_NONBLOCK },
  };
}

describe("MigrationApprovalRequiredError", () => {
  test("extends MigrationRefusedError and freezes validated tags in journal order", () => {
    const tags = ["0002_drop_column", "0003_rewrite-rows"];
    const error = new MigrationApprovalRequiredError("Refused: needs yes", tags);
    tags.push("0004_mutated");

    expect(error).toBeInstanceOf(MigrationRefusedError);
    expect(error).toBeInstanceOf(MigrationApprovalRequiredError);
    expect(error.name).toBe("MigrationApprovalRequiredError");
    expect(error.message).toBe("Refused: needs yes");
    expect(error.missingApprovalTags).toEqual(["0002_drop_column", "0003_rewrite-rows"]);
    expect(Object.isFrozen(error.missingApprovalTags)).toBe(true);
  });

  test("rejects empty, malformed, or duplicate tags at construction", () => {
    expect(() => new MigrationApprovalRequiredError("msg", [])).toThrow(TypeError);
    expect(() => new MigrationApprovalRequiredError("msg", ["0001_good", "bad-tag"])).toThrow(
      TypeError
    );
    expect(() => new MigrationApprovalRequiredError("msg", ["0001_same", "0001_same"])).toThrow(
      TypeError
    );
  });
});

describe("tag validation and compact v1 formatting", () => {
  test("accepts standard and historical hyphenated tags in exact order", () => {
    const tags = ["0001_drop_column", "0014_backfill-legacy-rows", "0129_index_cleanup"];
    expect(tags.every((tag) => isValidMigrationApprovalTag(tag))).toBe(true);
    expect(validateMigrationApprovalTags(tags)).toEqual(tags);

    const payload = formatApprovalRequiredMessage(tags);
    expect(payload).toBe(
      `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0001_drop_column","0014_backfill-legacy-rows","0129_index_cleanup"]}`
    );
    expect(parseApprovalRequiredMessage(payload)).toEqual({
      code: APPROVAL_REQUIRED_CODE,
      tags,
    });
  });

  test("rejects empty, malformed, and duplicate tag lists without partial output", () => {
    const invalidInputs: readonly unknown[][] = [
      [],
      ["001_too_short"],
      ["00001_too_long"],
      ["0001_UpperCase"],
      ["0001_with.sql"],
      ["0001_has space"],
      ["0001_double__underscore"],
      ["0001_trailing_"],
      ["#0"],
      ["0001_valid", "0002_INVALID"],
      ["0001_dup", "0001_dup"],
      ["0001_valid", 42],
    ];
    for (const input of invalidInputs) {
      expect(validateMigrationApprovalTags(input)).toBeUndefined();
      expect(formatApprovalRequiredMessage(input)).toBeUndefined();
    }
  });

  test("enforces the exact 4096-byte ceiling with no partial output on overflow", () => {
    const baseOverhead = Buffer.byteLength(
      JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: [] }),
      "utf8"
    );
    const exactSuffixLen = TERMINATION_MESSAGE_MAX_BYTES - baseOverhead - 7;
    const exactTag = `0001_${"a".repeat(exactSuffixLen)}`;
    const exactPayload = formatApprovalRequiredMessage([exactTag]);

    expect(exactPayload).toBeDefined();
    expect(Buffer.byteLength(exactPayload ?? "", "utf8")).toBe(TERMINATION_MESSAGE_MAX_BYTES);
    expect(parseApprovalRequiredMessage(exactPayload)).toEqual({
      code: APPROVAL_REQUIRED_CODE,
      tags: [exactTag],
    });

    const oversizedTag = `0001_${"a".repeat(exactSuffixLen + 1)}`;
    expect(formatApprovalRequiredMessage([oversizedTag])).toBeUndefined();

    const manyTags = Array.from(
      { length: 120 },
      (_, i) => `${String(i).padStart(4, "0")}_migration_${"x".repeat(30)}`
    );
    expect(formatApprovalRequiredMessage(manyTags)).toBeUndefined();
  });

  test("payload contains no database identity, SQL, hashes, or raw exception text", () => {
    const error = new MigrationApprovalRequiredError(
      "Refused on postgres://secret@prod.internal:5432/minsky: DROP TABLE tasks; hash=deadbeef",
      ["0042_drop_obsolete"]
    );
    const payload = formatApprovalRequiredMessage(error.missingApprovalTags);
    expect(payload).toBe(`{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0042_drop_obsolete"]}`);
    expect(payload).not.toContain("postgres");
    expect(payload).not.toContain("DROP TABLE");
    expect(payload).not.toContain("deadbeef");
  });
});

describe("receiver round-trip with deploy/minikube/migration-alarm", () => {
  function buildAlarmFixtures(terminationMessage: string | undefined, containerName = "migrate") {
    const step: K8sObject = {
      kind: "Kustomization",
      metadata: { name: "migration", namespace: "flux-system", generation: 3 },
      status: {
        lastAttemptedRevision: FAKE_REVISION,
        observedGeneration: 3,
        conditions: [
          {
            type: "Ready",
            status: "False",
            reason: "HealthCheckFailed",
            observedGeneration: 3,
          },
        ],
        inventory: {
          entries: [{ id: "local-minsky_reviewer-migrate-flux_batch_Job", v: "v1" }],
        },
      },
    };
    const job: K8sObject = {
      kind: "Job",
      metadata: {
        name: "reviewer-migrate-flux",
        namespace: "local-minsky",
        uid: "job-uid-1",
        labels: {
          "kustomize.toolkit.fluxcd.io/name": "migration",
          "kustomize.toolkit.fluxcd.io/namespace": "flux-system",
          [LABEL_MIGRATION]: "reviewer",
          [LABEL_FLUX_MIGRATION]: "reviewer",
        },
      },
      spec: {
        template: {
          metadata: {
            labels: {
              [LABEL_MIGRATION]: "reviewer",
              [LABEL_FLUX_MIGRATION]: "reviewer",
            },
            annotations: { "minsky.dev/migration-attempt": "1" },
          },
          spec: {
            containers: [{ name: containerName, image: REVIEWER_IMAGE }],
          },
        },
      },
      status: {
        conditions: [{ type: "Failed", status: "True" }],
      },
    };
    const pod: K8sObject = {
      kind: "Pod",
      metadata: {
        name: "reviewer-migrate-flux-abcde",
        namespace: "local-minsky",
        labels: {
          [LABEL_MIGRATION]: "reviewer",
          [LABEL_FLUX_MIGRATION]: "reviewer",
        },
        annotations: { "minsky.dev/migration-attempt": "1" },
        ownerReferences: [
          {
            apiVersion: "batch/v1",
            kind: "Job",
            name: "reviewer-migrate-flux",
            uid: "job-uid-1",
            controller: true,
          },
        ],
      },
      spec: {
        containers: [{ name: containerName, image: REVIEWER_IMAGE }],
      },
      status: {
        phase: "Failed",
        containerStatuses: [
          {
            name: containerName,
            state: {
              terminated: {
                exitCode: 1,
                ...(terminationMessage !== undefined ? { message: terminationMessage } : {}),
              },
            },
          },
        ],
      },
    };
    return { step, job, pod };
  }

  test("emitted compact v1 message evaluates to approval-required for the migrate container", () => {
    const tags = ["0008_drop_legacy", "0009_rewrite-index"];
    const payload = formatApprovalRequiredMessage(tags);
    const { step, job, pod } = buildAlarmFixtures(payload, "migrate");

    const evaluation = evaluateMigrationFailure({
      step,
      fetchedRevision: FAKE_REVISION,
      workloads: [job],
      migrationPods: { items: [pod] },
      fluxNamespace: "flux-system",
      commitOfImage: () => FAKE_COMMIT.slice(0, 12),
    });

    expect(evaluation).toEqual({
      kind: "approval-required",
      services: [{ service: "reviewer", commit: FAKE_COMMIT.slice(0, 12), tags }],
      causeKey: "reviewer:0008_drop_legacy,0009_rewrite-index",
    });
  });

  test("renamed container falls back to generic failure even with a valid v1 message", () => {
    const payload = formatApprovalRequiredMessage(["0008_drop_legacy"]);
    const { step, job, pod } = buildAlarmFixtures(payload, "migrate-renamed");

    const evaluation = evaluateMigrationFailure({
      step,
      fetchedRevision: FAKE_REVISION,
      workloads: [job],
      migrationPods: { items: [pod] },
      fluxNamespace: "flux-system",
      commitOfImage: () => FAKE_COMMIT.slice(0, 12),
    });

    expect(evaluation).toEqual({ kind: "generic", services: [] });
  });
});

describe("createExistingTerminationFileSink", () => {
  test("opens an existing regular file without O_CREAT and with O_NOFOLLOW, truncates, writes, and closes", () => {
    const fake = makeFakeTerminationFs();
    const sink = createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, fake.fsOps);

    const outcome = writeApprovalRequiredTerminationMessage(["0005_drop_old"], sink);

    const expected = `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0005_drop_old"]}`;
    expect(outcome).toEqual({ written: true, bytesWritten: Buffer.byteLength(expected, "utf8") });
    expect(fake.openCalls).toHaveLength(1);
    expect(fake.openCalls[0]?.path).toBe(DEFAULT_TERMINATION_MESSAGE_PATH);
    expect(fake.openCalls[0]?.flags).toBe(
      fake.flags.O_WRONLY | fake.flags.O_NOFOLLOW | fake.flags.O_NONBLOCK
    );
    expect(fake.truncateCalls).toEqual([0]);
    expect(fake.getContent()).toBe(expected);
    expect(fake.closedFds).toEqual([42]);
  });

  test("refuses a non-empty termination file without truncating existing content", () => {
    const fake = makeFakeTerminationFs({ initialContent: "previous-message" });
    const sink = createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, fake.fsOps);

    const outcome = writeApprovalRequiredTerminationMessage(["0005_drop_old"], sink);

    expect(outcome).toEqual({ written: false, reason: "non-empty-file" });
    expect(fake.truncateCalls).toEqual([]);
    expect(fake.getContent()).toBe("previous-message");
    expect(fake.closedFds).toEqual([42]);
  });

  test("never creates a missing termination file", () => {
    const fake = makeFakeTerminationFs({ missing: true });
    const sink = createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, fake.fsOps);

    const outcome = writeApprovalRequiredTerminationMessage(["0005_drop_old"], sink);

    expect(outcome).toEqual({ written: false, reason: "missing-file" });
    expect(fake.truncateCalls).toEqual([]);
    expect(fake.closedFds).toEqual([]);
  });

  test("refuses symlinks, hardlinks, non-regular files, and platforms without O_NOFOLLOW", () => {
    const symlinkFake = makeFakeTerminationFs({ symlink: true });
    expect(
      writeApprovalRequiredTerminationMessage(
        ["0005_drop_old"],
        createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, symlinkFake.fsOps)
      )
    ).toEqual({ written: false, reason: "unsafe-file" });

    const hardlinkFake = makeFakeTerminationFs({ isFile: true, nlink: 2 });
    expect(
      writeApprovalRequiredTerminationMessage(
        ["0005_drop_old"],
        createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, hardlinkFake.fsOps)
      )
    ).toEqual({ written: false, reason: "unsafe-file" });
    expect(hardlinkFake.truncateCalls).toEqual([]);
    expect(hardlinkFake.closedFds).toEqual([42]);

    const fifoFake = makeFakeTerminationFs({ isFile: false, nlink: 1 });
    expect(
      writeApprovalRequiredTerminationMessage(
        ["0005_drop_old"],
        createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, fifoFake.fsOps)
      )
    ).toEqual({ written: false, reason: "unsafe-file" });
    expect(fifoFake.truncateCalls).toEqual([]);
    expect(fifoFake.closedFds).toEqual([42]);

    const noNoFollowFake = makeFakeTerminationFs({ missingNoFollow: true });
    expect(
      writeApprovalRequiredTerminationMessage(
        ["0005_drop_old"],
        createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, noNoFollowFake.fsOps)
      )
    ).toEqual({ written: false, reason: "unsafe-file" });
    expect(noNoFollowFake.openCalls).toHaveLength(0);
  });

  test("truncates back to zero on short write or write error so no incomplete evidence remains", () => {
    const shortWriteFake = makeFakeTerminationFs({ shortWriteBytes: 12 });
    const shortOutcome = writeApprovalRequiredTerminationMessage(
      ["0005_drop_old"],
      createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, shortWriteFake.fsOps)
    );
    expect(shortOutcome).toEqual({ written: false, reason: "short-write" });
    expect(shortWriteFake.truncateCalls).toEqual([0, 0]);
    expect(shortWriteFake.getContent()).toBe("");
    expect(shortWriteFake.closedFds).toEqual([42]);

    const writeErrorFake = makeFakeTerminationFs({ throwOnWrite: new Error("ENOSPC") });
    const errorOutcome = writeApprovalRequiredTerminationMessage(
      ["0005_drop_old"],
      createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, writeErrorFake.fsOps)
    );
    expect(errorOutcome).toEqual({ written: false, reason: "write-failed" });
    expect(writeErrorFake.truncateCalls).toEqual([0, 0]);
    expect(writeErrorFake.getContent()).toBe("");
    expect(writeErrorFake.closedFds).toEqual([42]);
  });

  test("handles permission denial and invalid tags without throwing or opening files", () => {
    const deniedFake = makeFakeTerminationFs({ permissionDenied: true });
    expect(
      writeApprovalRequiredTerminationMessage(
        ["0005_drop_old"],
        createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, deniedFake.fsOps)
      )
    ).toEqual({ written: false, reason: "write-failed" });

    const unusedFake = makeFakeTerminationFs();
    expect(
      writeApprovalRequiredTerminationMessage(
        ["not-a-tag"],
        createExistingTerminationFileSink(DEFAULT_TERMINATION_MESSAGE_PATH, unusedFake.fsOps)
      )
    ).toEqual({ written: false, reason: "invalid-or-oversized" });
    expect(unusedFake.openCalls).toHaveLength(0);
  });
});

describe("migration Job context detection and command reporters", () => {
  test("accepts the exact migration Job environment and rejects normal chart and local environments", () => {
    expect(isMigrationJobEnvironment(makeMigrationJobEnv())).toBe(true);

    // Normal Ops chart pod
    expect(
      isMigrationJobEnvironment(
        makeMigrationJobEnv({
          MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/run/db-tls",
          MINSKY_LOG_MODE: "STRUCTURED",
          OPS_EXCLUSIVE_STATE: "true",
          OPS_DRAIN_TIMEOUT_MS: "90000",
        })
      )
    ).toBe(false);

    // Normal Reviewer chart pod
    expect(
      isMigrationJobEnvironment(
        makeMigrationJobEnv({
          MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/run/db-tls",
          MINSKY_LOG_MODE: "STRUCTURED",
          MINSKY_REVIEWER_MIGRATIONS: "verify",
          REVIEWER_DRAIN_TIMEOUT_MS: "280000",
        })
      )
    ).toBe(false);

    // Ambiguous hybrid: migrate TLS dir alongside normal service markers
    expect(
      isMigrationJobEnvironment(makeMigrationJobEnv({ MINSKY_REVIEWER_MIGRATIONS: "verify" }))
    ).toBe(false);
    expect(isMigrationJobEnvironment(makeMigrationJobEnv({ OPS_EXCLUSIVE_STATE: "true" }))).toBe(
      false
    );
    expect(isMigrationJobEnvironment(makeMigrationJobEnv({ MINSKY_LOG_MODE: "STRUCTURED" }))).toBe(
      false
    );

    // Local / non-Kubernetes host even with migrate TLS dir
    expect(
      isMigrationJobEnvironment(makeMigrationJobEnv({ KUBERNETES_SERVICE_HOST: undefined }))
    ).toBe(false);
    expect(
      isMigrationJobEnvironment(makeMigrationJobEnv({ KUBERNETES_SERVICE_PORT: undefined }))
    ).toBe(false);
    expect(isMigrationJobEnvironment(makeMigrationJobEnv({ HOME: "/Users/dev" }))).toBe(false);
    expect(isMigrationJobEnvironment(makeMigrationJobEnv({ NODE_ENV: "development" }))).toBe(false);
  });

  test("Ops context requires exact execute command, Job env, and no local tlsDir override", () => {
    const jobEnv = makeMigrationJobEnv();
    expect(
      isOpsMigrationJobContext({ dryRun: false, tlsDir: undefined, env: jobEnv, argv: OPS_ARGV })
    ).toBe(true);
    expect(
      isOpsMigrationJobContext({
        dryRun: false,
        tlsDir: undefined,
        env: jobEnv,
        argv: OPS_ARGV_WITH_RUN,
      })
    ).toBe(true);
    expect(
      isOpsMigrationJobContext({ dryRun: true, tlsDir: undefined, env: jobEnv, argv: OPS_ARGV })
    ).toBe(false);
    expect(
      isOpsMigrationJobContext({
        dryRun: false,
        tlsDir: "/run/migrate-tls",
        env: jobEnv,
        argv: OPS_ARGV,
      })
    ).toBe(false);
    expect(
      isOpsMigrationJobContext({
        dryRun: false,
        tlsDir: undefined,
        env: jobEnv,
        argv: [BUN_BIN, DIST_MINSKY_JS, "setup", "db"],
      })
    ).toBe(false);
    expect(
      isOpsMigrationJobContext({
        dryRun: false,
        tlsDir: undefined,
        env: jobEnv,
        argv: [BUN_BIN, DIST_MINSKY_JS, "persistence", "migrate", "--to", "postgres", "--execute"],
      })
    ).toBe(false);
    expect(
      isOpsMigrationJobContext({
        dryRun: false,
        tlsDir: undefined,
        env: jobEnv,
        argv: [BUN_BIN, "/app/dist/minsky-aot", "persistence", "migrate", "--execute"],
      })
    ).toBe(false);
    expect(
      isOpsMigrationJobContext({
        dryRun: false,
        tlsDir: undefined,
        env: jobEnv,
        argv: [
          BUN_BIN,
          "run",
          "/app/node_modules/minsky/bin/cli.js",
          "persistence",
          "migrate",
          "--execute",
        ],
      })
    ).toBe(false);
  });

  test("Reviewer context requires exact script entrypoint, Job env, and no local login override", () => {
    const jobEnv = makeMigrationJobEnv();
    expect(
      isReviewerMigrationJobContext({
        namedVariable: MIGRATION_JOB_DATABASE_ENV_VAR,
        hasLocalLogin: false,
        env: jobEnv,
        argv: REVIEWER_ARGV,
      })
    ).toBe(true);
    expect(
      isReviewerMigrationJobContext({
        namedVariable: "DATABASE_URL",
        hasLocalLogin: false,
        env: jobEnv,
        argv: REVIEWER_ARGV,
      })
    ).toBe(false);
    expect(
      isReviewerMigrationJobContext({
        namedVariable: MIGRATION_JOB_DATABASE_ENV_VAR,
        hasLocalLogin: true,
        env: jobEnv,
        argv: REVIEWER_ARGV,
      })
    ).toBe(false);
    expect(
      isReviewerMigrationJobContext({
        namedVariable: MIGRATION_JOB_DATABASE_ENV_VAR,
        hasLocalLogin: false,
        env: jobEnv,
        argv: [...REVIEWER_ARGV, "--extra"],
      })
    ).toBe(false);
  });

  test("reporters emit only for MigrationApprovalRequiredError in valid Job context and swallow sink throws", () => {
    const written: string[] = [];
    const sink: TerminationMessageSink = {
      write(payload: string) {
        written.push(payload);
        return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
      },
    };
    const throwingSink: TerminationMessageSink = {
      write() {
        throw new Error("EACCES: denied");
      },
    };

    const approvalErr = new MigrationApprovalRequiredError("needs approval", [
      "0010_drop_col",
      "0011_rewrite-data",
    ]);
    const genericRefusal = new MigrationRefusedError("timed out");
    const jobEnv = makeMigrationJobEnv();

    expect(
      reportOpsMigrationApprovalRequired(genericRefusal, {
        dryRun: false,
        env: jobEnv,
        argv: OPS_ARGV,
        sink,
      })
    ).toEqual({ written: false, reason: "not-approval-required" });
    expect(
      reportReviewerMigrationApprovalRequired(genericRefusal, {
        namedVariable: MIGRATION_JOB_DATABASE_ENV_VAR,
        hasLocalLogin: false,
        env: jobEnv,
        argv: REVIEWER_ARGV,
        sink,
      })
    ).toEqual({ written: false, reason: "not-approval-required" });
    expect(written).toEqual([]);

    const opsOutcome = reportOpsMigrationApprovalRequired(approvalErr, {
      dryRun: false,
      env: jobEnv,
      argv: OPS_ARGV,
      sink,
    });
    const reviewerOutcome = reportReviewerMigrationApprovalRequired(approvalErr, {
      namedVariable: MIGRATION_JOB_DATABASE_ENV_VAR,
      hasLocalLogin: false,
      env: jobEnv,
      argv: REVIEWER_ARGV,
      sink,
    });

    expect(opsOutcome.written).toBe(true);
    expect(reviewerOutcome.written).toBe(true);
    expect(written).toEqual([
      `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0010_drop_col","0011_rewrite-data"]}`,
      `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0010_drop_col","0011_rewrite-data"]}`,
    ]);

    expect(
      reportOpsMigrationApprovalRequired(approvalErr, {
        dryRun: false,
        env: jobEnv,
        argv: OPS_ARGV,
        sink: throwingSink,
      })
    ).toEqual({ written: false, reason: "write-failed" });
  });
});
