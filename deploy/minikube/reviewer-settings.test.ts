import { expect, test } from "bun:test";
import { join } from "node:path";
import { migration } from "./migration";
import {
  differences,
  parseSettings,
  REVIEWER_JOBS,
  REVIEWER_SETTINGS,
  type Setting,
} from "./reviewer-settings";

// These tests read the Reviewer's real source. A copy of it could not fall behind the way
// the chart did.
const root = join(import.meta.dir, "../..");
const read = (path: string) => Bun.file(join(root, path)).text();
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

/** Upper-case words in the Reviewer's source that are not settings. */
const WORDS = new Set([
  "AGENT_AUTHORED",
  // Google returns these reasons in errorDetails when it refuses a review.
  "API_KEY_EXPIRED",
  "API_KEY_INVALID",
  "CO_AUTHORED",
  "HUMAN_AUTHORED",
  "BUG_HIT",
  "CHANGES_REQUESTED",
  "REQUEST_CHANGES",
]);

/**
 * Every name in the source that could be a setting: any quoted UPPER_CASE word, and any
 * upper-case word read from an `env` object or through a config helper. It takes too much
 * on purpose. A new way to read a setting is then found as well, and a new word that is
 * none has to be added to WORDS.
 */
function settingNames(source: string): string[] {
  const names =
    /["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]|\benv\.([A-Z][A-Z0-9_]+)|\benv\[["']([A-Z][A-Z0-9_]*)["']\]|\b\w*Env\(\s*["']([A-Z][A-Z0-9_]*)["']/g;
  return [...withoutComments(source).matchAll(names)]
    .map(([, ...groups]) => groups.find(Boolean) ?? "")
    .filter((name) => !WORDS.has(name));
}

/** What `server.ts` starts when it runs as the service. */
function jobsStarted(server: string): string[] {
  const main = withoutComments(server).split("if (import.meta.main)")[1];
  if (!main) throw Error("server.ts has no service entry point");
  return [...main.matchAll(/\b(start[A-Z]\w*|recover[A-Z]\w*|setInterval|\w+\.start)\(/g)].map(
    ([, name]) => name
  );
}

function missing(names: Iterable<string>, known: object): string[] {
  return [...new Set(names)].filter((name) => !Object.hasOwn(known, name)).sort();
}

/** The settings the repository documents for a Reviewer: the local example and the hosted one. */
async function documented(): Promise<Map<string, string | undefined>> {
  const found = new Map<string, string | undefined>();
  const infra = (await read("infra/index.ts")).split('defineVariables("reviewer",')[1];
  if (!infra) throw Error("infra/index.ts declares no Reviewer variables");
  const block = withoutComments(infra.split("\n});")[0]);
  for (const [, name, value] of block.matchAll(/^\s+([A-Z][A-Z0-9_]+): \w+\((?:"([^"]*)")?/gm))
    found.set(name, /^(true|false)$/.test(value ?? "") ? value : undefined);
  const example = await read("services/reviewer/.env.local.example");
  for (const [, name] of example.matchAll(/^# ([A-Z][A-Z0-9_]+)=/gm)) found.set(name, undefined);
  for (const [name, value] of parseSettings(example)) found.set(name, value);
  return found;
}

const args = {
  profile: "local-minsky",
  namespace: "local-minsky",
  mode: "prepare",
  "db-image": "db:test",
  "reviewer-image": "reviewer:test",
  "ops-image": "ops:test",
};
const items = migration(Object.entries(args).flatMap(([key, value]) => [`--${key}`, value])).items;
const deployment = items.find(
  (item) => item.kind === "Deployment" && item.metadata.name === "reviewer"
);
const [container] = deployment?.spec.template.spec.containers ?? [];
const environment = new Map<string, { value?: string; valueFrom?: object }>(
  container.env.map((entry: { name: string }) => [entry.name, entry])
);

test("every setting the Reviewer reads has a decision in the chart", async () => {
  const source = join(root, "services/reviewer/src");
  const names: string[] = [];
  let files = 0;
  for await (const file of new Bun.Glob("**/*.ts").scan(source)) {
    if (/\.test\.ts$|^test-helpers\//.test(file)) continue;
    files++;
    names.push(...settingNames(await Bun.file(join(source, file)).text()));
  }
  // An empty or misplaced scan would find nothing missing.
  expect(files).toBeGreaterThan(80);
  for (const name of ["PORT", "REVIEWER_PROVIDER", "SWEEPER_ENABLED", "REVIEWER_MODEL_OPENAI"])
    expect(names).toContain(name);
  expect(missing(names, REVIEWER_SETTINGS)).toEqual([]);
});

test("a setting that is taken out of the chart is named", () => {
  const { SWEEPER_ENABLED: _, ...rest } = REVIEWER_SETTINGS;
  const source = 'enabled: (process.env["SWEEPER_ENABLED"] ?? "false") === "true"';
  expect(missing(settingNames(source), rest)).toEqual(["SWEEPER_ENABLED"]);
});

test("new settings are found however they are read", () => {
  for (const source of [
    'process.env["NEW_ONE"]',
    "process.env.NEW_ONE",
    'parsePositiveIntEnv("NEW_ONE", 5)',
    'export const NAME = "NEW_ONE";',
    'const names = { KEY: "NEW_ONE" } as const;',
  ])
    expect(missing(settingNames(source), REVIEWER_SETTINGS)).toEqual(["NEW_ONE"]);
  expect(settingNames('optionalEnv("PLAIN", "x")')).toEqual(["PLAIN"]);
  expect(settingNames('// process.env["NEW_ONE"]')).toEqual([]);
});

test("every job the Reviewer starts has a decision, and the pod switches it accordingly", async () => {
  const started = jobsStarted(await read("services/reviewer/src/server.ts"));
  expect(missing(started, REVIEWER_JOBS)).toEqual([]);
  expect(
    missing(Object.keys(REVIEWER_JOBS), Object.fromEntries(started.map((n) => [n, 1])))
  ).toEqual([]);
  for (const [job, { by, runs }] of Object.entries(REVIEWER_JOBS))
    if (by) expect([job, environment.get(by)?.value]).toEqual([job, String(runs)]);
  expect(
    missing(jobsStarted("if (import.meta.main) { startNewThing(config); }"), REVIEWER_JOBS)
  ).toEqual(["startNewThing"]);
});

test("the pod has the documented settings of the live Reviewer, or says why not", async () => {
  const settings = await documented();
  expect(settings.get("MINSKY_REVIEWER_TIER2_ENABLED")).toBe("true");
  expect(settings.get("SWEEPER_ENABLED")).toBe("true");
  expect(missing(settings.keys(), REVIEWER_SETTINGS)).toEqual([]);
  for (const [name, value] of settings) {
    const setting: Setting = REVIEWER_SETTINGS[name];
    if (value === undefined || "unset" in setting) continue;
    const own = environment.get(name)?.value;
    if (own !== value)
      expect([name, setting]).toEqual([
        name,
        expect.objectContaining({ differs: expect.any(String) }),
      ]);
  }
});

test("a model comparison that runs on the Mac goes on in the pod, within one vendor", () => {
  const name = "REVIEWER_EXPERIMENT_MODEL";
  expect(environment.get(name)).toMatchObject({ value: "gpt-6.1-terra" });
  // The Reviewer refuses a model of another company, and the comparison would not run.
  expect(environment.get("REVIEWER_PROVIDER")).toMatchObject({ value: "openai" });
  // Another model on the Mac must not pass as a known difference.
  const [change] = differences(new Map([[name, "gpt-other"]]));
  expect(change).toMatchObject({ name, open: true });
  // Nor may an experiment that has ended there go on in the pod unnoticed.
  for (const live of [new Map<string, string>(), new Map([[name, ""]])])
    expect(differences(live)).toEqual([
      { name, open: true, text: "set in the pod, but no longer on the Mac" },
    ]);
});

test("what the local launcher adds is in the chart too", async () => {
  const launcher = await read("services/reviewer/scripts/local-start.ts");
  const added = [...launcher.matchAll(/env\["([A-Z][A-Z0-9_]+)"\] = /g)].map(([, name]) => name);
  expect(added).toContain("MINSKY_REVIEWER_WEBHOOK_SECRET");
  // Set through resolveRetriggerToken, not by an assignment.
  for (const name of [...added, "REVIEWER_RETRIGGER_TOKEN"])
    expect([name, environment.has(name)]).toEqual([name, true]);
});

test("the pod gets exactly what the table says", () => {
  for (const [name, setting] of Object.entries(REVIEWER_SETTINGS)) {
    const entry = environment.get(name);
    if ("value" in setting) expect(entry).toEqual({ name, value: setting.value } as object);
    else if ("secret" in setting)
      expect(entry?.valueFrom).toEqual({
        secretKeyRef: { name: "reviewer-env", key: name, optional: setting.optional },
      });
    else if ("unset" in setting) expect([name, entry]).toEqual([name, undefined]);
    else if (setting.elsewhere === "chart.ts") expect([name, !!entry]).toEqual([name, true]);
  }
  expect(environment.size).toBe(container.env.length);
});

test("a comparison with the live file names each difference and shows no value", () => {
  const live = parseSettings(
    [
      "# REVIEWER_MODEL=old",
      "REVIEWER_PROVIDER=openai",
      'REVIEWER_MODEL="secret-model"',
      "export REVIEWER_ROUTE_BY_AUTHOR=true",
      "REVIEWER_WORKSPACE_CLEANUP=true",
      "REVIEWER_MODEL_TIMEOUT_MS=987654",
      "SOMETHING_NEW=hidden",
      "MINSKY_REVIEWER_WEBHOOK_SECRET=hidden",
      "OPENAI_API_KEY=",
    ].join("\n")
  );
  const found = differences(live);
  expect(found.map(({ name, open }) => [name, open])).toEqual([
    ["REVIEWER_MODEL", true],
    ["REVIEWER_WORKSPACE_CLEANUP", false],
    ["REVIEWER_MODEL_TIMEOUT_MS", true],
    ["SOMETHING_NEW", true],
    // Named, so that nobody takes the list for complete.
    ["MINSKY_REVIEWER_WEBHOOK_SECRET", false],
    // The file does not set it, so the comparison has ended there.
    ["REVIEWER_EXPERIMENT_MODEL", true],
  ]);
  expect(JSON.stringify(found)).not.toMatch(/secret-model|987654|hidden/);
});

// The live file holds secrets, and whatever this prints ends up in a transcript.
test("the comparison command never prints a value, whatever the file looks like", () => {
  const program = join(import.meta.dir, "reviewer-settings.ts");
  const run = (stdin: string, path = "/dev/stdin") => {
    const child = Bun.spawnSync([process.execPath, program, path], {
      stdin: Buffer.from(stdin),
      timeout: 10_000,
    });
    return { exit: child.exitCode, text: `${child.stdout}${child.stderr}` };
  };
  const settings = "REVIEWER_PROVIDER=openai";
  const key = ["-----BEGIN KEY-----", "HIDDENLINE==", "HIDDEN_NAME=hidden", "-----END KEY-----"];
  const files: [string, number][] = [
    ["REVIEWER_MODEL=hidden", 1],
    ["UNKNOWN_SETTING=hidden", 1],
    ["OPENAI_API_KEY=hidden", 1],
    ["MINSKY_REVIEWER_PRIVATE_KEY=hidden", 0],
    [settings, 0],
    [`MINSKY_REVIEWER_PRIVATE_KEY="${key.join("\n")}"\n${settings}`, 0],
    [`MINSKY_REVIEWER_PRIVATE_KEY='${key.join("\n")}'`, 0],
    // A quote that never ends could hide settings, so nothing is reported as compared.
    [`MINSKY_REVIEWER_PRIVATE_KEY="${key.join("\n")}`, 2],
    ["hidden", 2],
    ["HIDDENLINE==", 2],
    ["\u0000\u0001hidden=hidden", 2],
  ];
  // With it every file is complete as far as the temporary comparison goes.
  const running = "REVIEWER_EXPERIMENT_MODEL=gpt-6.1-terra";
  for (const [file, exit] of files) {
    const result = run(`${running}\n${file}`);
    expect([file, result.exit]).toEqual([file, exit]);
    expect(result.text).not.toMatch(/hidden/i);
  }
  // A made-up key over several lines, as it could stand in the file. Nothing of it may appear.
  const parts = ["BEGIN", "MIIEow", "QUJDRA", "AB12"];
  const lines = ["-----BEGIN KEY-----", "MIIEowIBAAKCAQEA", "QUJDRA1234567890", "AB12=="];
  for (const [file, exit] of [
    [`MINSKY_REVIEWER_PRIVATE_KEY="${lines.join("\n")}"\n${settings}`, 0],
    [`MINSKY_REVIEWER_PRIVATE_KEY='${lines.join("\n")}'\n${settings}`, 0],
    [`MINSKY_REVIEWER_PRIVATE_KEY=${lines.join("\n")}\n${settings}`, 2],
    [`${settings}\nMINSKY_REVIEWER_PRIVATE_KEY=x\nAB12==`, 2],
    // Lines that do have the form of a setting: counted, but not shown.
    [`${settings}\nMINSKY_REVIEWER_PRIVATE_KEY=x\nAB12=`, 1],
    [`${settings}\nMINSKY_REVIEWER_PRIVATE_KEY=x\nAB12=AB12`, 1],
    [`${settings}\nMINSKY_REVIEWER_PRIVATE_KEY=x\nAB_12=`, 1],
  ] as const) {
    const result = run(`${running}\n${file}`);
    expect([file, result.exit]).toEqual([file, exit]);
    for (const part of [...parts, "AB_12"]) expect(result.text).not.toContain(part);
  }
  // An unknown name is worth showing when it can only be a setting.
  expect(run("SOME_NEW_SETTING=hidden").text).toContain("SOME_NEW_SETTING");

  const missingFile = run("", "/nowhere/hidden-file");
  expect(missingFile.exit).toBe(2);
  expect(missingFile.text).toContain("Cannot read the file");
});
