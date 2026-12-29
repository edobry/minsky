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
export function createApiLauncher() {
  const directory = mkdtempSync(join(tmpdir(), "minsky-drive-"));
  const path = join(directory, "codex");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    const adapter = installedAdapter();
    const program = `#!/usr/bin/env bun
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
const adapter = ${JSON.stringify(adapter)} ?? realpathSync(Bun.which("codex-acp"));
const cli = Bun.resolveSync("@openai/codex/bin/codex.js", dirname(adapter));
process.execve(process.execPath, [
  process.execPath, "--no-env-file", cli, "app-server",
  "-c", 'model_provider="${API_PROVIDER}"',
  "-c", 'model_providers.${API_PROVIDER}={name="OpenAI",base_url="https://api.openai.com/v1",env_key="OPENAI_API_KEY",wire_api="responses"}',
], process.env);
`;
    writeFileSync(path, program, { mode: 0o700, flag: "wx" });
    return { path, close };
  } catch (error) {
    close();
    throw error;
  }
}
