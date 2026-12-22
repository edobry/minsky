#!/usr/bin/env bun
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { assess } from "./replay";
import { fixes, patches } from "./patches";

const repository = {
  id: "empty",
  base: 'export const create = path => "created";',
  reference: 'import { create } from "./subject.js"; check(create(""), "invalid");',
  fixed: fixes.repository,
};
const loader = {
  id: "config",
  base: 'export const load = () => "default";',
  reference: 'import { load } from "./subject.js"; check(load(), "configured");',
  fixed: fixes.loader,
};
const feature = {
  id: "trim",
  // The original tree has no normalize API. Inject a plausible implementation error.
  base: "export const normalize = path => path.trimStart();",
  reference: 'import { normalize } from "./subject.js"; check(normalize(" x "), "x");',
  fixed: fixes.feature,
};

const primitive = z.union([z.string(), z.boolean()]);
const checks = z.array(z.object({ actual: primitive, expected: primitive }));
const harness = `const checks = [];
function check(actual, expected) {
  checks.push({ actual, expected });
  if (actual !== expected) process.exitCode = 1;
}
`;
const revision = (body: string) => new Bun.CryptoHasher("sha256").update(body).digest("hex");

async function run(source: string, body: string, role: "candidate" | "reference") {
  const cwd = mkdtempSync(join(tmpdir(), "independent-replay-"));
  try {
    const file = `${role}.js`;
    const program = `${harness}\n${body}\nconsole.log(JSON.stringify(checks));`;
    await Bun.write(join(cwd, "subject.js"), source);
    await Bun.write(join(cwd, file), program);
    const result = Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "--no-install", file],
      cwd,
      stderr: "pipe",
      env: { HOME: cwd, TMPDIR: cwd },
      timeout: 15000,
    });
    if (result.signalCode || ![0, 1].includes(result.exitCode)) {
      throw new Error(`Worker failed: ${result.signalCode ?? result.exitCode}`);
    }
    const stdout = result.stdout.toString().trim();
    const diagnostic = result.stderr.toString().replaceAll(cwd, "<scratch>");
    return {
      files: { "subject.js": revision(source), [file]: revision(program) },
      exit: result.exitCode,
      diagnostic,
      checks: stdout ? checks.parse(JSON.parse(stdout)) : [],
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function pair(subject: typeof repository, body: string, role: "candidate" | "reference") {
  return {
    before: await run(subject.base, body, role),
    after: await run(subject.fixed, body, role),
  };
}

async function replay(
  name: keyof typeof patches,
  references: Map<typeof repository, Awaited<ReturnType<typeof pair>>>
) {
  const patch = patches[name];
  const subject = name === "newApi" ? feature : name === "localLoader" ? loader : repository;
  const reference =
    references.get(subject) ?? (await pair(subject, subject.reference, "reference"));
  references.set(subject, reference);
  const ids = Object.keys(patch.cases);
  const selected = "selector" in patch ? patch.selector : ids;
  const cases: Array<
    Awaited<ReturnType<typeof pair>> & {
      id: string;
      selected: boolean;
      finding: ReturnType<typeof assess>;
    }
  > = [];
  for (const [id, body] of Object.entries(patch.cases)) {
    const candidate = await pair(subject, body, "candidate");
    const finding = assess(candidate.before, candidate.after, reference.before, reference.after);
    cases.push({ id, selected: selected.includes(id), ...candidate, finding });
  }
  const retained = cases.some(
    (item) => item.id === subject.id && item.finding === "caught" && item.selected
  );
  const moved = cases.some(
    (item) => item.id !== subject.id && item.finding === "caught" && item.selected
  );
  return {
    name,
    expectedId: subject.id,
    selectorOmissions: ids.filter((id) => !selected.includes(id)),
    workflowChange: "workflow" in patch ? patch.workflow : null,
    coverage: retained ? "retained" : moved ? "moved" : "lost",
    missingIds: ids.includes(subject.id) ? [] : [subject.id],
    reference,
    cases,
  };
}

export async function pilot() {
  const head = Bun.spawnSync(["git", "rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH },
    timeout: 15000,
  });
  const baseRevision = head.stdout.toString().trim();
  if (head.exitCode !== 0 || !baseRevision) {
    throw new Error("Cannot resolve the trusted runner's Git revision");
  }
  const reports: Awaited<ReturnType<typeof replay>>[] = [];
  const references = new Map<typeof repository, Awaited<ReturnType<typeof pair>>>();
  for (const name of Object.keys(patches) as (keyof typeof patches)[]) {
    reports.push(await replay(name, references));
  }
  const partial = { ...repository, base: 'export const create = p => p ? "created" : "invalid";' };
  const control = await pair(partial, patches.good.cases.empty, "candidate");
  const independent = await pair(
    partial,
    'import { create } from "./subject.js"; check(create("  "), "invalid");',
    "reference"
  );
  return {
    bun: Bun.version,
    prerequisites: "Git checkout, Bun with repository dependencies, writable temporary directory",
    baseRevision,
    reports,
    heldOut: {
      id: "whitespace",
      control,
      independent,
      finding: assess(control.before, control.after, independent.before, independent.after),
    },
  };
}

if (import.meta.main) console.log(JSON.stringify(await pilot(), null, 2));
