#!/usr/bin/env bun
/** `render` prints one trial's manifests; `run` creates them, and only with `--execute`. */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Refused, runTrial, type Kubectl, type TrialDeps } from "./execute";
import packageJson from "./package.json";
import { list, parseControl, planTrial } from "./plan";
import { suiteProfile, type SuiteName } from "./suite-profile";
import { readTask } from "./task-folder";

const USAGE = `Usage:
  bun cli.ts render --task <folder> --suite <featurebench|swe-bench-pro>
                    --control <untouched|marker|reference> --trial <id>
                    [--image <name>] [--images-imported]
  bun cli.ts run    <the same> --out <folder> --kubeconfig <path> --context <name>
                    [--backend <name>] [--emulation <text>] [--execute]`;

const OPTIONS = {
  task: { type: "string" },
  suite: { type: "string" },
  control: { type: "string" },
  trial: { type: "string" },
  image: { type: "string" },
  "images-imported": { type: "boolean" },
  out: { type: "string" },
  kubeconfig: { type: "string" },
  context: { type: "string" },
  backend: { type: "string" },
  emulation: { type: "string" },
  execute: { type: "boolean" },
} as const;

const kubectl: Kubectl = async (args, { input, timeoutMs }) => {
  const child = Bun.spawn(["kubectl", ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
};

export const realDeps: TrialDeps = {
  kubectl,
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
  home: homedir(),
  newToken: () => crypto.randomUUID(),
  // A path that does not exist has no links to follow; kubectl then reports it.
  realpath: (path) => (existsSync(path) ? realpathSync(path) : path),
  exists: existsSync,
  write: (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  },
};

export interface CliIo {
  print: (text: string) => void;
  fail: (text: string) => void;
}

const consoleIo: CliIo = {
  print: (text) => process.stdout.write(`${text}\n`),
  fail: (text) => process.stderr.write(`${text}\n`),
};

/** Returns the exit code: 0 done or scored, 1 unscored, 2 not run. */
export async function main(argv: string[], deps = realDeps, io = consoleIo): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
    });
    const [command, ...extra] = positionals;
    if ((command !== "render" && command !== "run") || extra.length > 0) {
      io.fail(USAGE);
      return 2;
    }
    const need = (
      name: "task" | "suite" | "control" | "trial" | "out" | "kubeconfig" | "context"
    ) => {
      const value = values[name];
      if (!value) throw new Error(`--${name} is needed\n${USAGE}`);
      return value;
    };

    const suite = need("suite") as SuiteName;
    suiteProfile(suite);
    const input = {
      task: readTask(need("task")),
      suite,
      control: parseControl(need("control")),
      trialId: need("trial"),
      image: values.image,
      place: {
        imagesImported: values["images-imported"] ?? false,
        backend: values.backend ?? "unknown",
        emulation: values.emulation ?? "unknown",
      },
    };
    const plan = planTrial(input);

    if (command === "render") {
      io.print(JSON.stringify(list(plan.worker), null, 2));
      io.print(JSON.stringify(list(plan.grader), null, 2));
      return 0;
    }

    const target = {
      outDir: resolve(need("out")),
      kubeconfig: need("kubeconfig"),
      context: need("context"),
    };
    if (!values.execute) {
      const names = (items: typeof plan.worker) =>
        items.map((item) => `  ${item.kind}/${item.metadata?.name}`);
      io.print(
        [
          `Would create in context ${target.context} (kubeconfig ${target.kubeconfig}),`,
          `with the image ${plan.image}, writing to ${target.outDir}.`,
          "Worker phase:",
          ...names(plan.worker),
          "Grader phase, only after the worker is confirmed gone:",
          ...names(plan.grader),
          "Nothing was contacted. Add --execute to run it.",
        ].join("\n")
      );
      return 0;
    }

    const result = await runTrial({ ...input, ...target, version: packageJson.version }, deps);
    io.print(
      JSON.stringify(
        { outcome: result.outcome, reason: result.reason, reward: result.reward },
        null,
        2
      )
    );
    return result.outcome === "unscored" ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.fail(error instanceof Refused ? `Refused: ${message}` : message);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await main(Bun.argv.slice(2));
