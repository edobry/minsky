import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getNativeExecutablePath } from "@minsky/shared/native-distribution";

const ADAPTER = "@agentclientprotocol/codex-acp";
export const API_PROVIDER = "minsky-openai";

export function resolveInstalledAdapter(
  native: boolean,
  resolveLocal: () => string | null,
  resolveInstalled: () => string | null
): string | null {
  const local = native ? null : resolveLocal();
  if (local) return local;
  const installed = resolveInstalled();
  return installed?.endsWith(`/node_modules/${ADAPTER}/dist/index.js`) ? installed : null;
}

function installedAdapter(): string | null {
  return resolveInstalledAdapter(
    Boolean(getNativeExecutablePath()),
    () => {
      try {
        return Bun.resolveSync(ADAPTER, import.meta.dir);
      } catch {
        // intentional-swallow: production installations omit the development dependency.
        return null;
      }
    },
    () => {
      const executable = Bun.which("codex-acp");
      return executable ? realpathSync(executable) : null;
    }
  );
}

export const MISSING_CODEX_RUNTIME =
  "Codex drives require Bun on the Cockpit service PATH. Check the service environment and retry.";
export function codexRuntime(find: () => string | null = () => Bun.which("bun")): string {
  const runtime = find();
  if (!runtime) throw new Error(MISSING_CODEX_RUNTIME);
  return runtime;
}

export function codexAdapterArgs(resolve = installedAdapter): string[] {
  const installed = resolve();
  return installed ? ["--no-env-file", installed] : ["x", "--bun", `${ADAPTER}@1.8.0`];
}

/** codex-acp accepts only an executable in CODEX_PATH. Give its own app server a
 * process-scoped provider before it reads the account. No login or saved config changes.
 * The provider and its URL are fixed. Never embed request data or credentials. */
export function createApiLauncher(args: readonly string[] = codexAdapterArgs()) {
  // Installed launches already selected their entry. On a package-runner launch,
  // capture the *running* entry before adapter initialization, then drop the preload.
  const installed = args[0] === "--no-env-file" ? args[1] : null;
  const preload = `
import {realpathSync} from "node:fs";
delete process.env.BUN_OPTIONS;
const entry=realpathSync(Bun.main);
if(!entry.endsWith("/node_modules/${ADAPTER}/dist/index.js"))throw new Error("Cannot verify the Codex adapter. Check the Cockpit service PATH.");
process.env.MINSKY_CODEX_ACP_ENTRY=entry;
`;
  if (!installed && args[0] !== "x")
    throw new Error("Missing Codex adapter entry. Check the Cockpit service PATH.");
  const directory = mkdtempSync(join(tmpdir(), "minsky-drive-"));
  const path = join(directory, "codex");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    const program = `#!/usr/bin/env bun
import { dirname } from "node:path";
const adapter = ${JSON.stringify(installed)} ?? process.env.MINSKY_CODEX_ACP_ENTRY;
delete process.env.MINSKY_CODEX_ACP_ENTRY;
if(!adapter)throw new Error("No selected Codex adapter. Check the Cockpit service PATH.");
const cli = Bun.resolveSync("@openai/codex/bin/codex.js", dirname(adapter));
process.execve(process.execPath, [
  process.execPath, "--no-env-file", cli, "app-server",
  "-c", 'model_provider="${API_PROVIDER}"',
  "-c", 'model_providers.${API_PROVIDER}={name="OpenAI",base_url="https://api.openai.com/v1",env_key="OPENAI_API_KEY",wire_api="responses"}',
], process.env);
`;
    writeFileSync(path, program, { mode: 0o700, flag: "wx" });
    const env = installed
      ? { CODEX_PATH: path }
      : {
          CODEX_PATH: path,
          MINSKY_CODEX_ACP_ENTRY: "",
          BUN_OPTIONS: `--no-env-file --preload=data:text/javascript;base64,${btoa(preload)}`,
        };
    return { path, close, env };
  } catch (error) {
    close();
    throw error;
  }
}
