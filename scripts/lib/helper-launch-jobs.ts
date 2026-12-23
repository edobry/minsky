/**
 * The launch jobs on Eugene's Mac that serve Minsky but are not started by the menu bar app.
 *
 * Both were first typed by hand in a chat, outside this repository, without a `ProcessType`
 * (mt#5966). Define a new helper job here and write its entry with `scripts/write-launch-job.ts`.
 * Never put a secret in a definition: an entry is a plain file.
 */

import { join } from "path";
import type { LaunchJob } from "@minsky/shared/launch-job";

/** Serves the page that installs the Android app from `~/.local/share/minsky/android`. */
function androidInstallPage(home: string): LaunchJob {
  const directory = join(home, ".local", "share", "minsky", "android");
  const log = join(directory, "install-page.log");
  return {
    label: "com.minsky.android-install-page",
    programArguments: [join(home, ".bun", "bin", "bun"), join(directory, "install-server.ts")],
    processType: "Interactive",
    runAtLoad: true,
    keepAlive: true,
    workingDirectory: directory,
    standardOutPath: log,
    standardErrorPath: log,
    throttleIntervalSeconds: 10,
  };
}

/** The local web server in front of the Minsky server, with its own private configuration. */
function claudeBridge(home: string): LaunchJob {
  return {
    label: "com.minsky.claude-bridge",
    programArguments: [
      "/usr/sbin/httpd",
      "-DFOREGROUND",
      "-f",
      join(home, ".config", "minsky", "claude-bridge", "httpd.conf"),
    ],
    processType: "Interactive",
    keepAlive: true,
  };
}

/** Each takes the home folder, because an entry needs absolute paths. */
export const HELPER_LAUNCH_JOBS: ReadonlyArray<(home: string) => LaunchJob> = [
  androidInstallPage,
  claudeBridge,
];
