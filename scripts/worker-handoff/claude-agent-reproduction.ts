import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const testFirstFile = z.string().regex(/^(?:[\w][\w.-]*\/)*[\w][\w.-]*\.test\.tsx?$/);
export interface ReproductionPlan {
  workspace: string;
  file: string;
}

const execution = z.strictObject({
  sessionId: z.string(),
  command: z.string(),
  timeout: z.number().int().positive().optional(),
});
const result = z.strictObject({
  success: z.boolean(),
  exitCode: z.number().int(),
  timedOut: z.literal(false),
  workdir: z.string(),
  stdout: z.string(),
  stderr: z.string(),
  failureKind: z.literal("exit").optional(),
  error: z.string().optional(),
});
const textResult = z.tuple([z.strictObject({ type: z.literal("text"), text: z.string() })]);
const envelope = z.strictObject({
  structuredContent: result.optional(),
  content: textResult.optional(),
  isError: z.literal(false).optional(),
});

function unpack(value: unknown) {
  const direct = result.safeParse(value);
  if (direct.success) return direct.data;
  const wrapped = envelope.safeParse(Array.isArray(value) ? { content: value } : value);
  if (!wrapped.success) return;
  const { structuredContent, content } = wrapped.data;
  if (!content) return structuredContent;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content[0].text);
  } catch {
    // intentional-swallow: malformed or partial output cannot establish a test result.
    return;
  }
  if (structuredContent && !isDeepStrictEqual(parsed, structuredContent)) return;
  return result.safeParse(parsed).data;
}

// One named file, no shell expressions, alternate runner, preload or test filter.
function targets(command: string, file: string) {
  if (!testFirstFile.safeParse(file).success || !command.startsWith("bun test ")) return false;
  const args = command.slice("bun test ".length).split(/ +/);
  let files = 0;
  const flags = new Set<string>();
  for (const arg of args) {
    if (arg === file || arg === `./${file}`) {
      files++;
      continue;
    }
    const flag = /^--(seed|timeout)=[0-9]+$/.exec(arg)?.[1];
    if (!flag || flags.has(flag)) return false;
    flags.add(flag);
  }
  return files === 1;
}

function suite(output: string, file: string) {
  const rows = output.trim().split(/\r?\n/);
  const end = /^Ran (\d+) tests? across 1 file\. \[[\d.]+(?:ms|s)\]$/.exec(rows.at(-1) ?? "");
  if (!end || !rows.includes(`${file}:`)) return;
  const cases = new Set<string>();
  let failures = 0;
  let assertions = 0;
  for (const line of rows) {
    const test = /^\((pass|fail)\) (.+?)(?: \[[\d.]+(?:ms|s)\])?$/.exec(line);
    if (test) {
      const name = test[2];
      if (!name || cases.has(name)) return;
      cases.add(name);
      if (test[1] === "fail") failures++;
    } else if (line.startsWith("error: expect(")) assertions++;
    else if (
      /^(?:error:|\(skip\)|\(todo\)|\(fail\)|\(pass\)|Unhandled|BunError|TimeoutError)/.test(line)
    )
      return;
  }
  const counts = rows
    .filter((line) => /^\s*\d+ (?:pass|fail|skip|todo)$/.test(line))
    .map((line) => line.trim());
  if (
    cases.size === 0 ||
    cases.size !== Number(end[1]) ||
    assertions !== failures ||
    !isDeepStrictEqual(counts, [`${cases.size - failures} pass`, `${failures} fail`])
  )
    return;
  return { names: [...cases].sort(), failures };
}

/** Only the owner can designate an initial reproduction. Required checks stay separate. */
export class TestFirst {
  private initial?: { child: string; names: string[]; failures: number; command: string };
  private fixed = false;

  constructor(
    private readonly plan: ReproductionPlan,
    private readonly cwd: string
  ) {}

  observe(child: string, input: unknown, response: unknown) {
    const call = execution.safeParse(input);
    if (!call.success || call.data.sessionId !== this.plan.workspace) return "invalid";
    const { command } = call.data;
    const row = unpack(response);
    if (!row || row.workdir !== this.cwd) return "invalid";
    const passed = row.success && row.exitCode === 0 && !row.error && !row.failureKind;
    if (!targets(command, this.plan.file) || this.fixed) return passed ? "ordinary" : "invalid";
    const seen = suite(row.stderr, this.plan.file);
    if (!seen || !row.stdout.startsWith("bun test v")) return "invalid";
    if (!this.initial) {
      if (
        row.success ||
        row.exitCode !== 1 ||
        row.failureKind !== "exit" ||
        row.error !== `Command failed: ${command}\n\n${row.stderr}\n` ||
        !seen.failures
      )
        return "invalid";
      this.initial = { child, command, ...seen };
      return "reproduced";
    }
    if (
      !passed ||
      seen.failures ||
      child !== this.initial.child ||
      command !== this.initial.command ||
      !isDeepStrictEqual(this.initial.names, seen.names)
    )
      return "invalid";
    this.fixed = true;
    return "fixed";
  }

  proof() {
    if (this.fixed && this.initial) {
      return { failed: this.initial.failures, passed: this.initial.names.length };
    }
    return;
  }
}
