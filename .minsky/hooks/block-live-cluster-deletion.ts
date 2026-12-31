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
 * Behind that exact reading stands one plain backstop: a command that still
 * carries the words of a deletion together with a protected name or `--all`,
 * outside single quotes, is refused too.
 *
 * It reads the command text only. What it does not catch is listed in
 * `docs/architecture/hooks/block-live-cluster-deletion.md`.
 */

import {
  expandBraces,
  programIndex,
  separateRedirects,
  shellPayloadOf,
  spaceRedirects,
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

/** A word with its quotes and escapes resolved, as the program receives it. */
function unquote(word: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < word.length; i++) {
    const ch = word.charAt(i);
    if (ch === quote) quote = "";
    else if (quote === "'") out += ch;
    else if (ch === "\\" && (quote === "" || /["\\$`]/.test(word.charAt(i + 1)))) {
      out += word.charAt(++i);
    } else if (quote === "" && (ch === '"' || ch === "'")) quote = ch;
    else out += ch;
  }
  return out;
}

/** The words of one command, without its redirections. */
function shellWords(segment: string): string[] {
  const raw = splitOutsideQuotes(spaceRedirects(segment), (ch) => (/\s/.test(ch) ? 1 : 0));
  return separateRedirects(raw).args.map(unquote);
}

/** The arguments a program receives: braces expanded, no closing paren of a subshell. */
function argumentsOf(words: readonly string[]): string[] {
  return words.flatMap(expandBraces).map((word) => word.replace(/[)}]+$/, ""));
}

export interface Invocation {
  segment: string;
  program: string;
  args: string[];
  words: string[];
  viaXargs: boolean;
}

/** The program a command runs, without its path, and where it stands. */
function programAt(words: readonly string[]): { start: number; program: string } {
  const start = programIndex([...words]);
  const word = (words[start] ?? "").replace(/^[({`]+/, "").replace(/[)}]+$/, "");
  return { start, program: word.slice(word.lastIndexOf("/") + 1) };
}

/** Command separators, and the same with parentheses and backticks. */
const SEPARATORS = /^[\n;&|]$/;
const INNER_SEPARATORS = /^[\n;&|()`]$/;

/** The command without here-document bodies, comments, continuations and `2>&1`. */
export function commandText(command: string): string {
  return withoutComments(withoutHeredocBodies(command))
    .replace(/\\\n/g, " ")
    .replace(/\d*>&[\d-]/g, " ")
    .replace(/&>/g, " >");
}

function segmentsOf(text: string, separator: RegExp): string[] {
  return splitOutsideQuotes(text, (ch) => (separator.test(ch) ? 1 : 0));
}

/**
 * Every program the command runs. The text is split twice: once at command
 * separators, which keeps the words after a `$(…)` with their command, and once
 * also at parentheses and backticks, which finds the commands inside them.
 */
export function invocations(text: string): Invocation[] {
  return [SEPARATORS, INNER_SEPARATORS].flatMap((separator) =>
    segmentsOf(text, separator).flatMap((segment) => {
      const words = shellWords(segment);
      const { start, program } = programAt(words);
      if (start === -1) return [];
      return [
        {
          segment,
          program,
          args: argumentsOf(words.slice(start + 1)),
          words,
          viaXargs: words.slice(0, start).some((w) => w.endsWith("xargs")),
        },
      ];
    })
  );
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
    plain === CLUSTER ||
    OLD_DATABASES.includes(plain) ||
    [...BACKUP_PROJECTS].some((project) => plain.startsWith(`${project}-`))
  );
}

function isProtectedVolume(name: string): boolean {
  return [CLUSTER, ...BACKUP_PROJECTS, ...OLD_DATABASES].some((prefix) => name.startsWith(prefix));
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
function removesBackupProject(args: readonly string[], line: readonly string[]): boolean {
  const verb = words(args, COMPOSE_VALUE_FLAGS)[0] ?? "";
  if (verb !== "down" && !REMOVING_VERBS.has(verb)) return false;
  const named = [
    ...valuesOf(args, ["-p", "--project-name"]),
    ...line.map((w) => /^COMPOSE_PROJECT_NAME=(.*)$/.exec(w)?.[1] ?? "").filter(Boolean),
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

/** Where `compose` stands, past Docker's own options, or -1. */
function composeAt(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (DOCKER_VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith("-")) return arg === "compose" ? i : -1;
  }
  return -1;
}

function dockerRefused(call: Invocation, everyContainerListed: boolean): boolean {
  const { args, words: line, viaXargs } = call;
  const compose = composeAt(args);
  // The whole line keeps the assignments in front of the program.
  if (compose !== -1) return removesBackupProject(args.slice(compose + 1), line);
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

/** The words given to Minsky's command line, installed or run from source, or `null`. */
function minskyArguments(program: string, words: readonly string[]): string[] | null {
  const args = words.slice(programAt(words).start + 1);
  if (program === "minsky") return args;
  const script = args.findIndex((w) => w !== "run" && !w.startsWith("-"));
  const fromSource = program === "bun" && (args[script] ?? "").endsWith("src/cli.ts");
  return fromSource ? args.slice(script + 1) : null;
}

/** The exec tool's name as `mcp call` takes it. */
const EXEC_TOOL = /session[._]exec$/;
/**
 * The words after `session exec`, or those of `mcp call` of the exec tool and of
 * `mcp proxy`, or `null` for a form of Minsky's command line that runs nothing.
 */
function wordsOfRunForm(args: readonly string[]): string[] | null {
  const exec = args.findIndex((w, i) => w === "exec" && /^sess(?:ion)?$/.test(args[i - 1] ?? ""));
  if (exec !== -1) return args.slice(exec + 1);
  const forwards = args[1] === "proxy" || args.some((w) => EXEC_TOOL.test(w));
  return args[0] === "mcp" && forwards ? args.slice(2).filter((w) => !EXEC_TOOL.test(w)) : null;
}

/** A word without the `--name=` or `command=` that introduces a value. */
function valueOf(word: string): string {
  return word.replace(/^(?:--[\w-]+=)?(?:command=)?/, "");
}

/** Programs at which the reading of such a form's words stops. */
const KNOWN_PROGRAMS: ReadonlySet<string> = new Set(
  (
    "minikube docker docker-compose bash sh zsh dash ksh eval " +
    "echo printf grep rg git gh minsky"
  ).split(" ")
);

/** A command text to read, and whether the backstop applies to it. */
export interface Payload {
  text: string;
  backstop: boolean;
}

/** A word as one argument of a command line again. */
function requote(word: string): string {
  return /\s/.test(word) ? `'${word.replace(/'/g, "'\\''")}'` : word;
}

/**
 * The commands such a form runs. A word with a blank was one quoted argument, and
 * is read alone. From the first single word that names a known program on, the
 * line is one command; what stands to its left is not judged. A text program ends
 * the reading: what follows it is text.
 */
function runPayloads(tail: readonly string[]): Payload[] {
  const words = tail.map(valueOf);
  const at = words.findIndex(
    (w) => !/\s/.test(w) && KNOWN_PROGRAMS.has(w.slice(w.lastIndexOf("/") + 1))
  );
  const alone = words
    .slice(0, at === -1 ? words.length : at)
    .filter((w) => /\s/.test(w))
    .map((text) => ({ text, backstop: true }));
  const program = words[at] ?? "";
  if (at === -1 || TEXT_ONLY_PROGRAMS.has(program.slice(program.lastIndexOf("/") + 1))) {
    return alone;
  }
  // The words after the program stay as written: `--profile=x` is part of the command.
  const line = [program, ...tail.slice(at + 1).map(requote)].join(" ");
  return [...alone, { text: line, backstop: false }];
}

/**
 * The command texts a shell, `eval` or Minsky's command line is given to run, or
 * `null` when this command is given none.
 */
export function payloadsOf(program: string, words: readonly string[]): Payload[] | null {
  const rest = words.slice(programAt(words).start);
  if (program === "eval") return [{ text: rest.slice(1).join(" "), backstop: true }];
  const minsky = minskyArguments(program, words);
  if (minsky !== null) {
    const tail = wordsOfRunForm(minsky);
    if (tail === null) return null;
    // `mcp proxy` is given a list of arguments, not one quoted command.
    const proxy = minsky[0] === "mcp" && minsky[1] === "proxy";
    return runPayloads(proxy ? argumentList(tail) : tail);
  }
  const payload = shellPayloadOf(program, rest);
  return payload === null ? null : [{ text: payload, backstop: true }];
}

/** The `--child-command` and `--child-args` of `mcp proxy` as single words. */
function argumentList(tail: readonly string[]): string[] {
  return tail
    .flatMap((w) => valueOf(w).split(/\s+/))
    .filter((w) => w !== "--child-command" && w !== "--child-args");
}

/** Programs whose arguments are text: they print it, search for it or commit it. */
const TEXT_ONLY_PROGRAMS: ReadonlySet<string> = new Set([
  "echo",
  "printf",
  "grep",
  "rg",
  "git",
  "gh",
]);

const PROTECTED_NAME = new RegExp(
  `(?<![\\w.-])(?:${CLUSTER}(?:-backup[\\w.-]*)?|minsky-backup[_-][\\w.-]+|` +
    `${OLD_DATABASES.join("|")})(?![\\w./-])`
);
const EVERYTHING = /(?<![\w-])--all(?:=true)?(?![\w=-])/;

/** Whether the arguments of this command are only text. */
function takesText(program: string, words: readonly string[]): boolean {
  return TEXT_ONLY_PROGRAMS.has(program) || minskyArguments(program, words) !== null;
}

/** Options whose value may be a cluster or a host called `minikube` or `docker`. */
const NAMING_OPTIONS: ReadonlySet<string> = new Set(
  (
    "--context --kube-context --cluster --profile --namespace --name --network --driver " +
    "--kubeconfig --user -n -p"
  ).split(" ")
);

/** Whether a word of the text could be `program` being called, not an option's value. */
function couldCall(text: string, program: string): boolean {
  // Also right after a quote, a parenthesis or an operator: `system('docker`.
  const words = text.split(/[\s;&|()'"`=,]+/);
  return words.some(
    (word, i) =>
      !word.startsWith("-") &&
      word.slice(word.lastIndexOf("/") + 1) === program &&
      !NAMING_OPTIONS.has(words[i - 1] ?? "")
  );
}

/**
 * The commands inside `$(…)` and backticks, which the shell runs also within
 * double quotes. Only the outermost ones: the caller reads each in turn.
 */
export function substitutions(text: string): string[] {
  const found: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (ch === "'" && !quoted) {
      const close = text.indexOf("'", i + 1);
      i = close === -1 ? text.length : close;
    } else if (ch === "`" || (ch === "$" && text.charAt(i + 1) === "(")) {
      const open = ch === "`" ? i + 1 : i + 2;
      const close = closingAt(text, open, ch === "`" ? "`" : ")");
      found.push(text.slice(open, close));
      i = close;
    }
  }
  return found;
}

/** Where the substitution opened before `from` closes, or the end of the text. */
function closingAt(text: string, from: number, closer: "`" | ")"): number {
  let depth = 0;
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "\\" && quote !== "'") i++;
    else if (quote) quote = ch === quote ? "" : quote;
    else if (ch === closer && depth === 0) return i;
    else if (closer === ")" && (ch === '"' || ch === "'")) quote = ch;
    else if (closer === ")" && ch === "(") depth++;
    else if (closer === ")" && ch === ")") depth--;
  }
  return text.length;
}

/** A segment without what stands in single quotes. Double quotes become blanks. */
function outsideSingleQuotes(segment: string): string {
  return segment.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, (part) =>
    part.startsWith("'") ? " " : part.replace(/["\\]/g, " ")
  );
}

/**
 * The backstop for what the exact reading cannot follow (an unknown wrapper,
 * `ssh`, `find -exec`): the words of a deletion and what it would hit, in one
 * command. It does not ask which program runs them.
 */
function carriesDeletion(segment: string): boolean {
  const words = shellWords(segment);
  const { program } = programAt(words);
  // A shell's own payload is read by itself.
  if (takesText(program, words) || payloadsOf(program, words) !== null) return false;
  const text = outsideSingleQuotes(segment);
  const has = (word: string) => new RegExp(`(?<![\\w.-])(?:${word})(?![\\w./-])`).test(text);
  const deletes =
    (couldCall(text, "minikube") && has("delete")) ||
    (couldCall(text, "docker") && has("rm|remove|stop|kill|down|prune"));
  return deletes && (PROTECTED_NAME.test(text) || EVERYTHING.test(text));
}

/** The first thing in the command that would delete the live cluster, or `null`. */
export function findLiveClusterDeletion(
  command: string,
  depth = 0,
  backstop = true
): ClusterDeletion | null {
  const text = commandText(command);
  const calls = invocations(text);
  const inner = depth < MAX_NESTING ? substitutions(text) : [];
  const everyContainerListed = [...calls, ...inner.flatMap(invocations)].some(listsEveryContainer);
  for (const substitution of inner) {
    const nested = findLiveClusterDeletion(substitution, depth + 1);
    if (nested) return nested;
  }
  // What the exact reading has judged, so that the backstop does not judge it again.
  const read = new Set<string>();
  for (const call of calls) {
    const { segment, program, args, words } = call;
    if (program === "minikube") {
      read.add(segment);
      const verdict = minikubeVerdict(args);
      if (verdict) return { segment, ...verdict };
    } else if (program === "docker" || program === "docker-compose") {
      read.add(segment);
      const refused =
        program === "docker"
          ? dockerRefused(call, everyContainerListed)
          : removesBackupProject(args, words);
      if (refused) return { segment, needsProfile: false };
    } else if (depth < MAX_NESTING) {
      for (const payload of payloadsOf(program, words) ?? []) {
        const nested = findLiveClusterDeletion(payload.text, depth + 1, payload.backstop);
        if (nested) return nested;
      }
    }
  }
  if (!backstop) return null;
  const unread = segmentsOf(text, INNER_SEPARATORS).find(
    (segment) => !read.has(segment) && carriesDeletion(segment)
  );
  return unread === undefined ? null : { segment: unread, needsProfile: false };
}

export function buildDenialReason({ segment, needsProfile }: ClusterDeletion): string {
  return (
    `Refused: \`${segment.slice(0, 160)}\` could delete or stop the live database, the Reviewer ` +
    `and Ops in the cluster \`${CLUSTER}\`, or the backups of that database. ` +
    `Ask the Local production supervisor first, and ignore the advice of ` +
    `\`minikube profile list\`, which wrongly calls the live cluster an invalid profile.${
      needsProfile ? " To delete another cluster, name it: `minikube delete -p <name>`." : ""
    } If it is meant, the override is \`MINSKY_HOOK_OVERRIDE=${GUARD_NAME}\`.`
  );
}

export function run(input: ToolHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const command = input.tool_input?.["command"];
  if (typeof command !== "string") return null;
  const found = findLiveClusterDeletion(command);
  return found ? { deny: { reason: buildDenialReason(found) } } : null;
}
