/**
 * Renders a macOS launch entry (`~/Library/LaunchAgents/<label>.plist`).
 *
 * Use this for every entry. It exists because `processType` must not be forgotten: without that key
 * macOS slows down the program and everything it starts (mt#5946).
 */

/**
 * How much the system may slow the job down.
 *
 * - `Interactive`: not at all. For anything that a person or an agent waits for.
 * - `Background`: heavily. The same work took 45 times as long on a busy Mac. Only for work that
 *   nobody waits for.
 *
 * The two other values of `launchd.plist` are left out on purpose. `Standard` means the same as no
 * key at all, and `Adaptive` ran at the priority of `Background` when measured.
 */
export type LaunchProcessType = "Interactive" | "Background";

export interface LaunchJob {
  label: string;
  programArguments: readonly string[];
  processType: LaunchProcessType;
  runAtLoad?: boolean;
  /** True restarts the job whenever it ends, `"on-failure"` only after a failure. */
  keepAlive?: true | "on-failure";
  environment?: Readonly<Record<string, string>>;
  workingDirectory?: string;
  standardOutPath?: string;
  standardErrorPath?: string;
  /** The shortest time between two starts. The system's default is 10. */
  throttleIntervalSeconds?: number;
}

type EntryValue =
  | string
  | number
  | boolean
  | readonly string[]
  | { readonly [key: string]: string | boolean };

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderValue(value: EntryValue, indent: string): string {
  if (typeof value === "string") return `${indent}<string>${escapeXml(value)}</string>`;
  if (typeof value === "number") return `${indent}<integer>${value}</integer>`;
  if (typeof value === "boolean") return `${indent}<${value}/>`;
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    const items = value.map((item: string) => renderValue(item, inner));
    return [`${indent}<array>`, ...items, `${indent}</array>`].join("\n");
  }
  const entries = Object.entries(value).map(
    ([key, item]) => `${inner}<key>${escapeXml(key)}</key>\n${renderValue(item, inner)}`
  );
  return [`${indent}<dict>`, ...entries, `${indent}</dict>`].join("\n");
}

export function renderLaunchJob(job: LaunchJob): string {
  const keys: Record<string, EntryValue | undefined> = {
    Label: job.label,
    ProgramArguments: job.programArguments,
    ProcessType: job.processType,
    EnvironmentVariables: job.environment,
    RunAtLoad: job.runAtLoad,
    KeepAlive: job.keepAlive === "on-failure" ? { SuccessfulExit: false } : job.keepAlive,
    WorkingDirectory: job.workingDirectory,
    StandardOutPath: job.standardOutPath,
    StandardErrorPath: job.standardErrorPath,
    ThrottleInterval: job.throttleIntervalSeconds,
  };
  const body = Object.entries(keys)
    .filter((entry): entry is [string, EntryValue] => entry[1] !== undefined)
    .map(([key, value]) => `  <key>${key}</key>\n${renderValue(value, "  ")}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`;
}
