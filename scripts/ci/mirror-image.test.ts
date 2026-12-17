/**
 * Tests for `mirror-image.sh` and `docker-build-with-mirrored-base.sh` (mt#5281).
 *
 * Both scripts are run end to end against a FAKE `docker` on `DOCKER_BIN`, so
 * each registry outcome (rate limit, refused push, wrong digest, missing
 * mirror) can be chosen by a test instead of waited for.
 *
 * Real filesystem use is deliberate and rule-disabled per site below: the units
 * under test are shell scripts spawned as subprocesses, so the fake `docker`
 * and the Dockerfiles they read have to be real files on real paths. A child
 * process cannot see an in-memory fs.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the subjects are shell scripts run as subprocesses; their fake `docker` and input Dockerfile must be real files, which a child process cannot get from an in-memory fs
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- see above; mkdtempSync under the real tmpdir gives each test its own directory
import { tmpdir } from "node:os";
import { join } from "node:path";

const MIRROR_SCRIPT = join(import.meta.dir, "mirror-image.sh");
const BUILD_SCRIPT = join(import.meta.dir, "docker-build-with-mirrored-base.sh");

const DIGEST = "sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61";
const OTHER_DIGEST = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
const PINNED_BUN = `oven/bun:1.4-slim@${DIGEST}`;
const BUN_MIRROR = "ghcr.io/edobry/minsky-ci-mirror/bun";
const SOURCE_TAG_REF = "pgvector/pgvector:pg16";
const DEST_TAG_REF = "ghcr.io/edobry/minsky-ci-mirror/pgvector:pg16";

const RATE_LIMIT_ERROR =
  "ERROR: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 429 Too Many Requests";
const DENIED_ERROR = "ERROR: denied: permission_denied: write_package";

/**
 * A stand-in for `docker`. Every invocation is appended to `$FAKE_STATE/calls`.
 * The mirror "has" an image once `$FAKE_STATE/mirrored` exists; a successful
 * `imagetools create` creates that marker.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_STATE/calls"
if [ "$1 $2" = "buildx build" ]; then
  exit 0
fi
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  ref="$4"
  case "$ref" in
    *minsky-ci-mirror*)
      if [ -f "$FAKE_STATE/mirrored" ]; then
        echo "\${FAKE_DEST_DIGEST}"
        exit 0
      fi
      echo "ERROR: $ref: not found"
      exit 1
      ;;
    *)
      echo "\${FAKE_SOURCE_DIGEST}"
      exit 0
      ;;
  esac
fi
if [ "$1 $2 $3" = "buildx imagetools create" ]; then
  n=$(( $(cat "$FAKE_STATE/creates" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$FAKE_STATE/creates"
  case "$FAKE_CREATE_MODE" in
    ok)
      touch "$FAKE_STATE/mirrored"
      exit 0
      ;;
    rate-limited-once)
      if [ "$n" -eq 1 ]; then
        echo "$FAKE_CREATE_ERROR"
        exit 1
      fi
      touch "$FAKE_STATE/mirrored"
      exit 0
      ;;
    fail-always)
      echo "$FAKE_CREATE_ERROR"
      exit 1
      ;;
  esac
fi
echo "fake docker: unexpected invocation: $*" >&2
exit 99
`;

let workDir: string;
let stateDir: string;
let fakeDocker: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "mirror-image-test-"));
  stateDir = mkdtempSync(join(workDir, "state-"));
  fakeDocker = join(workDir, "docker");
  // eslint-disable-next-line custom/no-real-fs-in-tests -- the fake `docker` must be a real executable for the spawned script to run it
  writeFileSync(fakeDocker, FAKE_DOCKER);
  chmodSync(fakeDocker, 0o755);
});

afterEach(() => {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the per-test real directory created above
  rmSync(workDir, { recursive: true, force: true });
});

/** Makes the fake registry report the mirror as already holding the image. */
function markMirrored(): void {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- state file read by the fake `docker` subprocess
  writeFileSync(join(stateDir, "mirrored"), "");
}

/** Reads a file the fake `docker` subprocess wrote, or null if it wrote none. */
function readState(name: string): string | null {
  const path = join(stateDir, name);
  // eslint-disable-next-line custom/no-real-fs-in-tests -- output of the fake `docker` subprocess, which only exists on the real fs
  return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

interface RunResult {
  exitCode: number;
  output: string;
  calls: string[];
  createCount: number;
}

function run(script: string, args: string[], env: Record<string, string>): RunResult {
  const proc = Bun.spawnSync(["bash", script, ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      DOCKER_BIN: fakeDocker,
      FAKE_STATE: stateDir,
      FAKE_SOURCE_DIGEST: DIGEST,
      FAKE_DEST_DIGEST: DIGEST,
      FAKE_CREATE_MODE: "ok",
      FAKE_CREATE_ERROR: RATE_LIMIT_ERROR,
      MIRROR_RETRY_BASE_DELAY: "0",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const calls = readState("calls");
  const creates = readState("creates");
  return {
    exitCode: proc.exitCode,
    output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
    calls: calls === null ? [] : calls.split("\n"),
    createCount: creates === null ? 0 : Number(creates),
  };
}

function writeDockerfile(fromLines: string[]): string {
  const path = join(workDir, "Dockerfile");
  // eslint-disable-next-line custom/no-real-fs-in-tests -- the script under test reads this Dockerfile from the real fs
  writeFileSync(path, `${fromLines.join("\n")}\nRUN true\n`);
  return path;
}

function buildCall(result: RunResult): string {
  const call = result.calls.find((c) => c.startsWith("buildx build"));
  if (call === undefined) throw new Error(`no build call recorded: ${result.output}`);
  return call;
}

const BASE_REFS_SCRIPT = join(import.meta.dir, "bun-base-refs.sh");
const STAGING_TAG = "mirror-staging-cb3bbbb08e13";

/** The `--tag` values of every `imagetools create` call, in order. */
function createdTags(result: RunResult): string[] {
  return result.calls
    .filter((c) => c.startsWith("buildx imagetools create"))
    .map((c) => c.split(" ")[4] ?? "");
}

describe("mirror-image.sh", () => {
  it("copies the resolved digest to a staging tag, then promotes it to the destination tag", () => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF, DEST_TAG_REF], {});

    expect(result.exitCode).toBe(0);
    expect(result.calls.filter((c) => c.startsWith("buildx imagetools create"))).toEqual([
      `buildx imagetools create --tag ghcr.io/edobry/minsky-ci-mirror/pgvector:${STAGING_TAG} pgvector/pgvector@${DIGEST}`,
      `buildx imagetools create --tag ${DEST_TAG_REF} ghcr.io/edobry/minsky-ci-mirror/pgvector@${DIGEST}`,
    ]);
    expect(result.output).toContain(`mirrored ${SOURCE_TAG_REF} to ${DEST_TAG_REF} (${DIGEST})`);
  });

  it("leaves the destination tag untouched when the staged copy has a different digest", () => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF, DEST_TAG_REF], {
      FAKE_DEST_DIGEST: OTHER_DIGEST,
    });

    expect(result.exitCode).toBe(3);
    expect(createdTags(result)).toEqual([
      `ghcr.io/edobry/minsky-ci-mirror/pgvector:${STAGING_TAG}`,
    ]);
    expect(result.output).toContain("not the same image");
  });

  it("retries a rate-limited copy and then succeeds", () => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF, DEST_TAG_REF], {
      FAKE_CREATE_MODE: "rate-limited-once",
    });

    expect(result.exitCode).toBe(0);
    expect(result.createCount).toBe(3);
    expect(result.output).toContain("retrying in");
  });

  it("retries Docker Hub's token endpoint answering an anonymous pull with 401", () => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF, DEST_TAG_REF], {
      FAKE_CREATE_MODE: "rate-limited-once",
      FAKE_CREATE_ERROR:
        "ERROR: failed to authorize: failed to fetch oauth token: unexpected status from GET request to https://auth.docker.io/token?scope=repository%3Aoven%2Fbun%3Apull&service=registry.docker.io: 401 Unauthorized",
    });

    expect(result.exitCode).toBe(0);
    expect(result.createCount).toBe(3);
  });

  it("gives up after the attempt budget when the rate limit never clears", () => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF, DEST_TAG_REF], {
      FAKE_CREATE_MODE: "fail-always",
      MIRROR_ATTEMPTS: "3",
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.createCount).toBe(3);
    expect(result.output).toContain("failed on all 3 attempts");
  });

  it.each([
    ["a refused push", DENIED_ERROR],
    [
      "a 401 from the mirror registry",
      "ERROR: unexpected status from HEAD request to https://ghcr.io/v2/edobry/minsky-ci-mirror/pgvector/manifests/pg16: 401 Unauthorized",
    ],
    [
      "the mirror registry saying authentication required",
      "ERROR: failed to push ghcr.io/edobry/minsky-ci-mirror/pgvector: authentication required",
    ],
  ])("fails at once, without retrying, on %s", (_name, error) => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF, DEST_TAG_REF], {
      FAKE_CREATE_MODE: "fail-always",
      FAKE_CREATE_ERROR: error,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.createCount).toBe(1);
    expect(result.output).toContain("NON-transient");
  });

  it("takes the expected digest from a digest-pinned source without asking the source registry", () => {
    const result = run(MIRROR_SCRIPT, [PINNED_BUN, `${BUN_MIRROR}:1.4-slim`], {});

    expect(result.exitCode).toBe(0);
    const sourceInspects = result.calls.filter(
      (c) => c.startsWith("buildx imagetools inspect") && !c.includes("minsky-ci-mirror")
    );
    expect(sourceInspects).toEqual([]);
    expect(createdTags(result)).toEqual([`${BUN_MIRROR}:${STAGING_TAG}`, `${BUN_MIRROR}:1.4-slim`]);
  });

  it("rejects a wrong argument count with exit 2", () => {
    const result = run(MIRROR_SCRIPT, [SOURCE_TAG_REF], {});

    expect(result.exitCode).toBe(2);
    expect(result.calls).toEqual([]);
  });
});

describe("bun-base-refs.sh", () => {
  it("prints each distinct bun base once, skipping FROM flags and other images", () => {
    const dockerfile = writeDockerfile([
      `FROM ${PINNED_BUN} AS builder`,
      `FROM --platform=linux/amd64 ${PINNED_BUN} AS runtime`,
      `FROM node:22@${DIGEST} AS tools`,
      "FROM builder AS final",
    ]);

    const result = run(BASE_REFS_SCRIPT, [dockerfile], {});

    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe(PINNED_BUN);
  });

  it("prints nothing, and succeeds, when no bun base is used", () => {
    const dockerfile = writeDockerfile([`FROM node:22@${DIGEST} AS base`]);

    const result = run(BASE_REFS_SCRIPT, [dockerfile], {});

    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe("");
  });

  it("exits 2 for a Dockerfile that does not exist", () => {
    const result = run(BASE_REFS_SCRIPT, [join(workDir, "missing.Dockerfile")], {});

    expect(result.exitCode).toBe(2);
  });
});

describe("docker-build-with-mirrored-base.sh", () => {
  const override = `--build-context ${PINNED_BUN}=docker-image://${BUN_MIRROR}@${DIGEST}`;

  it("redirects a pinned bun base to the mirror when the digest is there", () => {
    markMirrored();
    const dockerfile = writeDockerfile([`FROM ${PINNED_BUN} AS base`]);

    const result = run(BUILD_SCRIPT, [dockerfile, "--tag", "smoke:1", "."], {});

    expect(result.exitCode).toBe(0);
    expect(buildCall(result)).toBe(`buildx build ${override} --file ${dockerfile} --tag smoke:1 .`);
  });

  it("passes one override for a base referenced by several stages", () => {
    markMirrored();
    const dockerfile = writeDockerfile([
      `FROM ${PINNED_BUN} AS builder`,
      `FROM --platform=linux/amd64 ${PINNED_BUN} AS runtime`,
    ]);

    const result = run(BUILD_SCRIPT, [dockerfile, "."], {});

    expect(buildCall(result).split("--build-context").length - 1).toBe(1);
  });

  it("builds from the Dockerfile's own registry, says so, and writes nothing when the digest is not mirrored", () => {
    const dockerfile = writeDockerfile([`FROM ${PINNED_BUN} AS base`]);

    const result = run(BUILD_SCRIPT, [dockerfile, "."], {});

    expect(result.exitCode).toBe(0);
    expect(buildCall(result)).toBe(`buildx build --file ${dockerfile} .`);
    expect(result.createCount).toBe(0);
    expect(result.output).toContain("building");
    expect(result.output).toContain("from its own registry");
  });

  it("never redirects a base that is not pinned by digest", () => {
    markMirrored();
    const dockerfile = writeDockerfile(["FROM oven/bun:1.4-slim AS base"]);

    const result = run(BUILD_SCRIPT, [dockerfile, "."], {});

    expect(buildCall(result)).toBe(`buildx build --file ${dockerfile} .`);
  });

  it("leaves non-bun base images alone", () => {
    markMirrored();
    const dockerfile = writeDockerfile([`FROM node:22@${DIGEST} AS base`]);

    const result = run(BUILD_SCRIPT, [dockerfile, "."], {});

    expect(buildCall(result)).toBe(`buildx build --file ${dockerfile} .`);
  });
});
