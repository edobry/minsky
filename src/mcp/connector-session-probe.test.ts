import { describe, expect, test } from "bun:test";
import {
  CONNECTOR_CLIENT_NAME,
  MAX_FAILURES,
  MAX_VALUES,
  SESSION_META_KEY,
  createConnectorSessionProbe,
  describeShape,
  matchLocalIds,
  observeConnectorCall,
  readLocalIds,
  type ConnectorSessionDetail,
  type LocalIds,
  type ProbeFs,
} from "./connector-session-probe";

const CONVERSATION = "11111111-2222-4333-8444-555555555555";
const LOCAL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function idsOf(partial: Partial<Record<keyof LocalIds, string[]>> = {}): LocalIds {
  return {
    conversation: new Set(partial.conversation ?? []),
    "desktop-local": new Set(partial["desktop-local"] ?? []),
    bridge: new Set(partial.bridge ?? []),
  };
}

function probeWith(ids: LocalIds) {
  const lines: ConnectorSessionDetail[] = [];
  const observe = createConnectorSessionProbe({
    readIds: async () => ids,
    emit: (detail) => lines.push(detail),
  });
  return { lines, observe };
}

const call = (value: unknown, clientName = CONNECTOR_CLIENT_NAME) => ({
  clientName,
  tool: "debug_echo",
  meta: { [SESSION_META_KEY]: value },
});

describe("connector session probe", () => {
  test("reports a match on a conversation without logging the value", async () => {
    const { lines, observe } = probeWith(idsOf({ conversation: [CONVERSATION] }));

    await observe(call(CONVERSATION));

    expect(lines).toHaveLength(1);
    expect(lines[0]?.matched).toEqual([{ field: "", kind: "conversation", exact: true }]);
    expect(lines[0]?.shape).toEqual({ type: "string", length: 36, format: "uuid" });
    expect(lines[0]?.scanned.conversation).toBe(1);
    expect(JSON.stringify(lines[0])).not.toContain(CONVERSATION);
  });

  test("reports field names and kinds of an object and matches on a field", async () => {
    const { lines, observe } = probeWith(idsOf({ "desktop-local": [`local_${LOCAL}`] }));

    await observe(call({ id: `local_${LOCAL}`, turn: 3 }));

    expect(lines[0]?.shape).toEqual({
      type: "object",
      fields: {
        id: { type: "string", length: 42, prefix: "local_", format: "uuid" },
        turn: { type: "number" },
      },
    });
    expect(lines[0]?.matched).toEqual([{ field: "id", kind: "desktop-local", exact: true }]);
    expect(JSON.stringify(lines[0])).not.toContain(LOCAL);
  });

  test("logs nothing for another client or a call without the key", async () => {
    const { lines, observe } = probeWith(idsOf());

    await observe(call(CONVERSATION, "claude-code"));
    await observe({ clientName: CONNECTOR_CLIENT_NAME, tool: "debug_echo", meta: {} });
    await observe({ clientName: CONNECTOR_CLIENT_NAME, tool: "debug_echo", meta: undefined });

    expect(lines).toHaveLength(0);
  });

  test("takes the client name, metadata and tool from the handler's arguments", async () => {
    const { lines, observe } = probeWith(idsOf());
    const pending: Array<Promise<void>> = [];

    observeConnectorCall(
      { getClientVersion: () => ({ name: CONNECTOR_CLIENT_NAME }) },
      { mcpReq: { _meta: { [SESSION_META_KEY]: "value-from-ctx" } } },
      "tasks_get",
      (input) => {
        const done = observe(input);
        pending.push(done);
        return done;
      }
    );
    await Promise.all(pending);

    expect(lines.map((line) => line.tool)).toEqual(["tasks_get"]);
  });

  test("logs one line for each distinct value", async () => {
    const { lines, observe } = probeWith(idsOf());

    await observe(call("first-value"));
    await observe(call("first-value"));
    await observe(call("second-value"));

    expect(lines).toHaveLength(2);
    expect(lines[0]?.digest).not.toBe(lines[1]?.digest);
    expect(lines[0]?.matched).toEqual([]);
  });

  test("does not reject when the local ids cannot be read", async () => {
    const lines: ConnectorSessionDetail[] = [];
    const observe = createConnectorSessionProbe({
      readIds: async () => {
        throw new Error("permission denied");
      },
      emit: (detail) => lines.push(detail),
    });

    await expect(observe(call(CONVERSATION))).resolves.toBeUndefined();
    expect(lines).toHaveLength(0);
  });

  test("tries a value again after a failed read, and stops after repeated failures", async () => {
    const lines: ConnectorSessionDetail[] = [];
    let reads = 0;
    const observe = createConnectorSessionProbe({
      readIds: async () => {
        reads += 1;
        if (reads === 1) throw new Error("busy");
        return idsOf({ conversation: [CONVERSATION] });
      },
      emit: (detail) => lines.push(detail),
    });

    await observe(call(CONVERSATION));
    await observe(call(CONVERSATION));
    await observe(call(CONVERSATION));

    expect(reads).toBe(2);
    expect(lines).toHaveLength(1);

    let failing = 0;
    const broken = createConnectorSessionProbe({
      readIds: async () => {
        failing += 1;
        throw new Error("denied");
      },
    });
    for (let index = 0; index <= MAX_FAILURES; index++) await broken(call(`value-${index}`));

    expect(failing).toBe(MAX_FAILURES);
  });

  test("stops reading once enough distinct values were reported", async () => {
    let reads = 0;
    const observe = createConnectorSessionProbe({
      readIds: async () => {
        reads += 1;
        return idsOf();
      },
      emit: () => {},
    });

    for (let index = 0; index <= MAX_VALUES; index++) await observe(call(`value-${index}`));

    expect(reads).toBe(MAX_VALUES);
  });

  test("shows the shape of array items and names the one that matched", () => {
    const ids = idsOf({ conversation: [CONVERSATION] });

    expect(describeShape([CONVERSATION]).items).toEqual([
      { type: "string", length: 36, format: "uuid" },
    ]);
    expect(matchLocalIds({ ids: [CONVERSATION] }, ids)).toEqual([
      { field: "ids[0]", kind: "conversation", exact: true },
    ]);
  });

  test("withholds field names that look like ids", () => {
    const shape = describeShape({ [CONVERSATION]: true });

    expect(Object.keys(shape.fields ?? {})).toEqual(["withheld-0"]);
  });

  test("marks a match that needed a prefix change", () => {
    const ids = idsOf({ "desktop-local": [`local_${LOCAL}`] });

    expect(matchLocalIds(LOCAL, ids)).toEqual([{ field: "", kind: "desktop-local", exact: false }]);
  });

  test("reads ids from transcripts and desktop records, skipping a broken record", async () => {
    const dirs: Record<string, string[]> = {
      "/h/.claude/projects": ["p"],
      "/h/.claude/projects/p": [`${CONVERSATION}.jsonl`, "notes.txt"],
      "/h/Library/Application Support/Claude/claude-code-sessions": ["account"],
      "/h/Library/Application Support/Claude/claude-code-sessions/account": ["org"],
      "/h/Library/Application Support/Claude/claude-code-sessions/account/org": [
        `local_${LOCAL}.json`,
        "local_broken.json",
      ],
    };
    const fs: ProbeFs = {
      readdir: async (path) => dirs[path] ?? [],
      readFile: async (path) =>
        path.endsWith("local_broken.json")
          ? "{"
          : JSON.stringify({ cliSessionId: "cli-id", bridgeSessionIds: ["session_abc"] }),
    };

    const ids = await readLocalIds("/h", fs);

    expect([...ids.conversation].sort()).toEqual([CONVERSATION, "cli-id"]);
    expect([...ids["desktop-local"]].sort()).toEqual([`local_${LOCAL}`, "local_broken"]);
    expect([...ids.bridge]).toEqual(["session_abc"]);
  });
});
