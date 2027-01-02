import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { toClaudeDesktopName } from "../../mcp/tool-name";
import { sharedCommandRegistry } from "../shared/command-registry";

const WORKSPACE_SELECTOR_FIELDS = "repo sessionId task";

// Frozen from the client declarations, keyed by the server's operation IDs.
// A trailing ! means the field itself is required. A pair of optional
// selectors can still have a joint requirement inside the handler.
const advertised: Record<string, string> = {
  "session.apply_post_merge_state_sync": "cleanupSession mergeSha mergedAt sessionId task trigger",
  "session.attached": "reap sessionId task",
  "session.bindings.refresh": "",
  "session.cleanup": "dryRun olderThan orphaned stale yes",
  "session.commit":
    "all amend commitTimeoutMs message! noFiles noStage oneline overrideReason pushTimeoutMs sessionId task",
  "session.conflicts": "context files format sessionId task",
  "session.create_directory": "path! recursive sessionId!",
  "session.delete": "overrideReason repo sessionId task",
  "session.delete_file": "path! sessionId!",
  "session.diff": "path sessionId! staged",
  "session.dir": WORKSPACE_SELECTOR_FIELDS,
  "session.edit-file":
    "allowShrink createDirs debug dryRun fullReplace instruction path! patternFile sessionId task",
  "session.edit_file":
    "allowShrink content! createDirs dryRun fullReplace instructions! path! sessionId!",
  "session.exec": "command! repo sessionId task timeout",
  "session.file_exists": "path! sessionId!",
  "session.focus": "attachment sessionId task",
  // Parent publication added two optional inputs after the client snapshot.
  // Keep the exact field and required-flag comparison for both client identities.
  // Both clients now advertise workerCheckout. It remains optional for local preparation.
  "session.generate_prompt":
    "billingRoute instructions! intent model omitOperatingEnvelope principalHoldQuote reasoningEffort scope scopeNotes targetClient task! type! workerCatalog workerCheckout workerContext workerNewFiles workerTestFiles",
  "session.get": "repo sessionId since task until",
  "session.goto": "attachment sessionId task",
  "session.grep_search":
    "case_sensitive exclude_pattern files_only include_pattern limit max_context_lines query! sessionId!",
  "session.list": "allProjects limit offset repo since task until verbose workspace",
  "session.list_directory": "path sessionId! showHidden",
  "session.migrate": "dryRun",
  "session.migrate-backend": "dryRun repo sessionId task to updateRemote",
  "session.move_file": "createDirs overwrite sessionId! sourcePath! targetPath!",
  "session.pr.approve": "repo reviewComment sessionId task",
  "session.pr.check_run.submit": "checkRunName findings! repo sessionId task",
  "session.pr.checks": "fullBody intervalSeconds repo sessionId task timeoutSeconds wait",
  "session.pr.close": "comment debug prNumber repo sessionId task",
  "session.pr.create":
    "autoResolveDeleteConflicts body bodyPath debug draft draftReason noStatusUpdate pushTimeoutMs repo sessionId skipConflictCheck task title! type!",
  "session.pr.drive":
    "checksIntervalSeconds checksTimeoutSeconds deployIntervalSeconds deployTimeoutSeconds fullBody mergedAt postMerge repo requireCurrentHead reviewIntervalSeconds reviewTimeoutSeconds reviewer services sessionId since skipChecks task",
  "session.pr.edit": "body bodyPath debug repo sessionId task title type",
  "session.pr.get": "backend content repo reviews sessionId since status task until",
  "session.pr.list": "backend repo sessionId since status task until verbose",
  "session.pr.merge": "bypassReason forceBypass repo sessionId skipCleanup task",
  "session.pr.open": WORKSPACE_SELECTOR_FIELDS,
  "session.pr.review.dismiss": "message! repo reviewId! sessionId task",
  "session.pr.review.submit": "body! comments event! identity repo sessionId task",
  "session.pr.review.thread.resolve": "action! repo sessionId task threadId!",
  "session.pr.review_context": WORKSPACE_SELECTOR_FIELDS,
  "session.pr.wait-for-review":
    "expectedHeadSha fullBody intervalSeconds repo requireCurrentHead reviewer sessionId since task timeoutSeconds",
  "session.ps": "reap sessionId task",
  "session.read_file":
    "end_line_one_indexed_inclusive explanation path! sessionId! should_read_entire_file start_line_one_indexed",
  "session.rename_file": "newName! overwrite path! sessionId!",
  "session.repair": "auto backendSync debug dryRun force interactive prState repo sessionId task",
  "session.review":
    "ai autoApprove autoComment detailed focus includeHistory includeTaskSpec maxTokens model output prBranch provider repo sessionId task temperature",
  "session.search": "limit query!",
  "session.search_replace":
    "allow_growth new_string old_string path! replace replace_all search sessionId!",
  "session.start":
    "branch description noStatusUpdate packageManager quiet recover repo sessionId skipInstall task",
  "session.status": "probe sessionId!",
  "session.tailnet_key": "cloudSession!",
  "session.update":
    "autoResolveDeleteConflicts branch dryRun force noPush noStash repo sessionId skipConflictCheck skipIfAlreadyMerged task",
  "session.write_file": "content! createDirs path! sessionId!",
};

const native = [
  "session.create_directory",
  "session.delete_file",
  "session.diff",
  "session.edit_file",
  "session.file_exists",
  "session.grep_search",
  "session.list_directory",
  "session.move_file",
  "session.read_file",
  "session.rename_file",
  "session.search_replace",
  "session.status",
  "session.write_file",
];
const hidden = "session.inspect";

const listedTool = z.object({
  name: z.string(),
  inputSchema: z.object({
    properties: z.record(z.string(), z.unknown()).optional(),
    required: z.array(z.string()).optional(),
  }),
});
type Listed = z.infer<typeof listedTool>;

const snapshot = z.object({
  listings: z.array(
    z.object({
      mode: z.string(),
      client: z.string(),
      listing: z.string(),
      target: z.string(),
      keys: z.array(z.string()),
      advertised: z.array(z.string()),
      calls: z.number(),
    })
  ),
  definitions: z.array(
    z.object({ name: z.string(), registered: z.boolean(), sameAlias: z.boolean() })
  ),
  commands: z.array(
    z.object({
      id: z.string(),
      parameters: z.record(z.string(), z.object({ mcpHidden: z.boolean() })),
    })
  ),
  keys: z.array(z.string()),
  local: z.array(listedTool),
  connector: z.array(listedTool),
});

function schemaKeys(tool: Listed): string {
  const { properties = {}, required = [] } = tool.inputSchema;
  expect(required.every((name) => Object.hasOwn(properties, name))).toBe(true);
  return Object.keys(properties)
    .sort()
    .map((name) => (required.includes(name) ? `${name}!` : name))
    .join(" ");
}

let previous: ReturnType<typeof sharedCommandRegistry.getAllCommands>;
let report: z.infer<typeof snapshot>;
let canonical: string[];

// The real startup path uses a singleton. Only the child initializes it.
// Keep assertions here so the test report includes each individual check.
beforeAll(async () => {
  previous = sharedCommandRegistry.getAllCommands();
  const previousMode = process.env.MINSKY_MCP_TOOL_NAMES;
  const fixture = join(import.meta.dir, "../../mcp/test-support/workspace-rename-proof.ts");
  const child = Bun.spawn([process.execPath, fixture], {
    env: { NODE_ENV: "test" },
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
    timeout: 10_000,
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(code).toBe(0);
  expect(process.env.MINSKY_MCP_TOOL_NAMES === previousMode).toBe(true);
  report = snapshot.parse(JSON.parse(output));
  canonical = report.definitions.map(({ name }) => name).sort();
  for (const definition of report.definitions) {
    expect(definition.registered).toBe(true);
    expect(definition.sameAlias).toBe(true);
  }
  expect(report.keys).not.toContain(hidden);
  expect(report.keys).not.toContain(toClaudeDesktopName(hidden));
  expect(report.keys).toContain("workspace.info");
});

describe("Workspace tool inventory before enabling aliases", () => {
  test("building the inventory leaves the caller's registry unchanged", () => {
    const current = sharedCommandRegistry.getAllCommands();
    expect(current).toHaveLength(previous.length);
    for (const [index, command] of previous.entries()) {
      expect(current[index]).toBe(command);
    }
  });

  test("forced discovery modes keep four keys on one object without invoking the operation", () => {
    const oldName = "session.list";
    const newName = "workspace.list";
    expect(report.listings).toHaveLength(8);
    for (const [mode, client, listing, advertised] of [
      ["underscore", "codex", oldName, "session_list"],
      ["underscore", "codex", newName, "workspace_list"],
      ["dotted", "test-client", oldName, oldName],
      ["dotted", "test-client", newName, newName],
      ["auto", "claude-desktop", oldName, "session_list"],
      ["auto", "claude-desktop", newName, "workspace_list"],
      ["auto", "test-client", oldName, oldName],
      ["auto", "test-client", newName, newName],
    ] as const) {
      const entry = report.listings.find(
        (item) => item.mode === mode && item.client === client && item.listing === listing
      );
      if (!entry) throw new Error(`Missing catalog for ${mode} ${client} ${listing}`);
      expect(entry.target).toBe(listing);
      for (const key of [oldName, "session_list", newName, "workspace_list"]) {
        expect(entry.keys).toContain(key);
      }
      expect(entry.keys).toHaveLength(4);
      expect(entry.advertised).toEqual([advertised]);
      expect(entry.calls).toBe(0);
    }
  });

  test("the shared inventory and MCP differ in both directions", () => {
    const shared = report.commands
      .map((command) => command.id)
      .filter((id) => id.startsWith("session."))
      .sort();
    expect(shared.filter((name) => !canonical.includes(name))).toEqual([hidden]);
    expect(canonical.filter((name) => !shared.includes(name))).toEqual(native);
    expect(canonical).toEqual(Object.keys(advertised).sort());
    expect(new Set([...shared, ...canonical]).size).toBe(54);
  });

  test("local and connector clients advertise the expected keys and requirements once", () => {
    const expected = Object.fromEntries(
      Object.entries(advertised).map(([id, keys]) => [toClaudeDesktopName(id), keys])
    );
    for (const listed of [report.local, report.connector]) {
      expect(listed).toHaveLength(canonical.length);
      expect(listed.map((tool) => toClaudeDesktopName(tool.name)).sort()).toEqual(
        Object.keys(expected).sort()
      );
      for (const tool of listed) {
        const key = toClaudeDesktopName(tool.name);
        const keys = expected[key];
        if (keys === undefined) throw new Error(`Unexpected advertised tool ${key}`);
        expect({ [key]: schemaKeys(tool) }).toEqual({ [key]: keys });
      }
    }
  });

  test("server-injected caller IDs and the CLI output switch stay out of discovery", () => {
    const shared = report.commands;
    const commands = shared.filter((entry) => canonical.includes(entry.id));
    const hiddenKeys = commands.flatMap((command) =>
      Object.entries(command.parameters)
        .filter(([, def]) => def.mcpHidden)
        .map(([key]) => `${command.id}.${key}`)
    );
    expect(hiddenKeys).toContain("session.start.callerActorId");
    expect(hiddenKeys).toContain("session.pr.create.callerActorId");
    for (const command of commands) {
      const keys = Object.entries(command.parameters)
        .filter(([key, def]) => key !== "json" && !def.mcpHidden)
        .map(([key]) => key)
        .sort();
      const visible = report.local.find(
        (tool) => toClaudeDesktopName(tool.name) === toClaudeDesktopName(command.id)
      );
      expect(Object.keys(visible?.inputSchema.properties ?? {}).sort()).toEqual(keys);
    }
  });

  test("collapsing hyphens would merge two different edit operations", () => {
    const groups = new Map<string, string[]>();
    for (const id of canonical) {
      const key = toClaudeDesktopName(id).replaceAll("-", "_");
      groups.set(key, [...(groups.get(key) ?? []), id]);
    }
    expect([...groups.values()].filter((names) => names.length > 1)).toEqual([
      ["session.edit-file", "session.edit_file"],
    ]);
    expect(advertised["session.edit-file"]).not.toEqual(advertised["session.edit_file"]);
  });
});
