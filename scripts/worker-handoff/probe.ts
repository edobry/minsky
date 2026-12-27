import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Readable, Writable } from "node:stream";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { MemoryRecord } from "@minsky/domain/memory/types";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import type { WorkerClient } from "@minsky/domain/session/worker-preparation";
import { createSharedCommandRegistry } from "../../src/adapters/shared/command-registry";
import { registerMemoryCommands } from "../../src/adapters/shared/commands/memory";
import { privateHomeEnvironment } from "../../src/utils/test-utils/private-home";
import { decodeAgyInput, type FixtureInput, type FixtureChannel } from "./agy-fixture";

/** Only accepts the offline fixture's public examples. Validate before making any
 * arguments process-visible. The child reports a digest, never the received text. */
export async function probeAgyTransport(input: FixtureInput, channel: FixtureChannel) {
  const prompt = decodeAgyInput(input, channel);
  const folder = mkdtempSync(join(tmpdir(), "handoff-input-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "agy-fixture.ts"),
        channel,
        ...input.args,
      ],
      {
        cwd: folder,
        env: privateHomeEnvironment(folder),
        stdin: input.stdin === undefined ? "ignore" : Buffer.from(input.stdin),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      }
    );
    const [exit, digest, errors] = await Promise.all([
      child.exited,
      Bun.readableStreamToText(child.stdout),
      Bun.readableStreamToBytes(child.stderr),
    ]);
    if (
      exit !== 0 ||
      errors.length ||
      digest !== textDigest(prompt) ||
      readdirSync(folder).length
    ) {
      throw new Error("Offline agy transport failed");
    }
    return digest;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function memoryFixture(queryName: string) {
  const record: MemoryRecord = {
    id: crypto.randomUUID(),
    type: "user",
    scope: "user",
    name: queryName,
    description: "Example inputs",
    content: "13,27",
    projectId: null,
    tags: [],
    sourceAgentId: null,
    sourceSessionId: null,
    confidence: null,
    supersededBy: null,
    metadata: null,
    associations: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: null,
    accessCount: 0,
  };
  const forbidden = (): never => {
    throw new Error("Unexpected memory action");
  };
  const registry = createSharedCommandRegistry();
  registerMemoryCommands(registry, {
    memoryService: {
      search: async (query) => ({
        results: query === record.name ? [{ record, score: 1 }] : [],
        backend: "embeddings",
        degraded: false,
      }),
      getWithStaleness: async (id) => (id === record.id ? { record } : null),
      get: forbidden,
      getWithoutAccessTracking: forbidden,
      list: forbidden,
      create: forbidden,
      update: forbidden,
      delete: forbidden,
      similar: forbidden,
      supersede: forbidden,
      lineage: forbidden,
    },
  });
  const search = registry.getCommand("memory.search");
  const get = registry.getCommand("memory.get");
  if (!search || !get) throw new Error("Missing memory command");
  return { search, get, record };
}

// A new record, name and MCP endpoint per child. This server has no live services.
function memoryServer(queryName: string) {
  const { search, get, record } = memoryFixture(queryName);
  const server = new Server(
    { name: "handoff-fixture", version: "1" },
    { capabilities: { tools: {} } }
  );
  const trace = { tools: [] as string[], memorySearch: false, memoryGet: false, denied: false };
  server.setRequestHandler("tools/list", async () => ({
    tools: (
      [
        ["memory_search", "query"],
        ["memory_get", "id"],
      ] as const
    ).map(([name, field]) => ({
      name,
      description: "Fixture read",
      inputSchema: {
        type: "object" as const,
        properties: { [field]: { type: "string" } },
        required: [field],
      },
    })),
  }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    trace.tools.push(params.name);
    const text = (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
    });
    if (
      params.name === "memory_search" &&
      params.arguments?.query === queryName &&
      trace.tools.length === 1
    ) {
      const found = await search.execute({ query: queryName }, {});
      trace.memorySearch = true;
      return text(found);
    }
    if (
      params.name === "memory_get" &&
      trace.memorySearch &&
      params.arguments?.id === record.id &&
      trace.tools.length === 2
    ) {
      const opened = await get.execute({ id: record.id }, {});
      trace.memoryGet = true;
      return text(opened);
    }
    trace.denied = true;
    return { ...text("Outside the fixture"), isError: true };
  });
  return { server, trace };
}

const promptDigest = z.string().length(64);
const resultSchema = z.union([
  z.object({ promptDigest, reply: z.string() }).strict(),
  z.object({ promptDigest, denied: z.literal(true) }).strict(),
]);

/** Runs a fixed script, never a model or an arbitrary command. This tests the tool
 * boundary, not OS confinement or the presence of a provider's automatic hooks. */
export async function probeChild(
  client: WorkerClient,
  prompt: string,
  mode: "project" | "restricted" | "try-denied" | "wrong-id" = "project"
) {
  const source = client === "claude-code" ? "CLAUDE.md" : "AGENTS.md";
  const lookup = `Pair-${crypto.randomUUID()}`;
  const restricted = mode === "restricted";
  const { server, trace } = memoryServer(lookup);
  const folder = mkdtempSync(join(tmpdir(), "handoff-child-"));
  try {
    if (!restricted) writeFileSync(join(folder, source), lookup, { mode: 0o400 });
    const packets: unknown[] = [];
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "child.ts"),
        ...(restricted ? [] : [client, mode]),
      ],
      {
        cwd: folder,
        env: privateHomeEnvironment(folder),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
        ipc(message) {
          packets.push(message);
        },
      }
    );
    const errors = Bun.readableStreamToBytes(child.stderr);
    try {
      const unexpected = restricted ? Bun.readableStreamToBytes(child.stdout) : undefined;
      if (!restricted) {
        const stdin = new Writable({
          write(chunk, _encoding, done) {
            child.stdin.write(chunk);
            Promise.resolve(child.stdin.flush()).then(() => done(), done);
          },
        });
        // The SDK scans Buffer chunks for newlines. Object mode keeps Bun's Uint8Array
        // chunks as objects, so the first initialize request would never be parsed.
        const stdout = Readable.from(child.stdout, { objectMode: false });
        await server.connect(new StdioServerTransport(stdout, stdin));
      }
      child.send(prompt);
      const [exitCode, stderr, extra] = await Promise.all([child.exited, errors, unexpected]);
      if (exitCode !== 0 || stderr.length || extra?.length || packets.length !== 1) {
        throw new Error(
          `Child fixture failed (exit ${exitCode}, stderr bytes ${stderr.length}, packets ${packets.length})`
        );
      }
      const answer = resultSchema.parse(packets[0]);
      if (answer.promptDigest !== textDigest(prompt))
        throw new Error("Different assignment received");
      if (
        (mode === "try-denied" || mode === "wrong-id") !== trace.denied ||
        "denied" in answer !== trace.denied
      ) {
        throw new Error("Unexpected tool access");
      }
      const entries = readdirSync(folder);
      const clean = restricted
        ? entries.length === 0
        : entries.length === 1 &&
          entries[0] === source &&
          readFileSync(join(folder, source), "utf8") === lookup;
      if (!clean) throw new Error("Fixture files changed");
      return {
        ...trace,
        pid: child.pid,
        promptDigest: answer.promptDigest,
        reply: "reply" in answer ? answer.reply : undefined,
        instructionsRead: trace.memorySearch,
        files: 0,
        hook: restricted ? ("absent" as const) : ("unknown" as const),
      };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    }
  } finally {
    try {
      await server.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
