#!/usr/bin/env bun
/**
 * Leads the Reviewer's public address to the cluster, and back to the Mac.
 *
 * Tailscale sends the address to a port on this Mac. The Mac's own Reviewer and the one in
 * the cluster each have a port, so the move changes the target of one Tailscale entry and
 * nothing else. Between the stop of the old Reviewer and this change GitHub gets errors and
 * records the webhooks as failed. The last step finds those and has them sent again.
 */
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import {
  REVIEWER_PORTS,
  reviewerOwner,
  writeReviewerOwner,
  type Owner,
} from "../../packages/shared/src/local-service-ownership";
import { gitHub, recover, reviewerApp, type GitHub } from "./deliveries";

const NAMESPACE = "local-minsky";
const USAGE = `Usage: bun address.ts <switch | switch-back> --since TIME [options] [--execute]

  switch         lead the Reviewer's public address to the cluster
  switch-back    lead it to the Reviewer on this Mac again
  --since TIME   when the previous Reviewer stopped, such as 2027-01-03T14:05:00Z.
                 Webhooks that failed after that are sent again.
  --home FOLDER  the cluster's private folder, which holds its kubeconfig
  --profile NAME name of the Minikube profile (${NAMESPACE})
  --cluster-off  switch back although the cluster does not answer. Only when it is stopped:
                 a Reviewer that still runs there would work beside the one on the Mac.

For a rehearsal:
  --mac-port PORT, --cluster-port PORT   other ports than ${REVIEWER_PORTS.native} and ${REVIEWER_PORTS.external}
  --state FOLDER                         another folder for local-service-ownership.json
  --private                              use an address that only your own devices can reach

Without --execute nothing is changed.`;

const SERVICE = "minsky-reviewer";
const COMMAND_MS = 15_000;
const ANSWER_MS = 5000;
const POLL_MS = 1000;
/** Time for a person to start the tray app. */
const START_MS = 600_000;
/** The entry works as soon as Tailscale has it. This allows for a slow first request. */
const ADDRESS_MS = 30_000;

export interface Request {
  to: Owner;
  since: Date;
  execute: boolean;
  ports: Record<Owner, number>;
  state: string;
  home: string;
  profile: string;
  clusterOff: boolean;
  private: boolean;
}

export function parse(argv: string[], home = homedir()): Request {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: "string", default: "" },
      "mac-port": { type: "string", default: String(REVIEWER_PORTS.native) },
      "cluster-port": { type: "string", default: String(REVIEWER_PORTS.external) },
      state: { type: "string", default: `${home}/.local/state/minsky` },
      home: { type: "string", default: `${home}/.local/share/minsky/cluster` },
      profile: { type: "string", default: NAMESPACE },
      "cluster-off": { type: "boolean", default: false },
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
  const port = (option: "mac-port" | "cluster-port") => {
    const value = Number(values[option]);
    if (!Number.isInteger(value) || value < 1024 || value > 65_535)
      throw Error(`--${option} must be a whole number from 1024 to 65535.`);
    return value;
  };
  for (const folder of [values.state, values.home])
    if (!isAbsolute(folder)) throw Error(`${folder} must be an absolute path.`);
  return {
    to: command === "switch" ? "external" : "native",
    since,
    execute: values.execute,
    ports: { native: port("mac-port"), external: port("cluster-port") },
    state: values.state,
    home: values.home,
    profile: values.profile,
    clusterOff: values["cluster-off"],
    private: values.private,
  };
}

/** The parts of `tailscale serve status --json` that decide where a request goes. */
export interface Routes {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
}
export interface Address {
  /** Host and port, as Tailscale names the entry. */
  host: string;
  origin: string;
}

const local = (port: number) => `http://127.0.0.1:${port}`;

/** The entry that sends webhooks to one of these ports now. */
export function addressOf(
  { Web = {}, AllowFunnel = {} }: Routes,
  ports: number[],
  open: boolean
): Address | undefined {
  for (const [host, { Handlers = {} }] of Object.entries(Web)) {
    if ((AllowFunnel[host] === true) !== open) continue;
    // A route for the exact path would win over the one for everything.
    if (Handlers["/webhook"] || Handlers["/webhook/"]) continue;
    if (ports.some((port) => Handlers["/"]?.Proxy === local(port)))
      return { host, origin: new URL(`https://${host}`).origin };
  }
  return undefined;
}

/** The same routes with one other target. */
export function withTarget(routes: Routes, { host }: Address, port: number): Routes {
  const next = structuredClone(routes);
  const entry = next.Web?.[host]?.Handlers?.["/"];
  if (entry) entry.Proxy = local(port);
  return next;
}

/**
 * What answers at an address: a Reviewer that takes webhooks, one that only finishes its
 * work, nobody at all, or something that is not recognized as a Reviewer.
 */
export type Presence = "ready" | "stopping" | "nobody" | "unknown";

export interface World {
  owner(): Promise<Owner | "invalid">;
  giveTo(owner: Owner): Promise<void>;
  routes(): Promise<Routes>;
  /** Changes the target of this entry. Funnel, which makes it public, stays as it is. */
  lead(address: Address, port: number, open: boolean): Promise<void>;
  look(origin: string): Promise<Presence>;
  /** Reviewer pods in the cluster, also those that only finish. Undefined if it does not answer. */
  pods(): Promise<number | undefined>;
  github: GitHub;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const PLACE = { native: "on this Mac", external: "in the cluster" };

/** Returns the exit code: 0 when all is done or could be done, 1 when something is in the way. */
export async function move(
  request: Request,
  world: World,
  say: (line: string) => void
): Promise<number> {
  const { to, ports, execute, since } = request;
  const from = to === "external" ? "native" : "external";
  const target = local(ports[to]);
  const before = await world.routes();
  const address = addressOf(before, Object.values(ports), !request.private);
  say(`${address?.origin ?? "No address"} -> ${target}, the Reviewer ${PLACE[to]}`);

  const blocked: string[] = [];
  if (!address) blocked.push("No Tailscale address of the wanted kind leads to a Reviewer.");
  if ((await world.owner()) === "invalid")
    blocked.push("local-service-ownership.json cannot be read.");
  // Two Reviewers would renew the same sign-in and do every periodic job twice.
  const still = `The Reviewer ${PLACE[from]} still runs`;
  if (from === "native") {
    if ((await world.look(local(ports.native))) !== "nobody")
      blocked.push(`${still}, or something else uses port ${ports.native}. Stop it first.`);
  } else {
    // The port alone proves nothing: a Reviewer that finishes its reviews is not ready, and
    // the Service leads only to ready ones.
    const pods = request.clusterOff ? 0 : await world.pods();
    if (pods === undefined)
      blocked.push("The cluster does not answer. If it is stopped, add --cluster-off.");
    if (pods || ["ready", "stopping"].includes(await world.look(local(ports.external))))
      blocked.push(`${still}. Stop it and wait until its pod is gone.`);
  }
  if (to === "external" && (await world.look(target)) !== "ready")
    blocked.push("The Reviewer in the cluster does not answer.");
  for (const reason of blocked) say(`  in the way    ${reason}`);
  // Also before a real switch, so a missing GitHub key shows while nothing has changed yet.
  await recover(world.github, since, false, execute ? () => {} : say);
  if (blocked.length || !address) return 1;
  if (!execute) {
    say(`Would set the Reviewer's owner to "${to}", wait until it answers, change this one`);
    say("Tailscale entry, and have the missed webhooks sent again.");
    say("Nothing was changed. Add --execute to do this.");
    return 0;
  }

  const answers = async (origin: string, limit: number) => {
    const end = world.now() + limit;
    while ((await world.look(origin)) !== "ready") {
      if (world.now() >= end) {
        say(`  no answer     ${origin}`);
        say("Webhooks fail until this is repaired. Repeat the command, or go the other way.");
        return false;
      }
      await world.sleep(POLL_MS);
    }
    say(`  answers       ${origin}`);
    return true;
  };
  await world.giveTo(to);
  if (to === "native") say("Now quit the Minsky Cockpit app if it runs, and start it.");
  if (!(await answers(target, START_MS))) return 1;

  const wanted = withTarget(before, address, ports[to]);
  if (!Bun.deepEquals(before, wanted)) await world.lead(address, ports[to], !request.private);
  if (!Bun.deepEquals(await world.routes(), wanted)) {
    say("The Tailscale routes are not as expected. Compare `tailscale serve status` with:");
    say(JSON.stringify(wanted));
    return 1;
  }
  say("  changed       this Tailscale entry, and no other");
  if (!(await answers(address.origin, ADDRESS_MS))) return 1;
  return (await recover(world.github, since, true, say, world.sleep)) ? 0 : 1;
}

export async function look(origin: string): Promise<Presence> {
  try {
    const response = await fetch(`${origin}/ready`, {
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    const { service } = (await response.json()) as { service?: string };
    if (service !== SERVICE) return "unknown";
    return response.ok ? "ready" : "stopping";
  } catch (error) {
    // intentional-swallow: no answer, or not a Reviewer's. Only a refusal means a free port.
    return (error as { code?: string }).code === "ECONNREFUSED" ? "nobody" : "unknown";
  }
}

async function run(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: COMMAND_MS,
  });
  const [text, problem] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if ((await child.exited) !== 0) throw Error(`${argv.slice(0, 2).join(" ")}: ${problem.trim()}`);
  return text;
}

function thisMac({ state, home, profile }: Request): World {
  const env = { MINSKY_STATE_DIR: state };
  return {
    owner: () => reviewerOwner(env),
    giveTo: (owner) => writeReviewerOwner(env, owner),
    routes: async () => JSON.parse(await run(["tailscale", "serve", "status", "--json"])),
    async lead({ host }, port, open) {
      // `serve` would switch Funnel off for this entry, and `funnel` would switch it on.
      const https = `--https=${host.slice(host.lastIndexOf(":") + 1)}`;
      await run(["tailscale", open ? "funnel" : "serve", "--bg", "--yes", https, local(port)]);
    },
    look,
    async pods() {
      try {
        const names = await run([
          ...["kubectl", `--kubeconfig=${home}/kubeconfig`, `--context=${profile}`],
          ...[`--namespace=${NAMESPACE}`, "get", "pods", "--selector=app=reviewer"],
          ...["--output=name", "--request-timeout=10s"],
        ]);
        return names.split("\n").filter(Boolean).length;
      } catch {
        // intentional-swallow: the caller refuses when the cluster does not answer.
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
