/**
 * The Vercel adapters over ONLY what Harbor's environment contract offers (mt#5496): Harbor 0.29.0
 * `BaseEnvironment.exec(command, cwd, env, timeout_sec, user) -> ExecResult(stdout, stderr, return_code)` runs a
 * command to completion and returns its output; there is no stdin and no incremental output. File operations
 * map onto `upload_file` / `download_file`. This wraps a task container so that every command goes through
 * exactly that contract, then lets the adapter try to use it.
 *
 * The expected and measured result is a refusal at the smallest concrete point: both adapters start their CLI
 * as a long-lived process they write to (Claude Code: `--input-format stream-json` on stdin; Codex: the
 * `app-server` JSON-RPC over stdio), and a completion-only exec has no way to carry that. `signatureOk`
 * re-reads the installed Harbor source so the premise is checked, not remembered.
 */
import type { HarnessV2NetworkSandboxSession } from "@ai-sdk/harness";
import type { DockerTaskSandbox } from "./docker-sandbox.ts";

export const REFUSAL = "Harbor BaseEnvironment.exec has no stdin and returns only on completion";

export function harborExecOnly(inner: DockerTaskSandbox): HarnessV2NetworkSandboxSession & { refusals: string[]; executed: string[] } {
  const refusals: string[] = [];
  /** Commands that ran to completion through exec (the adapter's bootstrap goes here, not through spawn). */
  const executed: string[] = [];
  /** exec(): run to completion, then return everything at once. */
  const exec = async (command: string, cwd?: string, env?: Record<string, string>) => {
    const r = await inner.run({ command, workingDirectory: cwd, env });
    executed.push(`${r.exitCode} ${/--version\b/.test(command) ? "[--version] " : ""}${command.slice(0, 160)}`);
    return r;
  };
  const once = (text: string) => new Response(text).body as ReadableStream<Uint8Array>;
  const spawn = (async (o: { command: string; workingDirectory?: string; env?: Record<string, string>; stdin?: boolean }) => {
    if (o.stdin) {
      refusals.push(o.command.slice(0, 160));
      throw new Error(`${REFUSAL}: cannot start '${o.command.slice(0, 80)}' with stdin`);
    }
    const r = await exec(o.command, o.workingDirectory, o.env);
    return { pid: 0, stdout: once(r.stdout), stderr: once(r.stderr), wait: async () => ({ exitCode: r.exitCode }), kill: async () => {} };
  }) as unknown as HarnessV2NetworkSandboxSession["spawn"];
  return {
    id: inner.id,
    defaultWorkingDirectory: inner.defaultWorkingDirectory,
    description: inner.description,
    run: async (o: { command: string; workingDirectory?: string; env?: Record<string, string> }) => exec(o.command, o.workingDirectory, o.env),
    spawn,
    // upload_file / download_file: whole-file transfers, which the inner container already does.
    readFile: inner.readFile,
    readBinaryFile: inner.readBinaryFile,
    readTextFile: inner.readTextFile,
    writeFile: inner.writeFile,
    writeBinaryFile: inner.writeBinaryFile,
    writeTextFile: inner.writeTextFile,
    stat: inner.stat,
    listDirectory: inner.listDirectory,
    deleteFile: inner.deleteFile,
    setNetworkPolicy: inner.setNetworkPolicy,
    addRequestTransformations: inner.addRequestTransformations,
    setRequestTransformations: inner.setRequestTransformations,
    getPortEndpoint: inner.getPortEndpoint,
    getPortUrl: inner.getPortUrl,
    stop: inner.stop,
    destroy: inner.destroy,
    restricted: inner.restricted,
    refusals,
    executed,
  } as any;
}

/** Reads the installed Harbor's `BaseEnvironment.exec` signature (evals venv) and checks the premise above. */
export function harborExecSignature(evalsDir: string): { version: string; params: string[]; returns: string[]; hasStdin: boolean } | { error: string } {
  const py = [
    "import inspect, importlib.metadata as m, json",
    "from harbor.environments.base import BaseEnvironment, ExecResult",
    "sig = inspect.signature(BaseEnvironment.exec)",
    "print(json.dumps({'version': m.version('harbor'), 'params': [p for p in sig.parameters if p != 'self'], 'returns': list(ExecResult.model_fields)}))",
  ].join("\n");
  const r = Bun.spawnSync(["uv", "run", "--locked", "--offline", "python", "-c", py], { cwd: evalsDir, stderr: "pipe" });
  if (r.exitCode !== 0) return { error: r.stderr.toString().slice(-300) };
  const o = JSON.parse(r.stdout.toString().trim().split("\n").pop()!);
  return { ...o, hasStdin: o.params.some((p: string) => /stdin|input|stream/.test(p)) };
}
