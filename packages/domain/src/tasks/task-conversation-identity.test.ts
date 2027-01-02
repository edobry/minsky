import { describe, expect, test } from "bun:test";
import { KNOWN_KINDS } from "../agent-identity/kinds";
import { resolveTaskConversation, type TaskConversationSource } from "./task-conversation-identity";

const native = "01920c42-f991-7abe-bbe2-a8f6f349cb27";
const codex = `${KNOWN_KINDS.CODEX}:conv:${native}`;
const claude = `${KNOWN_KINDS.CLAUDE_CODE}:conv:${native}`;
const from =
  (agentId: string, projectId = "project-a"): TaskConversationSource =>
  async () => ({ agentId, projectId });

describe("resolveTaskConversation", () => {
  test("resolves the actor for this request and keeps the address separate from its key", async () => {
    const probes: string[] = [];
    const owner = await resolveTaskConversation("mt#1", async (taskId) => {
      probes.push(taskId);
      return { projectId: "project-a", agentId: codex };
    });
    expect(probes).toEqual(["mt#1"]);
    expect(owner).toEqual({
      projectId: "project-a",
      harness: "codex",
      agentSessionId: native,
      conversationId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await resolveTaskConversation("mt#2", from(codex))).toEqual(owner);
    expect(
      await resolveTaskConversation("mt#1", from(codex.replace(native, native.toUpperCase())))
    ).toEqual(owner);
  });

  test("keeps case-sensitive Codex names distinct and preserves the native address", async () => {
    const named = (id: string) => resolveTaskConversation("mt#1", from(codex.replace(native, id)));
    const original = await named("Fixture-a");
    const other = await named("fixture-a");
    expect(original).toMatchObject({ harness: "codex", agentSessionId: "Fixture-a" });
    expect(other).toMatchObject({ harness: "codex", agentSessionId: "fixture-a" });
    expect(original?.conversationId).not.toEqual(other?.conversationId);
    expect(await named("Fixture-a")).toEqual(original);
  });

  test("providers, projects and forks cannot share a key by reusing part of an address", async () => {
    const owners = await Promise.all(
      [from(codex), from(claude), from(codex, "project-b"), from(`${codex.slice(0, -1)}8`)].map(
        (source) => resolveTaskConversation("mt#1", source)
      )
    );
    expect(owners.every(Boolean)).toBe(true);
    expect(owners[1]).toMatchObject({ harness: "claude_code", agentSessionId: native });
    expect(new Set(owners.map((o) => o?.conversationId)).size).toBe(4);
  });

  test("no proof never creates an identity and a broken verifier fails the request", async () => {
    expect(await resolveTaskConversation("mt#1")).toBeNull();
    expect(await resolveTaskConversation("mt#1", async () => null)).toBeNull();
    expect(await resolveTaskConversation("mt#1", from(codex, " "))).toBeNull();
    expect(await resolveTaskConversation("mt#1", from(codex, " project-a"))).toBeNull();
    await expect(
      resolveTaskConversation("mt#1", async () => {
        throw new Error("verification unavailable");
      })
    ).rejects.toThrow("verification unavailable");
  });

  test.each([
    "",
    "opaque",
    native,
    codex.replace(":conv:", ":hash:"),
    claude.replace(":conv:", ":proc:"),
    `${codex}/task:worker`,
    `${claude}@${codex}`,
    `${codex} `,
    `${codex}:extra`,
    `unsupported.vendor:conv:${native}`,
    `${KNOWN_KINDS.CLAUDE_DESKTOP}:conv:${native}`,
    `${KNOWN_KINDS.CURSOR}:conv:${native}`,
    `${KNOWN_KINDS.CURSOR}:proc:3e1fa3ccefe11bbf`,
    `ai.xai.grok:conv:${native}`,
    // Codex accepts plain words as IDs. A slash still cannot appear in a native ID.
    codex.replace(native, "malformed/id"),
    codex.replace(native, "agent-a1234567890abcdef"),
    claude.replace(native, "fixture-a"),
  ])("rejects unsupported actor %s", async (actor) => {
    expect(await resolveTaskConversation("mt#1", from(actor))).toBeNull();
  });
});
