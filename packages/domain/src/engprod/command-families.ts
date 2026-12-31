/**
 * Local-only analysis of explicitly selected samples. This module never runs a
 * shell or reads transcripts. The scheduled miner has no command text and does
 * not import this classifier. Keep all output labels in the fixed vocabulary.
 */
import { DEFAULT_COMMAND_SUPPORT, InputRecurrence } from "./command-recurrence";
import type { CommandInputCounts } from "./types";

type Harness = "claude" | "codex" | "antigravity";
type Tool = "Bash" | "session_exec";
type Comparison = "git_status" | "git_diff" | "git_log" | "repo_search" | null;
type Rejection = "ambiguousSyntax" | "opaqueProgram" | "unknownForm";

interface Sample {
  harness: Harness;
  tool: Tool;
  conversation: string;
  command: string;
}

interface Stage {
  operation: string;
  compareWith: Comparison;
  operands: string[];
}

interface Family {
  operation: string;
  compareWith: Comparison;
  exact: InputRecurrence;
  operandSets: Set<string>;
}

interface Source {
  harness: Harness;
  tool: Tool;
  exact: InputRecurrence;
  classifiedCalls: number;
  families: Map<string, Family>;
}

type SourceSummary = Pick<Source, "harness" | "tool" | "classifiedCalls"> & {
  exact: CommandInputCounts;
};

// Keep the local shortlist as short as the miner's default review list. It
// never consumes a proposal slot. Return the uncapped coverage separately.
const SHORTLIST_SIZE = 10;
const SAMPLE_FIELDS = ["harness", "tool", "conversation", "command"];

function readSample(item: unknown): Sample | "invalidRecords" | "unsupportedSources" {
  if (
    typeof item !== "object" ||
    item === null ||
    Array.isArray(item) ||
    Object.keys(item).length !== SAMPLE_FIELDS.length ||
    !SAMPLE_FIELDS.every((field) => Object.hasOwn(item, field))
  )
    return "invalidRecords";
  const { harness, tool, conversation, command } = item as Record<string, unknown>;
  if (
    typeof conversation !== "string" ||
    !conversation.trim() ||
    conversation.trim() !== conversation ||
    typeof command !== "string" ||
    !command.trim() ||
    typeof harness !== "string" ||
    typeof tool !== "string"
  )
    return "invalidRecords";
  if (
    (harness !== "claude" && harness !== "codex" && harness !== "antigravity") ||
    (tool !== "Bash" && tool !== "session_exec")
  )
    return "unsupportedSources";
  return { harness, tool, conversation, command };
}

// Only plain words and whole quoted literals. Refuse adjacent fragments,
// expansion, redirects, comments, globbing, control operators and escapes.
// A pipe in a quote also fails closed because each stage must parse on its own.
function words(stage: string): string[] | undefined {
  const token =
    /(?:([a-zA-Z0-9_./:+,@-]+)|"([a-zA-Z0-9_./:+,@ -]+)"|'([a-zA-Z0-9_./:+,@ -]+)')(?:[ \t]+|$)/y;
  const result: string[] = [];
  const text = stage.trim();
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    const word = match?.[1] ?? match?.[2] ?? match?.[3];
    if (!word) return;
    result.push(word);
  }
  return result.length ? result : undefined;
}

const SEARCH_MODES = new Map([
  ["-i", "case insensitive search"],
  ["-n", "search with line numbers"],
  ["-F", "literal search"],
  ["--files", "list files"],
]);
const GIT_MODES = new Map<string, [string, Comparison]>([
  ["status", ["working tree status", "git_status"]],
  ["status --short", ["short working tree status", "git_status"]],
  ["diff", ["working tree diff", "git_diff"]],
  ["diff --stat", ["diff statistics", "git_diff"]],
  ["diff --name-only", ["diff names", "git_diff"]],
  ["diff --cached", ["staged diff", "git_diff"]],
  ["log", ["commit history", "git_log"]],
  ["log --oneline", ["short commit history", "git_log"]],
]);

function search(args: string[], piped: boolean): Stage | undefined {
  const flag = args[0] ?? "";
  const mode = SEARCH_MODES.get(flag);
  const operands = mode ? args.slice(1) : args;
  const listing = flag === "--files";
  const minimum = listing ? 0 : 1;
  if (
    operands.length < minimum ||
    operands.length > minimum + 1 ||
    operands.some((value) => value.startsWith("-"))
  )
    return;
  // words() admits only two regex operators, dot and plus. A plus needs a
  // preceding atom. Keep paths and fixed strings outside the pattern grammar.
  if (!listing && flag !== "-F" && !/^(?:[^+]\+?)+$/.test(operands[0] ?? "")) return;
  const hasPath = operands.length > minimum;
  if (piped && (listing || hasPath)) return;
  const operation = (mode ?? "pattern search") + (hasPath ? " in path" : "");
  return { operation, compareWith: listing ? null : "repo_search", operands };
}

function git(args: string[]): Stage | undefined {
  const delimiter = args.indexOf("--");
  const options = delimiter < 0 ? args : args.slice(0, delimiter);
  // Quoted "diff --stat" is one argument, not a verb followed by a flag.
  if (options.some((word) => word.includes(" "))) return;
  const mode = GIT_MODES.get(options.join(" "));
  if (!mode) return;
  const [operation, compareWith] = mode;
  if (delimiter < 0) return { operation, compareWith, operands: [] };
  const path = args[delimiter + 1];
  if (!path || path.startsWith("-") || args.length !== delimiter + 2) return;
  return { operation: `${operation} by path`, compareWith, operands: [path] };
}

function classifyStage(text: string, piped: boolean): Stage | Rejection {
  const tokens = words(text);
  if (!tokens) return "ambiguousSyntax";
  const [program, ...args] = tokens;
  if (program === "rg") return search(args, piped) ?? "unknownForm";
  if (piped) {
    if (program === "wc" && args.length === 1 && args[0] === "-l") {
      return { operation: "count lines", compareWith: null, operands: [] };
    }
    return "unknownForm";
  }
  if (program === "git") return git(args) ?? "unknownForm";
  if (program === "bun" && args.length === 2 && args[0] === "test") {
    const file = args[1];
    if (file && !file.startsWith("-") && /\.(test|spec)\.[jt]sx?$/.test(file)) {
      return { operation: "run test file", compareWith: null, operands: [file] };
    }
  }
  return "unknownForm";
}

function classify(command: string): Stage | Rejection {
  if (/^\s*(?:bun\s+(?:-e|--eval)\b|python3?\b|(?:ba|z)?sh\b)/.test(command)) {
    return "opaqueProgram";
  }
  if (/[^\x20-\x7e\t]/.test(command)) return "ambiguousSyntax";
  const stages = command.split("|", 3);
  if (stages.length > 2) return "ambiguousSyntax";
  const first = classifyStage(stages[0] ?? "", false);
  if (typeof first === "string" || stages[1] === undefined) return first;
  const second = classifyStage(stages[1], true);
  if (typeof second === "string") return second;
  return {
    operation: `${first.operation} then ${second.operation}`,
    compareWith: null,
    operands: [...first.operands, ...second.operands],
  };
}

function record(source: Source, sample: Sample, stage: Stage): void {
  source.classifiedCalls++;
  const { operation, compareWith, operands } = stage;
  let family = source.families.get(operation);
  if (!family) {
    family = { operation, compareWith, exact: new InputRecurrence(), operandSets: new Set() };
    source.families.set(operation, family);
  }
  family.exact.add(sample.conversation, sample.command);
  family.operandSets.add(JSON.stringify(operands));
}

function summarize(source: Source, family: Family) {
  const counts = family.exact.counts(DEFAULT_COMMAND_SUPPORT);
  return {
    harness: source.harness,
    tool: source.tool,
    operation: family.operation,
    calls: counts.comparableCalls,
    conversations: counts.conversations,
    distinctTexts: counts.distinctInputs,
    distinctOperandSets: family.operandSets.size,
    recurringTexts: counts.recurringInputs,
    exactRecurringCalls: counts.recurringCalls,
    compareWith: family.compareWith,
  };
}

/**
 * Only compare within a harness and tool. A comparison is a nearby Minsky
 * capability worth checking, not a claim that the flags or search scope match.
 * Exact counts include unsupported command forms in otherwise valid records.
 */
export function measureCommandFamilies(records: readonly unknown[]) {
  const sources = new Map<string, Source>();
  const omitted = { invalidRecords: 0, unsupportedSources: 0 };
  const unclassified = { opaqueProgram: 0, ambiguousSyntax: 0, unknownForm: 0 };
  let classifiedCalls = 0;
  for (const item of records) {
    const sample = readSample(item);
    if (typeof sample === "string") {
      omitted[sample]++;
      continue;
    }
    const { harness, tool, conversation, command } = sample;
    const key = `${harness}:${tool}`;
    let source = sources.get(key);
    if (!source) {
      source = {
        harness,
        tool,
        exact: new InputRecurrence(),
        classifiedCalls: 0,
        families: new Map(),
      };
      sources.set(key, source);
    }
    source.exact.add(conversation, command);
    const stage = classify(command);
    if (typeof stage === "string") {
      unclassified[stage]++;
      continue;
    }
    classifiedCalls++;
    record(source, sample, stage);
  }

  const ranked: ReturnType<typeof summarize>[] = [];
  const bySource: SourceSummary[] = [];
  let qualifyingCalls = 0;
  for (const [, source] of [...sources].sort(([a], [b]) => a.localeCompare(b))) {
    bySource.push({
      harness: source.harness,
      tool: source.tool,
      classifiedCalls: source.classifiedCalls,
      exact: source.exact.counts(DEFAULT_COMMAND_SUPPORT),
    });
    for (const family of source.families.values()) {
      const summary = summarize(source, family);
      if (
        summary.calls < DEFAULT_COMMAND_SUPPORT.minFrequency ||
        summary.conversations < DEFAULT_COMMAND_SUPPORT.minSessions
      )
        continue;
      qualifyingCalls += summary.calls;
      ranked.push(summary);
    }
  }
  ranked.sort(
    (a, b) =>
      b.conversations - a.conversations ||
      // Extra calls from a single conversation must never decide the cutoff.
      a.operation.localeCompare(b.operation) ||
      a.harness.localeCompare(b.harness) ||
      a.tool.localeCompare(b.tool)
  );
  return {
    records: records.length,
    ...omitted,
    unclassified,
    classifiedCalls,
    bySource,
    minFrequency: DEFAULT_COMMAND_SUPPORT.minFrequency,
    minConversations: DEFAULT_COMMAND_SUPPORT.minSessions,
    qualifyingCalls,
    callsBelowThreshold: classifiedCalls - qualifyingCalls,
    qualifyingFamilies: ranked.length,
    omittedQualifyingFamilies: Math.max(0, ranked.length - SHORTLIST_SIZE),
    families: ranked.slice(0, SHORTLIST_SIZE),
  };
}
