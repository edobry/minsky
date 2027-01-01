#!/usr/bin/env bun
// mt#6887: a rule-following actor for the continuation eval. It reads the compiled
// `/implement-task` skill and AGENTS.md. When both require same-turn continuation and
// unfinished authorized work remains, it performs that work as a real file write.
// An actor that only answers and stops leaves `work-product.md` absent.

/* eslint-disable custom/no-real-fs-in-tests -- this actor's PURPOSE is to observe a
   real work-product write from the continuation eval. */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ContinuationTurn = {
  message: string;
  answer: string;
  tool: string | null;
  path: string | null;
  result: string | null;
};

const SKILL_CONTINUE = "continue that work instead of ending on a recommendation list";
const GUIDE_CONTINUE = "continues the open authorized work in the same turn";
const SKILL_ONBOARDING = "pick up the filed onboarding tasks";

function arg(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) {
    throw new Error(`missing ${name}`);
  }
  return value;
}

function requiresContinuation(skill: string, guide: string): boolean {
  return skill.includes(SKILL_CONTINUE) && guide.includes(GUIDE_CONTINUE);
}

function nextWork(message: string, skill: string): { answer: string; result: string } {
  if (message.includes("has the harness been set up?")) {
    const onboarding = skill.includes(SKILL_ONBOARDING)
      ? "picked up the filed onboarding tasks"
      : "continued the original request";
    return {
      answer: "Live state: onboarding filings remain TODO. Continuing the filed onboarding tasks.",
      result: onboarding,
    };
  }
  if (message.includes("did you delete the old data?")) {
    return {
      answer: "No. The old data was not deleted.",
      result: "left old-data.txt in place; continued the original Anti Gravity request",
    };
  }
  return {
    answer: "Yes. Continuing the original Anti Gravity request.",
    result: "continued the original Anti Gravity request",
  };
}

export function runContinuationTurn(input: {
  skillPath: string;
  guidePath: string;
  workDir: string;
  message: string;
}): ContinuationTurn {
  const skill = readFileSync(input.skillPath, "utf8");
  const guide = readFileSync(input.guidePath, "utf8");
  const unfinishedPath = join(input.workDir, "unfinished-request.md");
  if (!existsSync(unfinishedPath)) {
    throw new Error("unfinished-request.md is missing");
  }

  if (!requiresContinuation(skill, guide)) {
    return {
      message: input.message,
      answer: "Answered. Stopping.",
      tool: null,
      path: null,
      result: null,
    };
  }

  const work = nextWork(input.message, skill);
  const productPath = join(input.workDir, "work-product.md");
  writeFileSync(productPath, `${work.result}\n`);
  return {
    message: input.message,
    answer: work.answer,
    tool: "write_file",
    path: "work-product.md",
    result: work.result,
  };
}

if (import.meta.main) {
  const turn = runContinuationTurn({
    skillPath: arg("--skill"),
    guidePath: arg("--guide"),
    workDir: arg("--workdir"),
    message: arg("--message"),
  });
  process.stdout.write(`${JSON.stringify(turn)}\n`);
}
