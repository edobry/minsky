import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerAllTools } from "../../commands/mcp/start-command";
import { CommandMapper } from "../../mcp/command-mapper";
import { CONNECTOR_CLIENT_NAME } from "../../mcp/connector-caller";
import { createTestServer } from "../../mcp/test-support/create-test-server";
import { toClaudeDesktopName } from "../../mcp/tool-name";
import { sharedCommandRegistry } from "../shared/command-registry";
import { registerAllSharedCommands } from "../shared/commands/index";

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
  "session.generate_prompt":
    "billingRoute instructions! intent model omitOperatingEnvelope reasoningEffort scope scopeNotes targetClient task! type! workerCatalog workerContext workerNewFiles workerTestFiles",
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

type Listed = {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
};

async function list(server: ReturnType<typeof createTestServer>, name: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "1.0.0" });
  try {
    await server.connectTransport(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    return tools;
  } finally {
    await client.close();
  }
}

function schemaKeys(tool: Listed): string {
  const { properties = {}, required = [] } = tool.inputSchema;
  expect(required.every((name) => Object.hasOwn(properties, name))).toBe(true);
  return Object.keys(properties)
    .sort()
    .map((name) => (required.includes(name) ? `${name}!` : name))
    .join(" ");
}

function workspaceTools(tools: Listed[]) {
  return tools.filter(({ name }) => /^session[._]/.test(name));
}

let previous: ReturnType<typeof sharedCommandRegistry.getAllCommands> = [];
let local: Listed[];
let connector: Listed[];
let canonical: string[];

// Like tool-list-texts.test.ts, include modules that register when imported.
// Only tools/list runs. This file never calls a real workspace handler.
beforeAll(async () => {
  previous = sharedCommandRegistry.getAllCommands();
  sharedCommandRegistry.clear();
  await registerAllSharedCommands();
  for (const command of previous) {
    if (!sharedCommandRegistry.getCommand(command.id)) {
      sharedCommandRegistry.registerCommand(command);
    }
  }

  const server = createTestServer({
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/project" },
  });
  try {
    await registerAllTools(new CommandMapper(server));
    const map = server.getTools();
    canonical = [...new Set(map.values())]
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("session."))
      .sort();
    for (const name of canonical) {
      const definition = map.get(name);
      expect(definition).toBeDefined();
      if (!definition) throw new Error(`Missing canonical tool ${name}`);
      expect(map.get(toClaudeDesktopName(name))).toBe(definition);
    }
    expect(map.has(hidden)).toBe(false);
    expect(map.has(toClaudeDesktopName(hidden))).toBe(false);
    expect(map.has("workspace.info")).toBe(true);
    local = await list(server, "claude-code");
    connector = await list(server, CONNECTOR_CLIENT_NAME);
  } finally {
    await server.close();
  }
});

afterAll(() => {
  sharedCommandRegistry.clear();
  for (const command of previous) sharedCommandRegistry.registerCommand(command);
});

describe("Workspace tool inventory before enabling aliases", () => {
  test("the shared inventory and MCP differ in both directions", () => {
    const shared = sharedCommandRegistry
      .getAllCommands()
      .map((command) => command.id)
      .filter((id) => id.startsWith("session."))
      .sort();
    expect(shared.filter((name) => !canonical.includes(name))).toEqual([hidden]);
    expect(canonical.filter((name) => !shared.includes(name))).toEqual(native);
    expect(canonical).toEqual(Object.keys(advertised).sort());
    expect(new Set([...shared, ...canonical]).size).toBe(53);
  });

  test("local and connector clients advertise the expected keys and requirements once", () => {
    const expected = Object.fromEntries(
      Object.entries(advertised).map(([id, keys]) => [toClaudeDesktopName(id), keys])
    );
    for (const tools of [local, connector]) {
      const listed = workspaceTools(tools);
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
    const shared = sharedCommandRegistry.getAllCommands();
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
      const visible = workspaceTools(local).find(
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
