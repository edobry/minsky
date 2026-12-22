#!/usr/bin/env bun
/**
 * Leads the Reviewer's public address to the cluster, and back to the Mac.
 *
 * Tailscale sends the address to one port on this Mac, before and after. What changes is who
 * listens there: the Mac's own Reviewer or the bridge job. So these commands only read the
 * Tailscale routes. While nobody listens, GitHub gets an error and records the webhook as
 * failed. The last step finds those and has them sent again.
 */
import { homedir, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import {
  reviewerOwner,
  writeReviewerOwner,
  type Owner,
} from "../../packages/shared/src/local-service-ownership";
import { NAMESPACE, REVIEWER_PORT, bridgeJob } from "./bridge";
import { gitHub, recover, reviewerApp, type GitHub } from "./deliveries";

const USAGE = `Usage: bun address.ts <switch | switch-back> --since TIME [options] [--execute]

  switch          lead the Reviewer's public address to the cluster
  switch-back     lead it to the Reviewer on this Mac again
  --since TIME    when the previous Reviewer stopped, such as 2027-01-03T14:05:00Z.
                  Webhooks that failed after that are sent again.
  --home FOLDER   the cluster's private folder
  --profile NAME  name of the Minikube profile (${NAMESPACE})

For a rehearsal:
  --port PORT     another port than ${REVIEWER_PORT}
  --state FOLDER  another folder for local-service-ownership.json
  --private       accept an address that only your own devices can reach

Without --execute nothing is changed.`;

const SERVICE = "minsky-reviewer";
const COMMAND_MS = 15_000;
const ANSWER_MS = 5000;
const POLL_MS = 1000;
/** Start of the job, two kubectl calls and the checks of the pod, each at its limit. */
const BRIDGE_READY_MS = 60_000;
/** Time for a person to start the tray app. */
const MAC_READY_MS = 600_000;

export interface Request {
  to: Owner;
  since: Date;
  execute: boolean;
  home: string;
  profile: string;
  port: number;
  state: string;
  private: boolean;
}

export function parse(argv: string[], home = homedir()): Request {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: "string", default: "" },
      home: { type: "string", default: `${home}/.local/share/minsky/cluster` },
      profile: { type: "string", default: NAMESPACE },
      port: { type: "string", default: String(REVIEWER_PORT) },
      state: { type: "string", default: `${home}/.local/state/minsky` },
      private: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if ((command !== "switch" && command !== "switch-back") || rest.length) throw Error(USAGE);
  const since = new Date(values.since);
  // Without a time zone the same text means different moments on GitHub and here.
  if (!/(Z|[+-]\d\d:\d\d)$/.test(values.since) || Number.isNaN(+since))
    throw Error("--since needs a time with its zone, such as 2027-01-03T14:05:00Z.");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535)
    throw Error("--port must be a whole number from 1024 to 65535.");
  for (const folder of [values.home, values.state])
    if (!isAbsolute(folder)) throw Error(`${folder} must be an absolute path.`);
  return {
    to: command === "switch" ? "external" : "native",
    since,
    execute: values.execute,
    home: values.home,
    profile: values.profile,
    port,
    state: values.state,
    private: values.private,
  };
}

/** The parts of `tailscale serve status --json` that decide where a request goes. */
export interface Routes {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
}

/** The address whose webhooks Tailscale sends to this port. The public one wins. */
export function addressOf(routes: Routes, port: number) {
  const found = Object.entries(routes.Web ?? {})
    .filter(([, { Handlers = {} }]) => {
      // A route for the exact path would win over the one for everything.
      const target = Handlers["/webhook"] ?? Handlers["/webhook/"] ?? Handlers["/"];
      return target?.Proxy === `http://127.0.0.1:${port}`;
    })
    .map(([host]) => ({
      origin: new URL(`https://${host}`).origin,
      open: routes.AllowFunnel?.[host] === true,
    }));
  return found.find(({ open }) => open) ?? found[0];
}

export interface Answer {
  status: number;
  text: string;
}
export interface World {
  owner(): Promise<Owner | "invalid">;
  giveTo(owner: Owner): Promise<void>;
  routes(): Promise<Routes>;
  /** One entry for each Reviewer pod: is it ready? Undefined if the cluster does not answer. */
  pods(): Promise<boolean[] | undefined>;
  jobLoaded(): Promise<boolean>;
  /** Undefined if nobody listens. */
  get(url: string): Promise<Answer | undefined>;
  github: GitHub;
  sleep(ms: number): Promise<void>;
  now(): number;
}

function isMacReviewer({ status, text }: Answer): boolean {
  if (status !== 200) return false;
  try {
    return JSON.parse(text).service === SERVICE;
  } catch {
    // intentional-swallow: the bridge and other programs answer in plain text.
    return false;
  }
}
const isBridge = ({ status, text }: Answer) => status === 200 && text === "ready";
/** What each owner answers when it can take webhooks. */
const READY = {
  external: { path: "/ready", check: isBridge },
  native: { path: "/health", check: isMacReviewer },
};

async function obstacles(world: World, request: Request, routes: Routes): Promise<string[]> {
  const { to, port } = request;
  const found: string[] = [];
  const address = addressOf(routes, port);
  if (!address) found.push(`No Tailscale address leads to port ${port}.`);
  else if (!address.open && !request.private)
    found.push(`${address.origin} is not public, so GitHub cannot reach it.`);
  const owner = await world.owner();
  if (owner === "invalid") found.push("local-service-ownership.json cannot be read.");
  const pods = await world.pods();
  if (to === "native") {
    if (pods?.length) found.push("The Reviewer in the cluster still runs. Stop it first.");
    return found;
  }
  if (!(await world.jobLoaded())) found.push("The bridge job is not installed.");
  if (!pods) found.push("The cluster does not answer.");
  else if (pods.filter(Boolean).length !== 1)
    found.push("The cluster needs exactly one Reviewer that is ready.");
  if (owner === "native" && (await world.get(`http://127.0.0.1:${port}/health`)))
    found.push(`Port ${port} is still in use. Stop the Reviewer on this Mac first.`);
  return found;
}

/** Returns the exit code: 0 when all is done or could be done, 1 when something is in the way. */
export async function move(
  request: Request,
  world: World,
  say: (line: string) => void
): Promise<number> {
  const { to, port, execute, since } = request;
  const before = await world.routes();
  const blocked = await obstacles(world, request, before);
  const address = addressOf(before, port);
  const place = to === "external" ? "the cluster" : "this Mac";
  say(`Reviewer: ${address?.origin ?? "no address"} -> port ${port} -> ${place}`);
  for (const reason of blocked) say(`  in the way    ${reason}`);
  // Also before a real switch, so a missing GitHub key shows while nothing has changed yet.
  await recover(world.github, since, false, say);
  if (blocked.length || !address) return 1;
  if (!execute) {
    say(`Would set the Reviewer's owner to "${to}", wait until it answers, and send the`);
    say("missed webhooks again. Nothing was changed. Add --execute to do this.");
    return 0;
  }

  await world.giveTo(to);
  if (to === "native") say("The bridge stops. Now quit and start the Minsky Cockpit app.");
  const { path, check } = READY[to];
  const answers = async (origin: string, limit: number) => {
    const end = world.now() + limit;
    do {
      const answer = await world.get(`${origin}${path}`);
      if (answer && check(answer)) return true;
      await world.sleep(POLL_MS);
    } while (world.now() < end);
    return false;
  };
  const limit = to === "external" ? BRIDGE_READY_MS : MAC_READY_MS;
  for (const origin of [`http://127.0.0.1:${port}`, address.origin]) {
    if (await answers(origin, limit)) say(`  answers       ${origin}`);
    else {
      say(`  no answer     ${origin}`);
      say("Webhooks fail until this is repaired. Repeat the command, or go the other way.");
      return 1;
    }
  }
  if (!Bun.deepEquals(await world.routes(), before)) {
    say("Somebody changed the Tailscale routes in the meantime. Check them.");
    return 1;
  }
  return (await recover(world.github, since, true, say, world.sleep)) ? 0 : 1;
}

function thisMac({ home, profile, port, state }: Request): World {
  const env = { MINSKY_STATE_DIR: state };
  const run = async (argv: string[]) => {
    const child = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: COMMAND_MS,
    });
    const text = await new Response(child.stdout).text();
    return (await child.exited) === 0 ? text : undefined;
  };
  return {
    owner: () => reviewerOwner(env),
    giveTo: (owner) => writeReviewerOwner(env, owner),
    async routes() {
      const text = await run(["tailscale", "serve", "status", "--json"]);
      if (text === undefined) throw Error("Tailscale does not answer.");
      return JSON.parse(text) as Routes;
    },
    async pods() {
      const text = await run([
        ...["kubectl", `--kubeconfig=${home}/kubeconfig`, `--context=${profile}`],
        ...[`--namespace=${NAMESPACE}`, "get", "pods", "-l", "app=reviewer", "-o", "json"],
      ]);
      if (text === undefined) return undefined;
      const { items } = JSON.parse(text) as {
        items: { status?: { conditions?: { type: string; status: string }[] } }[];
      };
      return items.map(
        ({ status }) =>
          status?.conditions?.some((one) => one.type === "Ready" && one.status === "True") ?? false
      );
    },
    async jobLoaded() {
      const { label } = bridgeJob({ home, profile }, { port, state });
      const target = `gui/${userInfo().uid}/${label}.${profile}`;
      return (await run(["launchctl", "print", target])) !== undefined;
    },
    async get(url) {
      try {
        const response = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(ANSWER_MS),
        });
        return { status: response.status, text: await response.text() };
      } catch (error) {
        // Somebody who accepts the connection but does not answer still holds the port.
        if ((error as Error).name === "TimeoutError") return { status: 0, text: "" };
        return undefined;
      }
    },
    github: gitHub(() => reviewerApp(process.env, homedir()), process.env.GITHUB_API_URL),
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
  };
}

if (import.meta.main)
  try {
    const request = parse(Bun.argv.slice(2));
    process.exitCode = await move(request, thisMac(request), (line) =>
      process.stdout.write(`${line}\n`)
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
