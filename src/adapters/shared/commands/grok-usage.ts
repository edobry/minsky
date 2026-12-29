import { delimiter, isAbsolute, join } from "node:path";
import { installedCodex as installedClient } from "@minsky/domain/capacity/codex-client";
import { createVersionRunner } from "./capacity";

// The 2.0.25 client took 42s to close its own helper on a failed start. Allow that cleanup
// before the outer deadline. Killing the CLI early can strand its background service.
const GROK_USAGE_MS = 60_000;
const MAX_BYTES = 64 * 1024;

export function grokInvocation(
  source: Readonly<Record<string, string | undefined>>,
  find: (path: string) => string | null
) {
  const home = source.HOME;
  if (!home || !isAbsolute(home)) return null;
  const search = [join(home, ".local", "bin"), source.PATH].join(delimiter);
  let path = "";
  const binary = installedClient(search, (cleanPath) => {
    path = cleanPath;
    return find(cleanPath);
  });
  if (!binary) return null;
  // Do not inherit project model endpoints, API keys or a different Grok login directory.
  return {
    argv: [binary, "usage", "--json"],
    env: { HOME: home, PATH: path, GROK_DISABLE_AUTOUPDATER: "1" },
  };
}

export async function readGrokUsage(): Promise<string | null> {
  const call = grokInvocation(process.env, (path) => Bun.which("grok", { PATH: path }));
  if (!call) return null;
  const read = createVersionRunner(
    () =>
      Bun.spawn(call.argv, {
        cwd: call.env.HOME,
        env: call.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: GROK_USAGE_MS,
        killSignal: "SIGTERM",
      }),
    MAX_BYTES,
    {
      ms: GROK_USAGE_MS,
      set: (callback, ms) => setTimeout(callback, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
  );
  try {
    const result = await read();
    return result.exitCode === 0 && !result.failure ? result.stdout : null;
  } catch {
    // intentional-swallow: the CLI can be missing and diagnostics can contain account data.
    return null;
  }
}
