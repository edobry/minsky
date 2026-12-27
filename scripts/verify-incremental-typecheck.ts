#!/usr/bin/env bun
/**
 * Compare native TypeScript diagnostics across edits without touching a checkout's
 * source, build info or successful-check records. See docs/development-workflow.md.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  machineTypecheckPlaces,
  takeMachineSlot,
  VALIDATE_PLACE_WAIT_MS,
} from "../src/utils/machine-slots";
import { TSGO_EXECUTABLE, tsgoCheckArgs } from "../src/utils/tsgo-binary";

const PHASES = ["clean", "broken", "repaired"] as const;
export type Phase = (typeof PHASES)[number];
export interface Compilation {
  code: number;
  stdout: string;
  stderr: string;
}
type Outcome = "match" | "unsafe" | "invalid";

export function assessPhase(
  phase: Phase,
  fresh: Compilation,
  empty: Compilation,
  warm: Compilation,
  consumer: string
): Outcome {
  const knownBroken =
    (fresh.code === 1 || fresh.code === 2) &&
    fresh.stdout
      .trim()
      .split(/\r?\n/)
      .every((line) => {
        const match = /^(.+\.ts)\(\d+,\d+\): error TS2322: /.exec(line);
        return match?.[1]?.replaceAll("\\", "/") === consumer;
      }) &&
    !fresh.stderr;
  const knownClean = fresh.code === 0 && !fresh.stdout && !fresh.stderr;
  if (phase === "broken" ? !knownBroken : !knownClean) return "invalid";
  const same = (other: Compilation) =>
    fresh.code === other.code && fresh.stdout === other.stdout && fresh.stderr === other.stderr;
  return same(empty) && same(warm) ? "match" : "unsafe";
}

const WARM_CACHE = "previous.tsbuildinfo";

export function probeScenario(
  consumer: string,
  compile: (phase: Phase, cache?: string) => Compilation
) {
  return PHASES.map((phase) => {
    const warm = compile(phase, WARM_CACHE);
    const fresh = compile(phase);
    const empty = compile(phase, `new-${phase}.tsbuildinfo`);
    return { phase, outcome: assessPhase(phase, fresh, empty, warm, consumer), fresh, empty, warm };
  });
}

interface Scenario {
  name: string;
  consumer: string;
  files: Record<string, string>;
  change: string;
  original: string;
  broken: string | null;
}

function resolution(direct: boolean): Scenario {
  const from = direct ? "./values" : "./entry";
  return {
    consumer: "src/order.ts",
    name: direct ? "direct import" : "shadowed directory behind a re-export",
    files: {
      "src/values/index.ts": 'export const quantity = "one";',
      "src/entry.ts": 'export { quantity } from "./values";',
      "src/order.ts": `import { quantity } from "${from}"; export const units: number = quantity;`,
    },
    change: "src/values.ts",
    original: "export const quantity = 1;",
    broken: null,
  };
}

function augmentation(direct: boolean): Scenario {
  const mod = direct ? "base" : "index";
  const plugin = (type: string) =>
    `import "./${mod}.js"; declare module "./${mod}.js" { interface Options { quantity: ${type} } }`;
  return {
    consumer: "src/purchase.ts",
    name: direct ? "direct augmentation" : "augmentation through a re-export",
    files: {
      "src/base.ts": "export interface Options { enabled: boolean }",
      "src/index.ts": 'export type { Options } from "./base.js";',
      "src/purchase.ts":
        'import type { Options } from "./base.js"; export const n: Options["quantity"] = 1;',
    },
    change: "src/plugin.ts",
    original: plugin("number"),
    broken: plugin("string"),
  };
}

const PACKAGE = "node_modules/demo/";
const NUMBER_TYPE = "number.d.ts";
const STRING_TYPE = "string.d.ts";
const packageConfig = (left: string, right: string) =>
  JSON.stringify({
    name: "demo",
    exports: { "./left": { types: `./${left}` }, "./right": { types: `./${right}` } },
  });

const MAIN = "src/main.ts";
const scenarios: Scenario[] = [
  resolution(false),
  resolution(true),
  augmentation(false),
  augmentation(true),
  {
    consumer: MAIN,
    name: "package exports swap the same two declarations",
    files: {
      [PACKAGE + NUMBER_TYPE]: "export declare const n: number;",
      [PACKAGE + STRING_TYPE]: "export declare const n: string;",
      "src/relay.ts": 'export { n } from "demo/left"; export { n as other } from "demo/right";',
      [MAIN]: 'import { n } from "./relay"; export const units: number = n;',
    },
    change: `${PACKAGE}package.json`,
    original: packageConfig(NUMBER_TYPE, STRING_TYPE),
    broken: packageConfig(STRING_TYPE, NUMBER_TYPE),
  },
  {
    consumer: MAIN,
    name: "global declaration",
    files: { [MAIN]: "export const unit: number = quantity;" },
    change: "src/global.d.ts",
    original: "export {}; declare global { const quantity: number }",
    broken: "export {}; declare global { const quantity: string }",
  },
];

const native = resolve(import.meta.dir, "..", TSGO_EXECUTABLE);
const flags = [...tsgoCheckArgs(native, "tsconfig.json"), "--pretty", "false"];

function invoke(cwd: string, compiler: string, args: string[]): Compilation {
  const child = Bun.spawnSync([compiler, ...args], {
    cwd,
    timeout: 15_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.signalCode || ![0, 1, 2].includes(child.exitCode)) {
    throw new Error(
      `Compiler did not complete (exit ${child.exitCode}, signal ${child.signalCode})`
    );
  }
  return {
    code: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
}

function runScenario(compiler: string, scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "incremental-typecheck-"));
  const put = (name: string, text: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    // Keep the final LF. Without it, the re-export differs from its generated declaration
    // and 7.1.2 rechecks the consumer, masking the missed error when values.ts disappears.
    writeFileSync(path, `${text}\n`);
  };
  try {
    const config = {
      compilerOptions: {
        module: "esnext",
        target: "es2022",
        moduleResolution: "bundler",
        moduleDetection: "force",
        strict: true,
        types: [],
        skipLibCheck: true,
        rootDir: ".",
        noEmit: true,
      },
      include: ["src"],
      ...(scenario.change.startsWith(PACKAGE) && {
        files: [PACKAGE + NUMBER_TYPE, PACKAGE + STRING_TYPE],
      }),
    };
    put("tsconfig.json", JSON.stringify(config));
    for (const [file, text] of Object.entries(scenario.files)) put(file, text);
    let previous: Phase | undefined;
    return probeScenario(scenario.consumer, (phase, cache) => {
      if (phase !== previous) {
        const text = phase === "broken" ? scenario.broken : scenario.original;
        if (text === null) rmSync(join(dir, scenario.change));
        else put(scenario.change, text);
        previous = phase;
      }
      if (!cache) return invoke(dir, compiler, flags);
      const path = join(dir, cache);
      const reuse = cache === WARM_CACHE && phase !== "clean";
      if (existsSync(path) !== reuse) throw new Error("Unexpected initial build info state");
      const result = invoke(dir, compiler, [...flags, "--incremental", "--tsBuildInfoFile", path]);
      if (!statSync(path).size) throw new Error("Compiler produced empty build info");
      return result;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(args: string[]): Promise<number> {
  if (args.length && (args.length !== 2 || args[0] !== "--compiler" || !args[1])) {
    throw new Error("Expected no arguments or --compiler <path-to-native-compiler>");
  }
  const compiler = args[1] ? resolve(args[1]) : native;
  const places = machineTypecheckPlaces();
  const slot =
    places &&
    (await takeMachineSlot({
      ...places,
      waitUntil: performance.now() + VALIDATE_PLACE_WAIT_MS,
    }));
  if (slot && !slot.held && slot.without !== "not-limited") {
    throw new Error(`Could not reserve a typecheck slot (${slot.without})`);
  }
  try {
    const version = invoke(tmpdir(), compiler, ["--version"]);
    if (version.code || !version.stdout.trim()) throw new Error("Cannot identify compiler");
    console.log(version.stdout.trim(), flags.join(" "));
    let code = 0;
    for (const scenario of scenarios) {
      const differences = runScenario(compiler, scenario).filter((row) => row.outcome !== "match");
      if (differences.length === 0) {
        console.log("match", scenario.name);
        continue;
      }
      for (const row of differences) {
        console.error(JSON.stringify({ scenario: scenario.name, ...row }));
        code = Math.max(code, row.outcome === "invalid" ? 2 : 1);
      }
    }
    return code;
  } finally {
    slot?.release();
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error);
    process.exitCode = 2;
  }
}
