/**
 * Preload (`bun --preload ./keychain-stub.ts`) that stubs the system credential backends BEFORE any
 * adapter module loads (copied from ../vercel/keychain-stub.ts, mt#5486; used unchanged by mt#5496). The adapters reach the macOS Keychain by running
 * `/usr/bin/security` (and Linux/Windows stores by `secret-tool` / `powershell`); none of those may
 * run in this experiment. Every attempt is refused and recorded in `globalThis.__stubbedCredentialExec`.
 *
 * Why a preload and not an adapter option: the module-level authentication specs both adapters ship
 * (`CLAUDE_CODE_AUTHENTICATION`, `CODEX_AUTHENTICATION`) build their host stores with the default,
 * non-injectable backends, and `HarnessAgent` exposes no way to replace them. Bun forbids replacing a
 * builtin module, but the adapters' ESM imports read the same `node:child_process` export object, so
 * patching it here takes effect for them. The auth child process also runs under `sandbox-exec`
 * denying exec of `/usr/bin/security`, so a regression in this stub still cannot reach the Keychain.
 */
import { createRequire } from "node:module";
import { promisify } from "node:util";

const cp = createRequire(import.meta.url)("node:child_process");
const calls: string[] = [];
(globalThis as Record<string, unknown>).__stubbedCredentialExec = calls;

const BACKENDS = [/\/security$/, /(^|\/)secret-tool$/, /(^|\/)powershell(\.exe)?$/, /(^|\/)pwsh$/];
const isBackend = (file: unknown) => typeof file === "string" && BACKENDS.some((re) => re.test(file));
const refusal = () => Object.assign(new Error("credential backend stubbed by mt#5496 probe"), { code: "EPERM" });

const realExecFile = cp.execFile;
const realSpawn = cp.spawn;
const realExecFileSync = cp.execFileSync;
const realSpawnSync = cp.spawnSync;

function execFile(this: unknown, file: string, ...rest: unknown[]) {
  if (!isBackend(file)) return realExecFile.call(this, file, ...rest);
  calls.push(`execFile ${file} ${Array.isArray(rest[0]) ? (rest[0] as string[])[0] ?? "" : ""}`.trim());
  const cb = rest.find((x) => typeof x === "function") as ((e: Error, o: string, s: string) => void) | undefined;
  if (cb) queueMicrotask(() => cb(refusal(), "", ""));
  return { on: () => undefined, kill: () => false, stdin: null };
}
// Keep `promisify(execFile)` resolving to `{stdout, stderr}` exactly as the real one does.
(execFile as unknown as Record<symbol, unknown>)[promisify.custom] = (file: string, ...rest: unknown[]) =>
  isBackend(file)
    ? (calls.push(`execFile ${file} ${Array.isArray(rest[0]) ? (rest[0] as string[])[0] ?? "" : ""}`.trim()), Promise.reject(refusal()))
    : (realExecFile as Record<symbol, (...a: unknown[]) => Promise<unknown>>)[promisify.custom](file, ...rest);

function spawn(this: unknown, file: string, ...rest: unknown[]) {
  if (!isBackend(file)) return realSpawn.call(this, file, ...rest);
  calls.push(`spawn ${file}`);
  throw refusal();
}
function execFileSync(this: unknown, file: string, ...rest: unknown[]) {
  if (!isBackend(file)) return realExecFileSync.call(this, file, ...rest);
  calls.push(`execFileSync ${file}`);
  throw refusal();
}
function spawnSync(this: unknown, file: string, ...rest: unknown[]) {
  if (!isBackend(file)) return realSpawnSync.call(this, file, ...rest);
  calls.push(`spawnSync ${file}`);
  return { status: 1, error: refusal(), stdout: "", stderr: "" };
}
cp.execFile = execFile;
cp.spawn = spawn;
cp.execFileSync = execFileSync;
cp.spawnSync = spawnSync;
