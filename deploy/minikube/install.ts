#!/usr/bin/env bun
/**
 * Sets up the local production cluster on this Mac, moves the database in, and takes both
 * back. See INSTALL.md. Every command shows its plan and changes nothing. Only --execute acts.
 */
import { homedir } from "node:os";
import { statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  NAMESPACE,
  installSteps,
  obstacles,
  perform,
  type Plan,
  type Settings,
} from "./install-steps";
import { backupPlan, databasePlan, handbackPlan, removePlan } from "./install-data";
import { SERVICES, signInPlan, startPlan, stopPlan, type Service } from "./install-services";
import { jobSteps } from "./jobs";
import { thisMac, type Mac } from "./mac";

const USAGE = `Usage: bun install.ts <command> [options] [--execute]

  install                    cluster, storage, network rules, certificates, logins, images, and
                             the Claude program for the Reviewer (a download of 350 MB)
  database --from CONTAINER  copy a stopped database into the cluster and start it there
  backup                     start the backup and its check
  jobs                       the Mac jobs that look after the cluster
  sign-in                    a person signs the cluster's Reviewer in to ChatGPT, on this Mac
  start ops|reviewer         start a service in the cluster, once it is off on this Mac
  stop ops|reviewer          stop it there, so that this Mac can take it back
  handback --to CONTAINER    copy the database out again, into a new container
  remove [--with-database]   take the cluster and its jobs away, but keep backups and their key

  --home FOLDER              private folder for keys and settings
  --profile NAME             name of the Minikube profile (${NAMESPACE})
  --port PORT                database on 127.0.0.1 (51282); the next two are the cluster's API and the Reviewer
  --cpus N  --memory-mib N   limits of the whole cluster (4, 8192)
  --db-image, --reviewer-image, --ops-image IMAGE
  --record FILE              Ops only: the Mac's ops-loops.json, or a new file when stopping
  --mac-port PORT, --state FOLDER
                             rehearsals only: where start looks for the same service on this Mac,
                             and the folder for local-service-ownership.json
  --reviewer-secrets FOLDER  one file per secret of the Reviewer, named like its variable
  --remove-old-images        install only: a cluster that exists also drops images that no pod has
                             used for a day. A new cluster does so anyway. Restarts its kubelet

Without --execute nothing is changed.`;

const COMMANDS = [
  ...(["install", "database", "backup", "jobs", "sign-in"] as const),
  ...(["start", "stop", "handback", "remove"] as const),
];
type Command = (typeof COMMANDS)[number];
/** Names that belong to someone else. */
const FOREIGN = ["minikube", "minsky-audit-pg"];

export interface Request {
  command: Command;
  execute: boolean;
  settings: Settings;
  container: string;
  withDatabase: boolean;
  service: Service;
  record?: string;
  /** Where this Mac's own service answers. Only a rehearsal looks at another port. */
  macPort?: number;
  /** Folder of local-service-ownership.json, which says who runs what. */
  state: string;
}

/** Whether this is the user's home folder or contains it, however the path is written. */
function holdsHome(folder: string, home: string): boolean {
  const id = (path: string) => {
    const found = statSync(path, { throwIfNoEntry: false });
    return found && `${found.dev}:${found.ino}`;
  };
  const given = id(folder);
  for (let path = resolve(home); ; path = dirname(path)) {
    if (path === resolve(folder) || (given && given === id(path))) return true;
    if (path === dirname(path)) return false;
  }
}

export function parse(argv: string[], home = homedir()): Request {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      home: { type: "string", default: `${home}/.local/share/minsky/cluster` },
      profile: { type: "string", default: NAMESPACE },
      port: { type: "string", default: "51282" },
      cpus: { type: "string", default: "4" },
      "memory-mib": { type: "string", default: "8192" },
      "db-image": { type: "string", default: "pgvector/pgvector:pg17" },
      "reviewer-image": { type: "string", default: "minsky-reviewer:local" },
      "ops-image": { type: "string", default: "minsky-ops:local" },
      "reviewer-secrets": { type: "string" },
      from: { type: "string", default: "" },
      to: { type: "string", default: "" },
      "with-database": { type: "boolean", default: false },
      record: { type: "string" },
      "mac-port": { type: "string" },
      state: { type: "string" },
      "remove-old-images": { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
    },
  });
  const command = COMMANDS.find((known) => known === positionals[0]);
  const service = SERVICES.find((known) => known === positionals[1]);
  const about = command === "start" || command === "stop";
  if (!command || positionals.length > (about ? 2 : 1)) throw Error(USAGE);
  if (about && !service) throw Error(`${command} needs one of ${SERVICES.join(", ")}.`);
  if (values["remove-old-images"] && command !== "install")
    throw Error("--remove-old-images belongs to install.");
  // A rehearsal must not look at or write what belongs to the live services, and the live
  // cluster must not look anywhere else.
  const own = [values.state, values["mac-port"]];
  if (values.profile === NAMESPACE && own.some((value) => value !== undefined))
    throw Error(`--state and --mac-port are for rehearsals, not for ${NAMESPACE}.`);
  if (about && values.profile !== NAMESPACE && own.includes(undefined))
    throw Error(`${command} in a rehearsal needs --state and --mac-port.`);
  const count = (
    option: "port" | "cpus" | "memory-mib" | "mac-port",
    least: number,
    most: number
  ) => {
    const value = Number(values[option]);
    if (!Number.isInteger(value) || value < least || value > most)
      throw Error(`--${option} must be a whole number from ${least} to ${most}.`);
    return value;
  };
  if (!/^[a-z][a-z0-9-]{2,38}[a-z0-9]$/.test(values.profile) || FOREIGN.includes(values.profile))
    throw Error(`--profile ${values.profile} is not allowed.`);
  for (const folder of [
    values.home,
    ...[values["reviewer-secrets"], values.record, values.state].map((given) => given ?? "/"),
  ])
    if (!isAbsolute(folder)) throw Error(`${folder} must be an absolute path.`);
  if (holdsHome(values.home, home))
    throw Error(
      `--home ${values.home} holds your own files. Give the cluster a folder of its own.`
    );
  const container = command === "database" ? values.from : values.to;
  if (["database", "handback"].includes(command) && !/^[\w][\w.-]{1,60}$/.test(container))
    throw Error(`${command} needs --${command === "database" ? "from" : "to"} CONTAINER.`);
  return {
    command,
    execute: values.execute,
    container,
    withDatabase: values["with-database"],
    service: service ?? "ops",
    record: values.record,
    macPort: values["mac-port"] === undefined ? undefined : count("mac-port", 1024, 65_535),
    state: values.state ?? `${home}/.local/state/minsky`,
    settings: {
      home: values.home,
      profile: values.profile,
      port: count("port", 10_000, 65_533),
      cpus: count("cpus", 2, 12),
      memoryMib: count("memory-mib", 4096, 65_536),
      images: {
        db: values["db-image"],
        reviewer: values["reviewer-image"],
        ops: values["ops-image"],
      },
      reviewerSecrets: values["reviewer-secrets"],
      removeOldImages: values["remove-old-images"],
    },
  };
}

function plan(mac: Mac, request: Request): Plan {
  const { command, settings, container, withDatabase, service } = request;
  switch (command) {
    case "sign-in":
      return signInPlan(mac, settings);
    case "start":
      return startPlan(mac, settings, service, request);
    case "stop":
      return stopPlan(mac, settings, service, request);
    case "install":
      return { obstacles: obstacles(mac, settings), steps: installSteps(mac, settings) };
    case "database":
      return databasePlan(mac, settings, container);
    case "backup":
      return backupPlan(mac, settings);
    case "jobs":
      return { obstacles: [], steps: jobSteps(mac, settings) };
    case "handback":
      return handbackPlan(mac, settings, container);
    case "remove":
      return removePlan(mac, settings, withDatabase);
  }
}

/** Returns the exit code: 0 when all is done or shown, 1 when something stands in the way. */
export function main(
  argv: string[],
  say: (line: string) => void,
  reach: (execute: boolean) => Mac = thisMac
): number {
  const request = parse(argv);
  const { command, execute, settings } = request;
  const { obstacles: found, steps } = plan(reach(execute), request);
  say(`${command}: cluster ${settings.profile}, folder ${settings.home}`);
  if (found.length) {
    for (const reason of found) say(`  in the way    ${reason}`);
    return 1;
  }
  const open = perform(steps, execute, say);
  if (!open) say("Nothing to do.");
  else if (!execute) say("Nothing was changed. Add --execute to do this.");
  return 0;
}

if (import.meta.main)
  try {
    process.exitCode = main(Bun.argv.slice(2), (line) => process.stdout.write(`${line}\n`));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
