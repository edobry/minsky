#!/usr/bin/env bun
/**
 * Tell the phone when this Mac's disk fills fast, or its temp folder does.
 *
 * A Mac job, installed with the cluster's other jobs, runs `look` once a minute. It reads the
 * free space of the data volume at every look and, every five minutes, how much the entries of
 * the temp folder hold that are less than an hour old. It sends one message per problem and one
 * when all is fine again, the way the backup alarm sends. It deletes nothing. DISK-ALARM.md says
 * what counts and what a reading costs.
 *
 * `judge` only reads a series of readings and `note` only remembers. Neither knows the clock or
 * the disk.
 *
 *   look <home> [--stand-in FILE] [--temp FOLDER] [--limits JSON]   one look, what the job runs
 */
import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeTruncate } from "../../packages/shared/src/safe-truncate";
import {
  clock,
  deliver,
  keeper,
  lookJob,
  LOOKS,
  MINUTE,
  readJson,
  say,
  SECOND,
  sender,
  SLEPT,
  WAITING,
  type Message,
  type Outbox,
} from "./backup-alarm";

const HOUR = 60 * MINUTE;
export const GIB = 2 ** 30;
/** Whatever a user of this Mac writes lies on this volume, the temp folder too. */
const VOLUME = "/System/Volumes/Data";
/** Between two readings of the temp folder. */
export const TEMP_EVERY = 5 * MINUTE;
/** Readings of the temp folder that fail in a row before that is a problem of its own. */
const TEMP_TRIES = 3;
/** Longest time for the dates of all entries, and for the whole reading of the temp folder. */
const LIST_LIMIT = 10 * SECOND;
const TEMP_LIMIT = 30 * SECOND;
/** Entries per `du`, so that its arguments stay short. */
const BATCH = 500;
/** The log of readings loses its older half when it is longer than this. */
const LOG_BYTES = 2 ** 20;
const LONGEST_STEM = 40;

/** In bytes. DISK-ALARM.md says where each number comes from. */
export const LIMITS = { floor: 100 * GIB, fall: 25 * GIB, tempGrowth: 5 * GIB };
export type Limits = typeof LIMITS;
/** A reported problem is over only this far on the good side of its limit. */
const CLEAR = 0.2;

const low = (limits: Limits) =>
  `Minsky: less than ${size(limits.floor)} are free on this Mac's disk`;
const FALLING = "Minsky: this Mac's disk is filling fast";
const TEMP = "Minsky: this Mac's temp folder is growing fast";
const UNREAD = "Minsky: this Mac's disk cannot be read";
const AGAIN = "Minsky: this Mac's disk is fine again";

/** The entries of the temp folder that are less than an hour old. */
export type Temp = {
  /** All entries of the folder, of any age. */
  entries: number;
  born: number;
  bytes: number;
  /** The three name stems that hold most, with their bytes. */
  stems: [string, number][];
};
/** One look. A part that could not be read is missing and named in `failed`. */
export type Reading = {
  at: number;
  free?: number;
  temp?: Temp;
  failed?: { free?: string; temp?: string };
};
/** The same key is the same problem. It is reported once. */
export type Finding = { key: string; title: string; text: string };

const size = (bytes: number) =>
  bytes >= GIB
    ? `${(bytes / GIB).toFixed(bytes < 10 * GIB ? 1 : 0)} GiB`
    : `${Math.round(bytes / 2 ** 20)} MiB`;

const random = (part: string) => /\d/.test(part) || (/[a-z]/.test(part) && /[A-Z]/.test(part));
/** A name without the random parts at its end: `minsky-test-state-Ab3dEf` is `minsky-test-state`. */
export function stem(name: string): string {
  const parts = name.replace(/[^\x21-\x7e]/g, "?").split(/(?<=[^-_.])(?=[-_.])/);
  while (parts.length > 1 && random(parts.at(-1) ?? "")) parts.pop();
  return safeTruncate(parts.join(""), LONGEST_STEM, "head");
}

/**
 * What a series of readings says, oldest first. The last one is now, and only readings of the
 * hour before it count, by their own times: a gap such as a sleep is never taken for an hour.
 * `unread` names what the newest reading could not tell. That is no finding, and never "fine":
 * `unsure` lists the problems it cannot speak for, and none of those ends by it.
 */
export function judge(readings: Reading[], told: string[] = [], limits: Limits = LIMITS) {
  const now = readings.at(-1);
  if (!now) return { findings: [], unread: null, unsure: [], summary: "" };
  const recent = readings.filter((one) => one.at <= now.at && now.at - one.at <= HOUR);
  const tries = recent.filter((one) => one.temp || one.failed?.temp);
  const temp = tries.at(-1)?.temp;
  const tempFailed = tries.at(-1)?.failed?.temp;
  const unread = now.failed?.free ?? tempFailed ?? null;
  const unsure = [
    ...(now.failed?.free ? ["low", "falling"] : []),
    ...(tempFailed ? ["temp"] : []),
    ...(unread ? ["unread"] : []),
  ];

  const top = recent.reduce((best, one) => ((one.free ?? -1) >= (best.free ?? -1) ? one : best));
  const fell = now.free === undefined || top.free === undefined ? 0 : top.free - now.free;
  const minutes = Math.max(1, Math.round((now.at - top.at) / MINUTE));
  const most = temp?.stems.map(([name, bytes]) => `${name} (${size(bytes)})`).join(", ");
  const summary = [
    now.free === undefined
      ? "The free space could not be read."
      : fell > 0
        ? `${size(now.free)} are free on this Mac's disk, ${size(fell)} less than ${minutes} minutes ago.`
        : `${size(now.free)} are free on this Mac's disk. That did not fall within the last hour.`,
    temp
      ? `What is new in the temp folder within an hour holds ${size(temp.bytes)} in ${temp.born} entries${most ? `, most of it in ${most}` : ""}.`
      : tries.length
        ? "The temp folder could not be read."
        : "",
  ]
    .join(" ")
    .trim();

  const findings: Finding[] = [];
  const find = (key: string, title: string, lead = "") =>
    findings.push({ key, title, text: `${lead}${summary}` });
  // A reported problem ends at a wider limit than it began at, so it cannot come and go.
  const limit = (key: string, value: number, good: 1 | -1) =>
    told.includes(key) ? value * (1 + good * CLEAR) : value;
  const lasts = (tried: Reading[], count: number, part: "free" | "temp") =>
    tried.length >= count && tried.slice(-count).every((one) => one.failed?.[part]);

  if (now.free !== undefined && now.free < limit("low", limits.floor, 1)) find("low", low(limits));
  if (fell >= limit("falling", limits.fall, -1)) find("falling", FALLING);
  if (temp && temp.bytes >= limit("temp", limits.tempGrowth, -1)) find("temp", TEMP);
  if (lasts(recent, LOOKS, "free") || lasts(tries, TEMP_TRIES, "temp"))
    find("unread", UNREAD, `Nobody can tell whether it fills: ${unread}. `);
  return { findings, unread, unsure, summary };
}

export type DiskState = Outbox & {
  /** The readings of the last hour, oldest first. */
  readings: Reading[];
  /** The problems that were reported and are not over, each with its good looks in a row. */
  told: Record<string, number>;
  since: number | null;
};

export const FRESH: DiskState = {
  readings: [],
  told: {},
  since: null,
  outbox: [],
  tries: 0,
  triedAt: 0,
};

/** Take one reading into account. A message that becomes due is put into the outbox. */
export function note(before: DiskState, reading: Reading, limits: Limits = LIMITS): DiskState {
  const readings = [...before.readings, reading].filter(
    (one) => one.at <= reading.at && reading.at - one.at <= HOUR
  );
  const { findings, unsure, summary } = judge(readings, Object.keys(before.told), limits);
  // Good looks from before a sleep say nothing about now. A reported problem stays reported.
  const last = before.readings.at(-1);
  const slept = last !== undefined && reading.at - last.at > SLEPT;
  const told: Record<string, number> = {};
  const state = { ...before, readings, told, outbox: [...before.outbox] };
  const queue = (message: Message) => {
    state.outbox.push(message);
    if (state.outbox.length > WAITING) state.outbox.shift();
  };
  const found = new Set(findings.map((finding) => finding.key));
  for (const finding of findings) {
    if (finding.key in before.told) continue;
    state.since ??= reading.at;
    queue({ title: finding.title, message: finding.text });
  }
  // Each problem ends by itself, so that it is reported again when it comes back while
  // another one lasts. A reading that cannot speak for a problem is no good look at it.
  for (const key of new Set([...Object.keys(before.told), ...found])) {
    const good =
      found.has(key) || unsure.includes(key) ? 0 : (slept ? 0 : (before.told[key] ?? 0)) + 1;
    if (good < LOOKS) told[key] = good;
  }
  if (Object.keys(before.told).length && !Object.keys(told).length) {
    const from = clock(state.since ?? reading.at);
    queue({ title: AGAIN, message: `It was not from ${from} to ${clock(reading.at)}. ${summary}` });
    state.since = null;
  }
  return state;
}

/** The Mac job, in the shape `jobs.ts` installs. */
export const diskAlarmJob = (s: { home: string; profile: string }) =>
  lookJob("dev.minsky.disk-alarm", import.meta.path, s);

// Everything below reads the disk or the clock.

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

function freeBytes(volume: string): number {
  const space = statfsSync(volume);
  return Number(space.bavail) * Number(space.bsize);
}

/** A job's $TMPDIR is not always a shell's, so the system is asked. */
function tempFolder(): string {
  const asked = Bun.spawnSync(["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"], {
    timeout: 5 * SECOND,
  });
  const folder = asked.stdout.toString().trim();
  if (!asked.success || !folder.startsWith("/"))
    throw Error("getconf DARWIN_USER_TEMP_DIR named no folder");
  return folder;
}

/**
 * What the entries of `folder` hold that were made within the last hour. Only those are sized:
 * `du` over the whole folder takes about a minute. It throws when it cannot tell in time.
 */
export async function readTemp(
  folder: string,
  nowMs: number,
  longest = TEMP_LIMIT,
  dated: (path: string) => { birthtimeMs: number; ctimeMs: number } = lstatSync
): Promise<Temp> {
  const started = Date.now();
  const names = readdirSync(folder);
  const born = names.filter((name, index) => {
    if (index % 1000 === 0 && Date.now() - started > LIST_LIMIT)
      throw Error(`Dating ${names.length} entries took longer than ${LIST_LIMIT / SECOND} s`);
    try {
      const entry = dated(join(folder, name));
      return (entry.birthtimeMs || entry.ctimeMs) > nowMs - HOUR;
    } catch (error) {
      // Only an entry that went away after the listing is left out. A date needs nothing of the
      // entry itself, so any other error is trouble with the folder, and the reading fails.
      if ((error as { code?: unknown }).code === "ENOENT") return false;
      throw Error(`The entry ${stem(name)} could not be dated: ${reason(error)}`, { cause: error });
    }
  });
  const late = () =>
    Error(`Sizing ${born.length} new entries took longer than ${longest / SECOND} s`);
  const held = new Map<string, number>();
  let bytes = 0;
  for (let from = 0; from < born.length; from += BATCH) {
    const left = started + longest - Date.now();
    if (left <= 0) throw late();
    const batch = born.slice(from, from + BATCH).map((name) => `./${name}`);
    const child = Bun.spawn(["/usr/bin/du", "-sk", "--", ...batch], {
      cwd: folder,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: left,
      killSignal: "SIGKILL",
    });
    const [answer, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (child.signalCode) throw late();
    // An entry that went away makes `du` fail too, but then the others are still answered.
    if (code !== 0 && !answer.trim()) throw Error("du could not size any of the new entries");
    for (const line of answer.split("\n")) {
      const [blocks, name] = line.split("\t./");
      const kept = Number(blocks) * 1024;
      if (!name || !Number.isFinite(kept)) continue;
      bytes += kept;
      held.set(stem(name), (held.get(stem(name)) ?? 0) + kept);
    }
  }
  const stems = [...held].sort((a, b) => b[1] - a[1]).slice(0, 3);
  return { entries: names.length, born: born.length, bytes, stems };
}

/** One line into the log of readings. A log over its limit loses its older half. */
export async function log(file: string, reading: Reading, longest = LOG_BYTES) {
  try {
    await appendFile(file, `${JSON.stringify(reading)}\n`);
    if ((await stat(file)).size <= longest) return;
    const lines = (await readFile(file, "utf8")).split("\n");
    await writeFile(file, lines.slice(Math.ceil(lines.length / 2)).join("\n"));
  } catch (error) {
    say(`The reading could not be logged: ${reason(error)}`);
  }
}

export type LookOptions = { standIn?: string; temp?: string; volume?: string; limits?: Limits };

export async function look(home: string, options: LookOptions = {}) {
  const directory = join(home, "alarm");
  const stateFile = join(directory, "disk.json");
  const stored = (await readJson(stateFile)) as Partial<DiskState> | undefined;
  const before: DiskState = { ...FRESH, ...stored };
  const now = Date.now();
  const reading: Reading = { at: now };
  try {
    reading.free = freeBytes(options.volume ?? VOLUME);
  } catch (error) {
    reading.failed = { free: reason(error) };
  }
  const last = before.readings.findLast((one) => one.temp || one.failed?.temp);
  const due = !last || now < last.at || now - last.at >= TEMP_EVERY;
  if (due)
    try {
      reading.temp = await readTemp(options.temp ?? tempFolder(), now);
    } catch (error) {
      reading.failed = { ...reading.failed, temp: reason(error) };
    }
  const state = note(before, reading, options.limits);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A failure is said once, not at every look while it lasts, and so is each change of it.
  const failure = JSON.stringify(reading.failed ?? null);
  const changed = failure !== JSON.stringify(before.readings.at(-1)?.failed ?? null);
  if (changed) say(reading.failed ? `A reading failed: ${failure}` : "The readings work again");
  if (due || changed) await log(join(directory, "disk-readings.jsonl"), reading);
  const found = (one: DiskState) => Object.keys(one.told).sort().join(" ");
  if (found(state) !== found(before)) say(`Found: ${found(state) || "nothing wrong"}`);
  const keep = keeper<DiskState>(stateFile);
  await keep(state);
  await deliver(state, now, sender(options.standIn), keep);
}

if (import.meta.main) {
  const [command, home, ...rest] = Bun.argv.slice(2);
  const flag = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const [standIn, temp, limits] = [flag("--stand-in"), flag("--temp"), flag("--limits")];
  if (command !== "look" || !home)
    throw Error("Use look <home> [--stand-in FILE] [--temp FOLDER] [--limits JSON]");
  // Another folder or other limits are a rehearsal, and a rehearsal never reaches the phone.
  if ((temp || limits) && !standIn) throw Error("--temp and --limits need --stand-in FILE");
  const other = limits ? { ...LIMITS, ...(JSON.parse(limits) as Partial<Limits>) } : undefined;
  await look(home, { standIn, temp, limits: other });
}
