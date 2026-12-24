/**
 * Guard against commands that delete the live cluster (mt#6354).
 *
 * The live database, the Reviewer and Ops run in the Minikube cluster
 * `local-minsky`, which keeps its Minikube folder away from the default one, so
 * `minikube profile list` in a normal shell calls it an "invalid profile" and
 * prints the command that deletes it.
 *
 * Refused: `minikube delete` unless every `-p` names another profile in plain
 * letters; `docker rm/stop/kill/volume rm` naming the cluster, its backup or the
 * two old database containers; the system, volume and container prunes; and
 * stopping or removing the backup's compose project.
 *
 * It reads the command text only. What it does not catch is listed in
 * `docs/architecture/hooks/block-live-cluster-deletion.md`.
 */

import {
  programIndex,
  shellPayloadOf,
  tokenize,
  withoutComments,
  withoutHeredocBodies,
} from "./block-secret-file-read";
import { splitOutsideQuotes } from "./command-shape";
import type { DispatchContext, GuardOutcome } from "./registry";
import type { ToolHookInput } from "./types";

export const GUARD_NAME = "block-live-cluster-deletion";

const CLUSTER = "local-minsky";
const BACKUP_PROJECTS: ReadonlySet<string> = new Set([`${CLUSTER}-backup`, "minsky-backup"]);
const OLD_DATABASES = ["minsky-audit-pg-closed", "minsky-audit-pg-before-minikube"];

/** How deep `sh -c 'sh -c …'` and `eval` are followed. */
const MAX_NESTING = 4;

export interface ClusterDeletion {
  segment: string;
  /** True for a `minikube delete` that names no profile. */
  needsProfile: boolean;
}

/** A word as the program receives it: without quotes, escapes or a closing paren. */
function bare(token: string): string {
  return token.replace(/['"\\]/g, "").replace(/[)}]+$/, "");
}

interface Invocation {
  segment: string;
  program: string;
  args: string[];
  tokens: string[];
  viaXargs: boolean;
}

/**
 * Every program the command runs. The text is split twice: once at command
 * separators, which keeps the words after a `$(…)` with their command, and once
 * also at parentheses and backticks, which finds the commands inside them.
 */
function invocations(command: string): Invocation[] {
  const text = withoutComments(withoutHeredocBodies(command)).replace(/\\\n/g, " ");
  const separators = [/^[\n;&|]$/, /^[\n;&|()`]$/];
  const found: Invocation[] = [];
  for (const separator of separators) {
    for (const segment of splitOutsideQuotes(text, (ch) => (separator.test(ch) ? 1 : 0))) {
      const tokens = tokenize(segment);
      const start = programIndex(tokens);
      if (start === -1) continue;
      const word = bare((tokens[start] ?? "").replace(/^[({`]+/, ""));
      found.push({
        segment,
        program: word.slice(word.lastIndexOf("/") + 1),
        args: tokens.slice(start + 1).map(bare),
        tokens: tokens.slice(start),
        viaXargs: tokens.slice(0, start).some((t) => bare(t).endsWith("xargs")),
      });
    }
  }
  return found;
}

/** The words that are not options, skipping the values of `valueFlags`. */
function words(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (valueFlags.has(arg)) i++;
    else if (!arg.startsWith("-")) out.push(arg);
  }
  return out;
}

const MINIKUBE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-p",
  "--profile",
  "-b",
  "--bootstrapper",
  "-v",
  "--v",
  "--user",
  "--log_dir",
  "--log_file",
  "--vmodule",
  "--stderrthreshold",
]);

/** Subcommands, so that the value of an unknown option is not read as one. */
const MINIKUBE_SUBCOMMANDS: ReadonlySet<string> = new Set(
  (
    "delete start stop status profile ssh kubectl config addons logs ip service tunnel mount " +
    "image node pause unpause cp cache dashboard docker-env update-context update-check " +
    "version license options completion help"
  ).split(" ")
);

/** Every value given to `-p` / `--profile`, in any spelling. */
function profilesOf(args: readonly string[]): string[] {
  const profiles: string[] = [];
  args.forEach((arg, i) => {
    if (arg === "-p" || arg === "--profile") profiles.push(args[i + 1] ?? "");
    else {
      const attached = /^(?:--profile=|-p=?)(.+)$/.exec(arg);
      if (attached) profiles.push(attached[1] ?? "");
    }
  });
  return profiles;
}

function minikubeVerdict(args: readonly string[]): { needsProfile: boolean } | null {
  const subcommand = words(args, MINIKUBE_VALUE_FLAGS).find((w) => MINIKUBE_SUBCOMMANDS.has(w));
  if (subcommand !== "delete" || args.includes("--help") || args.includes("-h")) return null;
  const all = args.some((a) => a === "--all" || /^--all=(?!false$|f$|0$)/i.test(a));
  if (all || args.includes(CLUSTER)) return { needsProfile: false };
  const profiles = profilesOf(args);
  if (profiles.length === 0) return { needsProfile: true };
  // A variable, a substitution or a missing value cannot be read: refused.
  const another = (p: string) => /^[A-Za-z0-9][\w.-]*$/.test(p) && p !== CLUSTER;
  return profiles.every(another) ? null : { needsProfile: false };
}

const DOCKER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-H",
  "--host",
  "-c",
  "--context",
  "--config",
  "-l",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);

const COMPOSE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-p",
  "--project-name",
  "-f",
  "--file",
  "--project-directory",
  "--env-file",
  "--profile",
  "--ansi",
  "--progress",
  "--parallel",
]);

const REMOVING_VERBS: ReadonlySet<string> = new Set(["rm", "remove", "stop", "kill"]);

function isProtectedContainer(name: string): boolean {
  const plain = name.replace(/^\//, "");
  return (
    plain === CLUSTER || plain.startsWith(`${CLUSTER}-backup`) || OLD_DATABASES.includes(plain)
  );
}

function isProtectedVolume(name: string): boolean {
  return [CLUSTER, ...OLD_DATABASES].some((prefix) => name.startsWith(prefix));
}

/** Each value of an option, given as `--flag value` or `--flag=value`. */
function valuesOf(args: readonly string[], flags: readonly string[]): string[] {
  const values: string[] = [];
  args.forEach((arg, i) => {
    for (const flag of flags) {
      if (arg === flag) values.push(args[i + 1] ?? "");
      else if (arg.startsWith(`${flag}=`)) values.push(arg.slice(flag.length + 1));
    }
  });
  return values;
}

/** `compose down|stop|kill|rm` of the backup's project. A named other project passes. */
function removesBackupProject(args: readonly string[], tokens: readonly string[]): boolean {
  const verb = words(args, COMPOSE_VALUE_FLAGS)[0] ?? "";
  if (verb !== "down" && !REMOVING_VERBS.has(verb)) return false;
  const named = [
    ...valuesOf(args, ["-p", "--project-name"]),
    ...tokens.map((t) => /^COMPOSE_PROJECT_NAME=(.*)$/.exec(bare(t))?.[1] ?? "").filter(Boolean),
  ];
  if (named.length > 0) return named.some((name) => BACKUP_PROJECTS.has(name));
  return valuesOf(args, ["-f", "--file"]).some(
    (file) => file.endsWith("backup.compose.yaml") || file.includes(`/${CLUSTER}/`)
  );
}

interface DockerCommand {
  /** `container`, `volume`, … or `""` for the short form. */
  group: string;
  verb: string;
  targets: string[];
}

function dockerCommand(args: readonly string[]): DockerCommand {
  const [first = "", ...rest] = words(args, DOCKER_VALUE_FLAGS);
  if (["container", "volume", "system"].includes(first)) {
    return { group: first, verb: rest[0] ?? "", targets: rest.slice(1) };
  }
  return { group: "", verb: first, targets: rest };
}

/** `docker ps -q` with no filter: the ids of every container. */
function listsEveryContainer({ program, args }: Invocation): boolean {
  if (program !== "docker") return false;
  const { group, verb } = dockerCommand(args);
  const lists = group === "" ? verb === "ps" : group === "container" && /^(ls|ps|list)$/.test(verb);
  return (
    lists &&
    args.some((a) => a === "--quiet" || /^-[a-z]*q[a-z]*$/.test(a)) &&
    !args.some((a) => a.startsWith("--filter") || /^-[a-z]*f/.test(a))
  );
}

function dockerRefused(call: Invocation, everyContainerListed: boolean): boolean {
  const { args, viaXargs } = call;
  // The segment keeps the assignments in front of the program.
  if (args[0] === "compose") return removesBackupProject(args.slice(1), tokenize(call.segment));
  if (args.includes("--help")) return false;
  const { group, verb, targets } = dockerCommand(args);
  if (verb === "prune") return ["system", "volume", "container"].includes(group);
  if (!REMOVING_VERBS.has(verb)) return false;
  if (group === "volume") return targets.some(isProtectedVolume);
  if (group !== "" && group !== "container") return false;
  if (targets.some(isProtectedContainer)) return true;
  // Ids from an unfiltered listing include the live cluster's container.
  if (!everyContainerListed) return false;
  return viaXargs || targets.length === 0 || targets.some((t) => t.startsWith("$"));
}

/** The first thing in the command that would delete the live cluster, or `null`. */
export function findLiveClusterDeletion(command: string, depth = 0): ClusterDeletion | null {
  const calls = invocations(command);
  const everyContainerListed = calls.some(listsEveryContainer);
  for (const call of calls) {
    const { segment, program, args, tokens } = call;
    if (program === "minikube") {
      const verdict = minikubeVerdict(args);
      if (verdict) return { segment, ...verdict };
    } else if (program === "docker") {
      if (dockerRefused(call, everyContainerListed)) return { segment, needsProfile: false };
    } else if (program === "docker-compose") {
      if (removesBackupProject(args, tokenize(segment))) return { segment, needsProfile: false };
    } else if (depth < MAX_NESTING) {
      const payload =
        program === "eval" ? tokens.slice(1).join(" ") : shellPayloadOf(program, tokens);
      const nested = payload === null ? null : findLiveClusterDeletion(payload, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

export function buildDenialReason({ segment, needsProfile }: ClusterDeletion): string {
  return (
    `Refused: \`${segment.slice(0, 160)}\` could delete or stop the live database, the Reviewer ` +
    `and Ops in the cluster \`${CLUSTER}\`, or the backups of that database. ` +
    `Ask the Local production supervisor first, and ignore the advice of ` +
    `\`minikube profile list\`, which wrongly calls the live cluster an invalid profile.${
      needsProfile ? " To delete another cluster, name it: `minikube delete -p <name>`." : ""
    }`
  );
}

export function run(input: ToolHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const command = input.tool_input?.["command"];
  if (typeof command !== "string") return null;
  const found = findLiveClusterDeletion(command);
  return found ? { deny: { reason: buildDenialReason(found) } } : null;
}
