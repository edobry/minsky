#!/usr/bin/env bun
/**
 * Writes the launch entry of a helper job from `scripts/lib/helper-launch-jobs.ts`.
 *
 *   bun scripts/write-launch-job.ts                          list the jobs
 *   bun scripts/write-launch-job.ts <label>                  show the entry
 *   bun scripts/write-launch-job.ts <label> --execute        write it to ~/Library/LaunchAgents
 *
 * It never loads, stops or restarts a job. macOS reads an entry when the job is loaded, so a
 * running job keeps its old settings until then.
 */

import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { renderLaunchJob } from "@minsky/shared/launch-job";
import { HELPER_LAUNCH_JOBS } from "./lib/helper-launch-jobs";

const home = homedir();
const jobs = HELPER_LAUNCH_JOBS.map((define) => define(home));
const args = process.argv.slice(2);
const execute = args.includes("--execute");
const label = args.find((arg) => !arg.startsWith("--"));
const job = jobs.find((candidate) => candidate.label === label);

if (!job) {
  console.log(label ? `No helper job is called ${label}. Known jobs:` : "Known jobs:");
  for (const { label: known, processType } of jobs) console.log(`  ${known} (${processType})`);
  process.exit(label ? 1 : 0);
}

const directory = join(home, "Library", "LaunchAgents");
const path = join(directory, `${job.label}.plist`);
const entry = renderLaunchJob(job);

if (!execute) {
  console.log(entry);
  console.log(`Nothing written. To write it to ${path}, repeat with --execute.`);
} else {
  mkdirSync(directory, { recursive: true });
  writeFileSync(path, entry, { mode: 0o600 });
  // `mode` applies only to a new file.
  chmodSync(path, 0o600);
  console.log(`Wrote ${path}. A running job uses it after this:`);
  console.log(`  launchctl bootout gui/$(id -u)/${job.label}`);
  console.log(`  launchctl bootstrap gui/$(id -u) ${path}`);
}
