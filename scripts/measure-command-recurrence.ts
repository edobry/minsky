#!/usr/bin/env bun
/**
 * Explicit local companion to the projection-only Toil Miner. No provider,
 * database, shell, file scan, or proposal side effects. Use --example first.
 * Input is a deliberately selected sample, never a transcript or credential.
 */
import { measureCommandFamilies } from "../packages/domain/src/engprod/command-families";

// Same bounded stdin budget as scripts/verify-capacity-codex-source.ts. Fail
// the entire sample on overflow: a prefix can change both rank and support.
const MAX_INPUT_BYTES = 64 * 1024;

const HELP = `Local command recurrence
  bun --no-env-file scripts/measure-command-recurrence.ts --example
  bun --no-env-file scripts/measure-command-recurrence.ts --stdin

Use --example for invented data. --stdin takes up to 64 KiB of UTF-8 JSON Lines.
Supply only selected, authorized records. Each nonblank line has exactly these fields:
{"harness":"claude","tool":"Bash","conversation":"demo-a","command":"rg -n pear orchard"}
Use claude, codex or antigravity and Bash or session_exec. Use one stable pseudonym
per conversation. Give each invocation once, using only the command text. A tool
wrapper or a historical input fingerprint cannot supply a command.

Counts are per harness and tool. Identical text can recur even when its form is
unsupported. Families group a conservative set of searches, Git inspections and
test runs, preserving recognized flags and pipeline order. Operand variation
ignores spacing and simple quoting. Rank by conversation count, breaking ties by
operation, harness and tool. Extra calls in one conversation do not break ties.
The top ten families and all coverage counts are shown. Compare existing tools
manually for matching scope and flags. Frequency cannot establish toil, retries,
tokens or savings. The sample does not estimate coverage of other conversations.

Reading scheduled results
In an existing engprod_toil_miner.run_completed event, commandRecurrence counts
full normalized tool inputs, including options beyond the command text. Equal
fingerprints indicate matching projected inputs. They cannot identify a command
family. A null report means the projection was unavailable. Older events may omit
the report. A measured zero covers only the observed rows and window. Repeats in
missing historical rows remain unknown. Check projectedCalls and each tool's observedCalls,
comparableCalls and unsupportedCalls before interpreting recurringCalls.
Use --example above to explore the local sample without running a live tick.

Exit 0 for a complete sample, 1 for a report with invalid records, 2 for invalid
usage, failed input or overflow. Unsupported sources and forms are counted apart.`;

function example() {
  const search = "rg -n pear orchard";
  const status = "git status --short";
  const other = "rg -i pear orchard";
  const diff = "git diff --stat";
  const bash = (conversation: string, command: string) => ({
    harness: "claude",
    tool: "Bash",
    conversation,
    command,
  });
  const exec = (conversation: string, command: string) => ({
    harness: "codex",
    tool: "session_exec",
    conversation,
    command,
  });
  return [
    bash("a", search),
    bash("b", search),
    bash("a", search),
    bash("c", "rg -n apple garden"),
    bash("b", "rg -n 'pear' orchard"),
    exec("a", status),
    exec("b", status),
    exec("b", status),
    bash("a", other),
    exec("a", other),
    { ...exec("c", other), harness: "claude" },
    bash("a", diff),
    bash("a", diff),
    bash("a", diff),
    exec("c", "rg harvest garden > basket"),
    bash("b", "bun -e 'sample()'"),
    { ...exec("c", "opaque()"), tool: "functions.exec" },
  ];
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // intentional-swallow: a parser error can contain input. Count an invalid record instead.
    return null;
  }
}

type Outcome =
  | { exitCode: 0 | 1; report: ReturnType<typeof measureCommandFamilies> }
  | { exitCode: 0; help: string }
  | { exitCode: 2; error: string };

export async function runCommandRecurrence(
  args: readonly string[],
  read: () => AsyncIterable<Uint8Array>
): Promise<Outcome> {
  const mode = args.length === 1 ? args[0] : undefined;
  if (mode === "--help") return { exitCode: 0, help: HELP };
  if (mode === "--example") return { exitCode: 0, report: measureCommandFamilies(example()) };
  if (mode !== "--stdin") return { exitCode: 2, error: "Choose --example, --stdin or --help." };

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let text: string;
  try {
    for await (const chunk of read()) {
      bytes += chunk.byteLength;
      if (bytes > MAX_INPUT_BYTES) return { exitCode: 2, error: "Sample exceeds 64 KiB." };
      chunks.push(chunk);
    }
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    // intentional-swallow: reject the entire stream without reflecting bytes or exception details.
    return { exitCode: 2, error: "Could not read a complete UTF-8 sample." };
  }
  const rows = text
    .split("\n")
    .filter((line) => line.trim())
    .map(parseLine);
  const report = measureCommandFamilies(rows);
  return { exitCode: report.invalidRecords ? 1 : 0, report };
}

if (import.meta.main) {
  const result = await runCommandRecurrence(process.argv.slice(2), () => Bun.stdin.stream());
  if ("report" in result) console.log(JSON.stringify(result.report));
  else if ("help" in result) console.log(result.help);
  else console.error(result.error);
  process.exitCode = result.exitCode;
}
