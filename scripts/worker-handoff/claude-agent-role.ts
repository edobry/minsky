import { lstatSync, realpathSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import type { ClaudeGrant } from "./claude-agent";

// Only these two generated roles are eligible. Preserve existing tools and all instructions.
const roleName = z.enum(["reviewer", "auditor"]);
const metadata = z.strictObject({
  name: roleName,
  description: z.string().min(1),
  tools: z.string().min(1),
  model: z.string().min(1),
});
const additions = [
  "ToolSearch",
  "mcp__minsky__session_read_file",
  "mcp__minsky__session_list_directory",
  "mcp__minsky__memory_search",
  "mcp__minsky__memory_get",
  "mcp__minsky__rules_get",
  "mcp__minsky__rules_list",
];

function definition(text: string) {
  if (!text.startsWith("---\n")) return;
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return;
  const prompt = text.slice(end + 5);
  if (!prompt.trim()) return;
  const fields = metadata.parse(parse(text.slice(4, end), { uniqueKeys: true, maxAliasCount: 0 }));
  const tools = fields.tools.split(",").map((value) => value.trim());
  if (tools.some((value) => !value) || new Set(tools).size !== tools.length) return;
  return { ...fields, tools, prompt };
}

export function projectRole(role: string, model: string, installed: string, trusted: string) {
  try {
    const actual = definition(installed);
    const expected = definition(trusted);
    if (
      !actual ||
      !expected ||
      actual.name !== role ||
      !actual.tools.includes("mcp__minsky__tasks_spec_get")
    )
      return;
    const withoutReads = (value: typeof actual) => ({
      ...value,
      tools: value.tools.filter((tool) => !additions.includes(tool)),
    });
    if (!isDeepStrictEqual(withoutReads(actual), withoutReads(expected))) return;
    const { description, prompt, tools } = actual;
    return {
      [role]: { description, prompt, tools: [...new Set([...tools, ...additions])], model },
    };
  } catch {
    // intentional-swallow: invalid or unexpected role metadata cannot be used or printed.
    return;
  }
}

function roleFile(root: string, role: string) {
  const file = join(root, ".claude", "agents", `${role}.md`);
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) return;
  return readFileSync(file, "utf8");
}

/** The enrolled parent supplies the trusted checkout. Never accept role text from a packet. */
export function projectReads(grant: ClaudeGrant) {
  const { role, model } = grant.assignment;
  if (
    grant.deliverable !== "findings" ||
    grant.publicationControlled ||
    !roleName.safeParse(role).success
  )
    return;
  const current = roleFile(grant.cwd, role);
  const original = roleFile(resolve(import.meta.dir, "../.."), role);
  if (!current || !original) return;
  const profile = projectRole(role, model, current, original);
  if (profile) return JSON.stringify(profile);
}

export async function withProjectReads<T>(
  directory: string,
  profile: string | undefined,
  run: (args: string[]) => Promise<T>
) {
  if (!profile) return run([]);
  const file = join(directory, "project-role.json");
  writeFileSync(file, profile, { mode: 0o600, flag: "wx" });
  try {
    return await run(["--agents", file]);
  } finally {
    unlinkSync(file);
  }
}
