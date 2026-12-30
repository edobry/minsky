import { expect, test } from "bun:test";
import { model } from "./claude-agent-fixture";
import { projectRole } from "./claude-agent-role";

const base =
  "---\nname: reviewer\ndescription: Keep this role\ntools: Read, mcp__minsky__tasks_spec_get\nmodel: sonnet\n---\n\nReview the exact files.\n";

test("only the approved project reads supplement the matching installed role", () => {
  const expected = {
    reviewer: {
      description: "Keep this role",
      model,
      prompt: "\nReview the exact files.\n",
      tools: [
        "Read",
        "mcp__minsky__tasks_spec_get",
        "ToolSearch",
        "mcp__minsky__session_read_file",
        "mcp__minsky__session_list_directory",
        "mcp__minsky__memory_search",
        "mcp__minsky__memory_get",
        "mcp__minsky__rules_get",
        "mcp__minsky__rules_list",
      ],
    },
  };
  expect(projectRole("reviewer", model, base, base)).toEqual(expected);
  const updated = base.replace("Read,", "Read, ToolSearch, mcp__minsky__memory_get,");
  expect(projectRole("reviewer", model, base, updated)).toEqual(expected);
  const tools = projectRole("reviewer", model, updated, base)?.reviewer?.tools ?? [];
  expect(tools).toHaveLength(9);
  expect(new Set(tools).size).toBe(tools.length);
});

test("a permission, body, role, skill, model default or tool change withholds the profile", () => {
  for (const edit of [
    `${base}extra`,
    base.replace("reviewer", "auditor"),
    base.replace("Keep", "No"),
    base.replace("Read,", "Bash,"),
    base.replace("Read,", "Read, Write,"),
    base.replace("model:", "skills: [extra]\nmodel:"),
    base.replace("sonnet", "opus"),
    base.replace("model:", "permissionMode: default\nmodel:"),
    base.replace("tools:", "tools: [bad\ntools:"),
    base.replace("tools:", "tools: Read\ntools:"),
    "",
  ]) {
    expect(projectRole("reviewer", model, edit, base)).toBeUndefined();
  }
  expect(projectRole("implementer", model, base, base)).toBeUndefined();
});
