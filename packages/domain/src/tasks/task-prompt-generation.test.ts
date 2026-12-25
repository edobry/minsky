import { expect, test } from "bun:test";
import { matchesSessionPrompt } from "@minsky/shared/prompt-watermark";
import {
  generateAnalyzePrompt,
  generateDecomposePrompt,
  generateEstimatePrompt,
} from "./task-prompt-generation";

test("each human task prompt binds the complete body without authorizing worker dispatch", () => {
  for (const generate of [generateAnalyzePrompt, generateDecomposePrompt, generateEstimatePrompt]) {
    const { prompt } = generate({
      taskId: "mt#123",
      title: "Document mcp__minsky__session_commit",
      status: "TODO",
      children: [],
      dependencies: [],
      dependents: [],
      similarTasks: [],
    });
    const body = prompt.slice(0, prompt.lastIndexOf("<!--"));
    const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
    expect(prompt).toBe(`${body}<!-- minsky:task-prompt:v1 sha256=${hash} -->`);
    expect(matchesSessionPrompt(prompt)).toBe(false);
  }
});
