/**
 * The REAL Minsky MCP server for mt#5495: `minsky mcp start --http --require-auth`, run from the
 * repository's built bundle with disposable state. Nothing of the operator's is reachable from it:
 *
 * - the environment is built from nothing (`env -i` semantics): no inherited `MINSKY_*`, no DSN;
 * - HOME, XDG config/state and MINSKY_STATE_DIR all point into a fresh temp directory, so the
 *   operator's `~/.config/minsky/config.yaml` (and the database it names) is never read;
 * - a synthetic bearer token is required on every request; a request without it gets 401.
 *
 * A loopback recorder sits in front of it and refuses any request without the same token, so no
 * unauthenticated port is open. It logs JSON-RPC methods and `tools/call` names, which is how the
 * probe tells registration (`tools/list`) apart from invocation (`tools/call`).
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO } from "./stage.ts";

export const MCP_SERVER_NAME = "minsky";
export const MCP_TOOL = "debug_echo";

export function minskyBundle(): string {
  return process.env.MINSKY_BUNDLE ?? join(REPO, "dist/minsky.js");
}

export type MinskyMcp = {
  url: string;
  directUrl: string;
  headers: Record<string, string>;
  methods: string[];
  calls: string[];
  version: string | null;
  bundle: string;
  stateDirEmptyOfDsn: boolean;
  stop: () => Promise<{ exitCode: number | null; stateRemoved: boolean }>;
};

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

export async function startMinskyMcp(): Promise<MinskyMcp> {
  const bundle = minskyBundle();
  if (!existsSync(bundle)) throw new Error(`Minsky bundle not found at ${bundle}; run \`bun run build\` at the repo root or set MINSKY_BUNDLE`);
  const state = mkdtempSync(join(tmpdir(), "mt5495-minsky-"));
  for (const d of ["home", "state", "config"]) mkdirSync(join(state, d), { recursive: true });
  // Everything after the scratch state exists is released on failure: the process and the state.
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const token = `synthetic-mt5495-${crypto.randomUUID()}`;
    const port = await freePort();
    const bunDir = dirname(process.execPath);
    proc = Bun.spawn([process.execPath, bundle, "mcp", "start", "--http", "--host=127.0.0.1", `--port=${port}`, "--require-auth"], {
      cwd: state,
      env: {
        PATH: `${bunDir}:/usr/bin:/bin`,
        HOME: join(state, "home"),
        XDG_CONFIG_HOME: join(state, "config"),
        XDG_STATE_HOME: join(state, "state"),
        MINSKY_STATE_DIR: join(state, "state"),
        MINSKY_MCP_AUTH_TOKEN: token,
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    const upstream = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const ok = await fetch(`${upstream}/health`).then((r) => r.ok, () => false);
      if (ok) break;
      if (Date.now() > deadline) {
        throw new Error("Minsky MCP did not become healthy within 30s");
      }
      await Bun.sleep(250);
    }
    const health = await fetch(`${upstream}/health`).then((r) => r.json() as Promise<Record<string, unknown>>);
    const methods: string[] = [];
    const calls: string[] = [];
    const recorder = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: async (req) => {
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        const body = req.method === "POST" ? await req.text() : undefined;
        if (body) {
          try {
            const parsed = JSON.parse(body);
            for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
              if (m?.method) methods.push(m.method);
              if (m?.method === "tools/call") calls.push(String(m.params?.name));
            }
          } catch {
            // intentional-swallow: a non-JSON body is forwarded unchanged and simply not recorded
          }
        }
        const headers = new Headers(req.headers);
        headers.delete("host");
        const url = new URL(req.url);
        return fetch(`${upstream}${url.pathname}${url.search}`, { method: req.method, headers, body });
      },
    });
    return {
      url: `http://127.0.0.1:${recorder.port}/mcp`,
      /** The real server's own listener, bypassing the recorder: auth is checked here too. */
      directUrl: `${upstream}/mcp`,
      headers: { authorization: `Bearer ${token}` },
      methods,
      calls,
      version: typeof health.version === "string" ? health.version : null,
      bundle,
      stateDirEmptyOfDsn: !existsSync(join(state, "config/minsky/config.yaml")),
      stop: async () => {
        recorder.stop(true);
        proc!.kill("SIGTERM");
        const exitCode = await Promise.race([proc!.exited, Bun.sleep(5000).then(() => null)]);
        if (exitCode === null) proc!.kill("SIGKILL");
        try {
          rmSync(state, { recursive: true, force: true });
        } catch {
          // intentional-swallow: reported as stateRemoved=false, which fails run.mcp_stopped_cleanly
        }
        return { exitCode, stateRemoved: !existsSync(state) };
      },
    };
  } catch (e) {
    proc?.kill("SIGKILL");
    if (proc) await Promise.race([proc.exited, Bun.sleep(5000)]);
    try {
      rmSync(state, { recursive: true, force: true });
    } catch (cleanupError) {
      // The startup error is the one to surface; the cleanup failure rides along with it.
      throw new Error(`${String((e as Error)?.message ?? e)} (and removing its scratch state failed: ${String((cleanupError as Error)?.message ?? cleanupError)})`);
    }
    throw e;
  }
}

export type DirectProbe = { unauthenticated: number; unauthenticatedServer: number; initialize: number; toolListed: boolean };

/**
 * One direct call path independent of any CLI: proves the server and auth work. The unauthenticated
 * request goes both to the recorder and straight to the real server's listener, so a recorder that
 * rejects on its own cannot hide a server that would accept.
 */
export async function directProbe(m: MinskyMcp): Promise<DirectProbe> {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mt5495-probe", version: "1" } } };
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const unauth = await fetch(m.url, { method: "POST", headers: h, body: JSON.stringify(init) });
  const unauthServer = await fetch(m.directUrl, { method: "POST", headers: h, body: JSON.stringify(init) });
  await unauth.text();
  await unauthServer.text();
  const ok = await fetch(m.url, { method: "POST", headers: { ...h, ...m.headers }, body: JSON.stringify(init) });
  const sid = ok.headers.get("mcp-session-id");
  await ok.text();
  const list = await fetch(m.url, {
    method: "POST",
    headers: { ...h, ...m.headers, ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  const text = await list.text();
  return { unauthenticated: unauth.status, unauthenticatedServer: unauthServer.status, initialize: ok.status, toolListed: text.includes(`"${MCP_TOOL}"`) };
}
