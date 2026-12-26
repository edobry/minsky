#!/usr/bin/env bun
/** Claude Code PostToolUse only. The pre-tool guard owns the search and any denial. */
import { duplicateSkipPostOutput } from "./parallel-work-guard-standalone";
import { readInput, writeOutput, type ToolHookInput } from "./types";

if (import.meta.main) {
  const input = await readInput<ToolHookInput>();
  const output = duplicateSkipPostOutput(input);
  if (output) writeOutput(output);
}
