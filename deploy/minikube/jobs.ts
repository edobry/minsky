/**
 * The Mac jobs that look after the cluster. macOS starts them at login, independently of
 * Cockpit, the tray and the Minsky server. Each job is described where it is written and
 * listed in `JOBS`. This file installs and removes them.
 */
import { homedir, userInfo } from "node:os";
import { backupAlarmJob } from "./backup-alarm";
import { diskAlarmJob } from "./disk-alarm";
import { gitopsAlarmJob } from "./gitops-alarm";
import type { Settings, Step } from "./install-steps";
import type { Mac } from "./mac";

export interface Job {
  /** For example dev.minsky.bridge. The cluster's name is added, so two clusters can coexist. */
  label: string;
  /** Absolute paths only: a job gets almost no PATH. */
  program: string[];
  environment?: Record<string, string>;
  /** Start again this many seconds after the last start. */
  everySeconds?: number;
  /** Keep it running, and start it again whenever it ends. */
  keepAlive?: boolean;
}
export type Describe = (settings: Settings) => Job;

export const JOBS: Describe[] = [backupAlarmJob, gitopsAlarmJob, diskAlarmJob];

const FOLDER = `${homedir()}/Library/LaunchAgents`;
const domain = `gui/${userInfo().uid}`;
const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const string = (text: string) => `<string>${escape(text)}</string>`;

export function plist(label: string, job: Job, home: string): string {
  const entries: [string, string][] = [
    ["Label", string(label)],
    ["ProgramArguments", `<array>${job.program.map(string).join("")}</array>`],
    ["RunAtLoad", "<true/>"],
    // Without this macOS runs the job at background priority, many times slower.
    ["ProcessType", string("Interactive")],
    // Children must not survive the job, or two of them could hold the same port.
    ["AbandonProcessGroup", "<false/>"],
    ["StandardOutPath", string(`${home}/logs/${label}.log`)],
    ["StandardErrorPath", string(`${home}/logs/${label}.log`)],
  ];
  if (job.keepAlive) entries.push(["KeepAlive", "<true/>"]);
  if (job.everySeconds) entries.push(["StartInterval", `<integer>${job.everySeconds}</integer>`]);
  if (job.environment)
    entries.push([
      "EnvironmentVariables",
      `<dict>${Object.entries(job.environment)
        .map(([key, value]) => `<key>${escape(key)}</key>${string(value)}`)
        .join("")}</dict>`,
    ]);
  const body = entries.map(([key, value]) => `  <key>${key}</key>${value}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${body}
</dict></plist>
`;
}

const place = (settings: Settings, describe: Describe, folder: string) => {
  const job = describe(settings);
  const label = `${job.label}.${settings.profile}`;
  return { job, label, path: `${folder}/${label}.plist` };
};
const loaded = (mac: Mac, label: string) =>
  mac.read(["launchctl", "print", `${domain}/${label}`]) !== undefined;

export function jobSteps(mac: Mac, settings: Settings, jobs = JOBS, folder = FOLDER): Step[] {
  return jobs.map((describe) => {
    const { job, label, path } = place(settings, describe, folder);
    const text = plist(label, job, settings.home);
    return {
      name: `Mac job ${label}`,
      done: () => mac.file(path) === text && loaded(mac, label),
      run: () => {
        mac.act(["mkdir", "-p", "-m", "700", `${settings.home}/logs`]);
        if (loaded(mac, label)) mac.act(["launchctl", "bootout", `${domain}/${label}`]);
        mac.write(path, text);
        mac.act(["launchctl", "bootstrap", domain, path]);
      },
    };
  });
}

export function jobRemovalSteps(
  mac: Mac,
  settings: Settings,
  jobs = JOBS,
  folder = FOLDER
): Step[] {
  return jobs.map((describe) => {
    const { label, path } = place(settings, describe, folder);
    return {
      name: `Remove Mac job ${label}`,
      done: () => mac.file(path) === undefined && !loaded(mac, label),
      run: () => {
        if (loaded(mac, label)) mac.act(["launchctl", "bootout", `${domain}/${label}`]);
        mac.erase(path);
      },
    };
  });
}
