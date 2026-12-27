/**
 * Every macOS launch entry this repository writes must choose its `ProcessType` (mt#5966).
 *
 * Without the key macOS slows down the program and everything it starts. That is invisible on a
 * quiet Mac and cost Minsky's own services a factor of ten and more on a busy one (mt#5946). This
 * reads every tracked file and fails on an entry without the key. A writer does not have to be
 * listed anywhere to be found, but it has to use one of the notations below.
 *
 * `Interactive` is for anything somebody waits for. `Background` is for work that may take 45 times
 * as long. `Standard` means the same as leaving the key out, and `Adaptive` gave the same
 * priority as `Background` when measured, so neither counts as a choice.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is the tracked tree itself */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generatePlist } from "../../src/cockpit/launchd";
import { HELPER_LAUNCH_JOBS } from "../../scripts/lib/helper-launch-jobs";
import { renderLaunchJob } from "@minsky/shared/launch-job";

const REPO = join(import.meta.dir, "..", "..");

/** How an entry is started in each notation. Every match is one entry. */
const ENTRY =
  /<key>Label<\/key>|-insert(?:\s+|["']\s*,\s*["'])Label\b|\bAdd\s+:Label\b|(?<![\w.])["']?ProgramArguments["']?\s*:|(?:\[["']ProgramArguments["']\]|\.ProgramArguments\b)\s*=(?!=)/g;
/** The same notations with an accepted value. */
const CHOICE =
  /<key>ProcessType<\/key>\s*<string>(?:Interactive|Background)<\/string>|-insert(?:\s+|["']\s*,\s*["'])ProcessType(?:\s+|["']\s*,\s*["'])-string(?:\s+["']?|["']\s*,\s*["'])(?:Interactive|Background)\b|\bAdd\s+:ProcessType\s+string\s+(?:Interactive|Background)\b|(?<![\w.])["']?ProcessType["']?\s*:\s*(?:["'](?:Interactive|Background)["']|job\.processType)|(?:\[["']ProcessType["']\]|\.ProcessType\b)\s*=\s*["'](?:Interactive|Background)["']/g;
/** Starts a job without an entry, and has no way to choose a type. */
const SUBMIT = /\blaunchctl["',\s]+submit["',\s]+-/;
/** Tauri's autostart plugin writes the menu bar app's entry and offers no such setting. */
const AUTOSTART_PLUGIN = /\bMacosLauncher::LaunchAgent\b/;

const SCANNED = /\.(?:sh|bash|zsh|ts|tsx|js|mjs|cjs|py|rb|rs|swift|md|mdc|plist|ya?ml|toml)$/;
/** Tests quote entries on purpose, broken ones included. */
const TEST_FILE = /\.test\.tsx?$/;

const AUTOSTART_WRITER = "cockpit-tray/src-tauri/src/main.rs";
/** Adds the key after each write of the plugin. */
const AUTOSTART_CORRECTION = "cockpit-tray/src-tauri/src/launchd.rs";

export function findUndecidedEntries(
  path: string,
  text: string,
  read: (path: string) => string = () => ""
): string[] {
  if (SUBMIT.test(text)) {
    return [`${path}: "launchctl submit" cannot choose a ProcessType. Write an entry instead.`];
  }
  if (AUTOSTART_PLUGIN.test(text)) {
    return /"ProcessType"[^\n]*"Interactive"/.test(read(AUTOSTART_CORRECTION))
      ? []
      : [`${path}: the autostart plugin leaves out ProcessType, and nothing here adds it.`];
  }
  const entries = text.match(ENTRY)?.length ?? 0;
  const choices = text.match(CHOICE)?.length ?? 0;
  return entries > choices
    ? [`${path}: ${entries} launch entries, ${choices} with ProcessType Interactive or Background.`]
    : [];
}

function trackedFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (!listed.success) throw new Error(`git ls-files failed: ${listed.stderr?.toString()}`);
  return listed.stdout
    .toString()
    .split("\0")
    .filter((path) => SCANNED.test(path) && !TEST_FILE.test(path));
}

const contents = new Map<string, string>();
function readTracked(path: string): string {
  let text = contents.get(path);
  if (text === undefined) {
    const full = join(REPO, path);
    // Tracked but deleted in the working tree.
    text = existsSync(full) ? String(readFileSync(full, "utf8")) : "";
    contents.set(path, text);
  }
  return text;
}

const files = trackedFiles();

/** Every undecided entry in the repository, as `read` returns its files. */
const undecidedEntries = (read: (path: string) => string): string[] =>
  files.flatMap((path) => findUndecidedEntries(path, read(path), read));

describe("launch entries in this repository", () => {
  test("every one chooses its ProcessType", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(undecidedEntries(readTracked)).toEqual([]);
  });

  test("the menu bar app's entry would be reported if nothing corrected it", () => {
    const uncorrected = (path: string) => (path === AUTOSTART_CORRECTION ? "" : readTracked(path));
    expect(undecidedEntries(uncorrected)).toEqual([
      expect.stringContaining(`${AUTOSTART_WRITER}: the autostart plugin leaves out ProcessType`),
    ]);
  });

  test("the scan sees the known writers, so an empty result means something", () => {
    const writers = files.filter((path) => {
      const text = readTracked(path);
      return (text.match(ENTRY)?.length ?? 0) > 0 || AUTOSTART_PLUGIN.test(text);
    });
    for (const known of [
      AUTOSTART_WRITER,
      "packages/shared/src/launch-job.ts",
      "scripts/prepare-capacity-calibration.sh",
      "scripts/prepare-capacity-sampler.sh",
      "scripts/tab-watcher/com.local.claude-tab-watcher.plist",
    ]) {
      expect(writers).toContain(known);
    }
  });

  test.each(files.filter((path) => (readTracked(path).match(CHOICE)?.length ?? 0) > 0))(
    "without its ProcessType, %s would be reported",
    (path) => {
      const without = readTracked(path).replace(CHOICE, "");
      expect(findUndecidedEntries(path, without)).toHaveLength(1);
    }
  );

  test.each([
    ["the Cockpit job", generatePlist({ repoPath: "/Users/test/minsky" }), "Interactive"],
    ...HELPER_LAUNCH_JOBS.map(
      (define) =>
        [
          define("/Users/test").label,
          renderLaunchJob(define("/Users/test")),
          "Interactive",
        ] as const
    ),
  ])("%s, which somebody waits for, is rendered as Interactive", (_name, entry, type) => {
    expect(entry).toContain(`<key>ProcessType</key>\n  <string>${type}</string>`);
  });
});

describe("findUndecidedEntries", () => {
  const xml = (type?: string) =>
    `<key>Label</key><string>x</string>${type ? `<key>ProcessType</key><string>${type}</string>` : ""}`;

  test.each([
    ["an entry without the key", "a.plist", xml()],
    ["Standard, which is the same as no key", "a.plist", xml("Standard")],
    ["Adaptive, which is as slow as Background", "a.plist", xml("Adaptive")],
    ["one of two entries without it", "a.ts", xml("Interactive") + xml()],
    ["plutil", "a.sh", 'plutil -insert Label -string "$label" "$plist"'],
    ["PlistBuddy", "a.sh", "PlistBuddy -c 'Add :Label string x' x.plist"],
    ["a Python dictionary", "a.py", '{"Label": "x", "ProgramArguments": ["x"]}'],
    ["plutil as an argument array", "a.ts", '["plutil", "-insert", "Label", "-string", label]'],
    ["a key assigned by name", "a.py", 'job["ProgramArguments"] = ["x"]'],
    ["a key assigned as a property", "a.js", 'job.ProgramArguments = ["x"];'],
    ["launchctl submit", "docs/a.md", "launchctl submit -l local.minsky.x -- /bin/x"],
    ["the autostart plugin on its own", "a.rs", "MacosLauncher::LaunchAgent,"],
  ])("reports %s", (_name, path, text) => {
    expect(findUndecidedEntries(path, text)).toHaveLength(1);
  });

  test.each([
    ["Interactive", "a.plist", xml("Interactive")],
    ["Background, chosen on purpose", "a.plist", xml("Background")],
    ["a file without an entry", "a.ts", 'const label = "ProgramArguments"; launchctl("list");'],
    ["a sentence about launchctl submit", "a.rs", "// its `launchctl submit` job"],
    [
      "an argument array that chooses",
      "a.ts",
      '["-insert", "Label", "x"], ["-insert", "ProcessType", "-string", "Interactive"]',
    ],
    [
      "an assigned choice",
      "a.py",
      'job["ProgramArguments"] = a\njob["ProcessType"] = "Background"',
    ],
    ["a comparison of the key", "a.js", "if (job.ProgramArguments === undefined) return;"],
  ])("accepts %s", (_name, path, text) => {
    expect(findUndecidedEntries(path, text)).toEqual([]);
  });

  test("accepts the autostart plugin once its entry is corrected afterwards", () => {
    const corrected = () => 'set("ProcessType", "Interactive")';
    expect(findUndecidedEntries("a.rs", "MacosLauncher::LaunchAgent,", corrected)).toEqual([]);
  });
});
