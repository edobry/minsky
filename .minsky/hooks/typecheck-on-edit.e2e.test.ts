// End-to-end: run the real typecheck-on-edit hook as a subprocess against a throwaway
// TypeScript project, feeding it the PostToolUse payloads Codex and Claude Code actually send
// (mt#5423). A zero exit alone proves nothing — the pre-fix hook exited 0 on every Codex edit
// having checked nothing — so every case asserts on the tracked-roots state file and on the
// diagnostic the agent would see.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { dirname, join, resolve } from "path";
import { generationPaths } from "@minsky/domain/session/clove/seed";
import { volumePaths } from "@minsky/domain/session/clove/volume";
import { pendingEdit } from "./edited-file-paths";
import { typecheckRootsStateFile } from "./types";

/* eslint-disable custom/no-real-fs-in-tests -- the subject is a hook that spawns the real
   compiler against a real project directory and writes a real state file; no in-memory
   substitute can exercise that path. Every write is under a per-test mkdtemp dir or the
   per-test state file, both removed in afterEach. */
import {
  mkdirSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  existsSync,
  readFileSync,
} from "fs";
import { tmpdir } from "os";

const HOOK = resolve(import.meta.dir, "typecheck-on-edit.ts");
const REPO_NODE_MODULES = resolve(import.meta.dir, "../../node_modules");
const OWNERSHIP_ERROR = "Cannot verify workspace ownership";
const EXAMPLE_UPDATE = "*** Update File: example.ts";
const BAD = 'export const count: number = "bad";\n';
const GOOD = "export const count: number = 1;\n";

let projectDir: string;
let sessionId: string;
let stateFile: string;

function updatePatch(file: string, from: string, to: string): string {
  return [
    "*** Begin Patch",
    `*** Update File: ${file}`,
    "@@",
    `-${from}`,
    `+${to}`,
    "*** End Patch",
  ].join("\n");
}

/** The PostToolUse shape observed from Codex 0.177.4: only `command`, a string response. */
function codexPayload(patch: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd: projectDir,
    hook_event_name: "PostToolUse",
    tool_name: "apply_patch",
    tool_input: { command: patch },
    tool_response: "Success. Updated the following files:\nM example.ts\n",
    tool_use_id: "call_test",
  };
}

/**
 * Codex sets no CLAUDE_PROJECT_DIR, so it is removed by default; the Claude Code case passes
 * it explicitly, because Claude Code always sets it.
 */
async function runHook(
  stdin: string,
  claudeProjectDir?: string
): Promise<{ exitCode: number; stdout: string; context: string }> {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  if (claudeProjectDir) env.CLAUDE_PROJECT_DIR = claudeProjectDir;
  const proc = Bun.spawn(["bun", HOOK], {
    cwd: projectDir,
    env,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  let context = "";
  if (stdout.trim()) {
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    context = parsed.hookSpecificOutput?.additionalContext ?? "";
  }
  return { exitCode, stdout, context };
}

async function runStop(home?: string) {
  const stop = Bun.spawn(["bun", resolve(import.meta.dir, "typecheck-on-stop.ts")], {
    cwd: projectDir,
    env: home ? { ...process.env, XDG_STATE_HOME: home } : process.env,
    stdin: new TextEncoder().encode(JSON.stringify({ session_id: sessionId, cwd: projectDir })),
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([
    stop.exited,
    new Response(stop.stderr).text(),
    new Response(stop.stdout).text(),
  ]);
}

function trackedRoots(): string[] {
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, "utf-8").split("\n").filter(Boolean);
}

/** A minimal strict TypeScript project whose tsgo resolves through the repo's node_modules. */
function scaffoldProject(dir: string): void {
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      // One small standard library: the default loads 82 declaration files, most of them for the
      // DOM, and every check below would read them again.
      compilerOptions: {
        strict: true,
        noEmit: true,
        types: [],
        jsx: "preserve",
        lib: ["es5"],
      },
      include: ["*.ts", "*.tsx"],
    })
  );
  symlinkSync(REPO_NODE_MODULES, join(dir, "node_modules"));
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "minsky-mt5423-"));
  sessionId = `mt5423-${projectDir.split("-").pop()}`;
  stateFile = typecheckRootsStateFile(sessionId, undefined);
  scaffoldProject(projectDir);
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(stateFile, { force: true });
  rmSync(`${stateFile}.repeat.json`, { force: true });
  rmSync(`${stateFile}.fallback`, { force: true });
});

describe("typecheck-on-stop after workspace release", () => {
  test.each(["gone", "dangling link", "mount left", "quarantined"] as const)(
    "clears tracked, retained and pending names only after release (%s)",
    async (state) => {
      const home = realpathSync(projectDir);
      const id = "73be0190-d906-4978-9ec6-ef409ca4e355";
      const profile = "a".repeat(32);
      const root = join(home, "minsky", "clove");
      const logical = join(home, "minsky", "sessions", id);
      const paths = volumePaths(root, id);
      const { state: backing } = generationPaths(root, profile, id);
      for (const path of [logical, paths.recordPath, paths.mountPath]) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      }
      const owner = {
        ...paths,
        id,
        logicalPath: logical,
        generation: id,
        state: state === "quarantined" ? state : "released",
        kind: "clove",
        profile,
        sourceCommit: "b".repeat(40),
        targetCommit: "b".repeat(40),
        volumeUUID: id,
        device: "/dev/disk11s1",
        backingPath: join(backing, "clones", id, "image.asif"),
        backingId: "120:901",
        trustedRepository: "/trusted",
        cloveBinary: "/tools/clove",
        bunBinary: "/tools/bun",
      };
      writeFileSync(paths.recordPath, JSON.stringify(owner), { mode: 0o600 });
      if (state === "dangling link") symlinkSync(paths.repoPath, logical);
      if (state === "mount left") mkdirSync(paths.mountPath);
      const pending = pendingEdit(join(paths.repoPath, "src", "example.ts"));
      writeFileSync(stateFile, `${logical}\n${pending}\n`);
      writeFileSync(`${stateFile}.fallback`, `${paths.repoPath}\n`);
      writeFileSync(join(projectDir, "example.ts"), GOOD);
      const [code, reason, output] = await runStop(home);
      if (state === "gone") {
        expect(code).toBe(0);
        expect(reason).not.toContain(OWNERSHIP_ERROR);
        expect(output).toBe("");
        expect(existsSync(stateFile)).toBe(false);
        expect(existsSync(`${stateFile}.fallback`)).toBe(false);
      } else {
        expect(code).toBe(2);
        expect(reason).toContain(OWNERSHIP_ERROR);
        expect(trackedRoots()).toEqual([logical, pending]);
        expect(readFileSync(`${stateFile}.fallback`, "utf8")).toContain(paths.repoPath);
      }
    }
  );
});

describe("typecheck-on-edit — Codex apply_patch (mt#5423)", () => {
  test("a clean project cannot hide an unverified edit from the blocking Stop check", async () => {
    // A provisional physical path is never a compiler root. Record it for a fresh
    // ownership check even when this same patch also has an ordinary clean root.
    const file = join(projectDir, "minsky/clove/mounts/unknown/repo", "pending.ts");
    writeFileSync(join(projectDir, "example.ts"), GOOD);
    const patch = [
      "*** Begin Patch",
      EXAMPLE_UPDATE,
      `*** Update File: ${file}`,
      "*** End Patch",
    ].join("\n");
    const edit = await runHook(JSON.stringify(codexPayload(patch)));
    expect(edit.context).toContain(OWNERSHIP_ERROR);
    const [code, reason, output] = await runStop();
    expect(code).toBe(2);
    expect(reason).toContain(OWNERSHIP_ERROR);
    expect(reason).toContain("Type checking could not complete");
    expect(reason).toContain(file);
    expect(JSON.parse(output).decision).toBe("block");
    expect(trackedRoots()).toContain(projectDir);
    expect(trackedRoots().some((line) => line.includes(file) && line !== file)).toBe(true);
  });

  test("a bad patch to example.ts tracks the root and reports TS2322 on that file", async () => {
    writeFileSync(join(projectDir, "example.ts"), BAD);
    const result = await runHook(
      JSON.stringify(
        codexPayload(updatePatch("example.ts", "export const count: number = 0;", BAD.trim()))
      )
    );

    expect(result.exitCode).toBe(0);
    expect(trackedRoots()).toEqual([projectDir]);
    expect(result.context).toContain("TypeScript errors in edited file:");
    expect(result.context).toContain("example.ts(");
    expect(result.context).toContain("TS2322");
  });

  test("a second patch restoring a number re-runs the check and clears TS2322", async () => {
    writeFileSync(join(projectDir, "example.ts"), BAD);
    await runHook(
      JSON.stringify(
        codexPayload(updatePatch("example.ts", "export const count: number = 0;", BAD.trim()))
      )
    );

    writeFileSync(join(projectDir, "example.ts"), GOOD);
    const fixed = await runHook(
      JSON.stringify(codexPayload(updatePatch("example.ts", BAD.trim(), GOOD.trim())))
    );

    expect(fixed.exitCode).toBe(0);
    // The check ran again (a second tracking line) and found nothing to report.
    expect(trackedRoots()).toEqual([projectDir, projectDir]);
    expect(fixed.context).not.toContain("TS2322");
    expect(fixed.stdout.trim()).toBe("");
  });

  test("a mixed .ts/.tsx/docs patch reports both TS files and tracks their shared root once", async () => {
    writeFileSync(join(projectDir, "example.ts"), BAD);
    writeFileSync(join(projectDir, "widget.tsx"), 'export const label: number = "x";\n');
    writeFileSync(join(projectDir, "README.md"), "# notes\n");
    const patch = [
      "*** Begin Patch",
      EXAMPLE_UPDATE,
      "@@",
      "-export const count: number = 0;",
      `+${BAD.trim()}`,
      "*** Add File: widget.tsx",
      '+export const label: number = "x";',
      "*** Update File: README.md",
      "@@",
      "-# old",
      "+# notes",
      "*** End Patch",
    ].join("\n");

    const result = await runHook(JSON.stringify(codexPayload(patch)));

    expect(result.exitCode).toBe(0);
    expect(trackedRoots()).toEqual([projectDir]);
    expect(result.context).toContain("TypeScript errors in edited files:");
    expect(result.context).toContain("example.ts(");
    expect(result.context).toContain("widget.tsx(");
    expect(result.context).not.toContain("README.md");
  });

  test("a documentation-only patch tracks nothing and prints nothing", async () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: README.md",
      "@@",
      "-# old",
      "+# new",
      "*** End Patch",
    ].join("\n");

    const result = await runHook(JSON.stringify(codexPayload(patch)));

    expect(result.exitCode).toBe(0);
    expect(existsSync(stateFile)).toBe(false);
    expect(result.stdout.trim()).toBe("");
  });
});

describe("typecheck-on-edit — a patch across two independent projects (PR #3978 R1)", () => {
  let otherDir: string;
  beforeEach(() => {
    otherDir = mkdtempSync(join(tmpdir(), "minsky-mt5423-other-"));
    scaffoldProject(otherDir);
  });
  afterEach(() => {
    rmSync(otherDir, { recursive: true, force: true });
  });

  test("each project is tracked and checked, and each file's error is reported", async () => {
    writeFileSync(join(projectDir, "example.ts"), BAD);
    writeFileSync(join(otherDir, "other.ts"), 'export const n: number = "x";\n');
    const patch = [
      "*** Begin Patch",
      EXAMPLE_UPDATE,
      "@@",
      "-export const count: number = 0;",
      `+${BAD.trim()}`,
      `*** Update File: ${join(otherDir, "other.ts")}`,
      "@@",
      "-export const n: number = 0;",
      '+export const n: number = "x";',
      "*** End Patch",
    ].join("\n");
    const result = await runHook(JSON.stringify(codexPayload(patch)));

    expect(result.exitCode).toBe(0);
    expect(trackedRoots()).toEqual([projectDir, otherDir]);
    expect(result.context).toContain("example.ts(");
    expect(result.context).toContain("other.ts(");
  });
});

describe("typecheck-on-edit — malformed input (mt#5423)", () => {
  test("non-JSON stdin exits 0 without output or tracking", async () => {
    const result = await runHook("not json {");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
    expect(existsSync(stateFile)).toBe(false);
  });

  test("valid JSON null exits 0 without output or tracking", async () => {
    const result = await runHook("null");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
    expect(existsSync(stateFile)).toBe(false);
  });

  test("a payload with no tool_input exits 0 without output or tracking", async () => {
    const result = await runHook(
      JSON.stringify({ session_id: sessionId, cwd: projectDir, hook_event_name: "PostToolUse" })
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
    expect(existsSync(stateFile)).toBe(false);
  });
});

describe("typecheck-on-edit — Claude Code file_path payload still works (mt#5423)", () => {
  test("an Edit payload naming example.ts by absolute file_path reports TS2322", async () => {
    writeFileSync(join(projectDir, "example.ts"), BAD);
    const result = await runHook(
      JSON.stringify({
        session_id: sessionId,
        cwd: projectDir,
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_input: {
          file_path: join(projectDir, "example.ts"),
          old_string: "0",
          new_string: '"bad"',
        },
        tool_response: { filePath: join(projectDir, "example.ts") },
      }),
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(trackedRoots()).toEqual([projectDir]);
    expect(result.context).toContain("example.ts(");
    expect(result.context).toContain("TS2322");
  });
});
