import { isIP } from "node:net";
import { z } from "zod";
import type { OpsLoopHealth } from "./loop-host";

// The chart supplies the expected schedule separately from the settings that
// enable jobs. Deriving it from the running loops would hide a missing job.
const schedule = z
  .array(
    z.strictObject({
      name: z.string().min(1),
      mode: z.enum(["dry-run", "live"]),
      intervalMs: z.number().int().positive().optional(),
    })
  )
  .min(1);

type Job = Pick<OpsLoopHealth, "name" | "enabled" | "scheduled" | "mode" | "intervalMs">;
type Expected = z.infer<typeof schedule>;
const READY = "/minsky-ops/ready";
const LIVE = "/minsky-ops/live";

function matches(jobs: readonly Job[], expected: Expected): boolean {
  const active = jobs.filter((job) => job.enabled);
  return (
    active.length === expected.length &&
    expected.every((want) =>
      active.some(
        (job) =>
          job.name === want.name &&
          job.mode === want.mode &&
          job.scheduled &&
          (want.intervalMs === undefined || job.intervalMs === want.intervalMs)
      )
    )
  );
}

function podAddress(host: string): boolean {
  switch (isIP(host)) {
    case 4:
      return host !== "0.0.0.0" && !host.startsWith("127.");
    case 6: {
      if (host.includes("%")) return false;
      const ip = new URL(`http://[${host}]`).hostname;
      return ip !== "[::]" && ip !== "[::1]" && !ip.startsWith("[::ffff:");
    }
    default:
      return false;
  }
}

/** Bind only the pod address provided by Kubernetes. Nothing here serves the health JSON. */
export function podProbes(
  env: Record<string, string | undefined>,
  read: () => readonly Job[] | undefined
) {
  const hostname = env.OPS_PROBE_POD_IP;
  const raw = env.OPS_PROBE_SCHEDULE;
  if (hostname === undefined && raw === undefined) return undefined;
  if (env.OPS_EXCLUSIVE_STATE !== "true" || !hostname || !podAddress(hostname) || !raw) {
    throw new Error("Ops probes require exclusive state, the pod IP and the expected schedule");
  }
  const expected = schedule.parse(JSON.parse(raw));
  if (new Set(expected.map((job) => job.name)).size !== expected.length) {
    throw new Error("Duplicate job in the expected Ops schedule");
  }
  return {
    hostname,
    fetch(req: Request): Response {
      const path = new URL(req.url).pathname;
      if (req.method !== "GET" || (path !== READY && path !== LIVE)) {
        return new Response(null, { status: 404 });
      }
      const jobs = read();
      // A changed schedule must not restart the process in the middle of a tick.
      const ok = jobs !== undefined && (path === LIVE || matches(jobs, expected));
      return new Response(null, { status: ok ? 200 : 503 });
    },
  };
}

type Listener = { port: number | undefined; stop(force: boolean): void | Promise<void> };
type Binding = { port: number; hostname: string; fetch(req: Request): Response };
export type ServeHealth = (settings: Binding) => Listener;

/** Bind before scheduling and roll back the private socket if the second bind fails. */
export function bindHealth(
  serve: ServeHealth,
  local: Pick<Binding, "hostname" | "port">,
  health: () => object | undefined,
  pod: ReturnType<typeof podProbes>
): Listener {
  const owner = serve({
    ...local,
    fetch(req) {
      if (req.method !== "GET" || new URL(req.url).pathname !== "/health") {
        return new Response("Not Found", { status: 404 });
      }
      const body = health();
      return body
        ? Response.json(body)
        : Response.json({ status: "required_state_unavailable" }, { status: 503 });
    },
  });
  if (!pod) return owner;
  try {
    const status = serve({ ...pod, port: local.port });
    return {
      port: owner.port,
      async stop(force) {
        try {
          await status.stop(force);
        } finally {
          await owner.stop(force);
        }
      },
    };
  } catch (error) {
    // Startup is synchronous. No connections could have been accepted yet.
    void Promise.resolve(owner.stop(true)).catch(() => {
      // intentional-swallow: startup already failed. Keep the original bind error for the caller.
    });
    throw error;
  }
}
