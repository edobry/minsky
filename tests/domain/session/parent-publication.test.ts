import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { checkWorkerReceipt, textDigest } from "@minsky/domain/session/worker-receipt";
import { createMockFilesystem } from "../../../src/utils/test-utils/filesystem/mock-filesystem";
import {
  buildAgyInput,
  preparedWorker,
} from "../../../src/adapters/shared/commands/session/worker-handoff";
import { expect, test } from "bun:test";
import { extractScopeConstraintsFiles } from "../../../.minsky/hooks/parallel-work-guard";
import {
  generateSubagentPrompt,
  parseScopeFileList,
  SCOPE_CONSTRAINTS_HEADER,
  type GeneratePromptParams,
} from "@minsky/domain/session/prompt-generation";
import { extractMinskySessionIdFromPrompt } from "@minsky/domain/transcripts/spawn-link-writer";

const files = ["src/alpha.ts", "src/beta.ts", "src/check.test.ts"];
const sessionId = "11111111-2222-4333-8444-555555555555";
// The link reader extracts the first directory below the injected workspace root.
const root = `/fixture/workspaces/${sessionId}`;
const base: GeneratePromptParams = {
  type: "implementation",
  taskId: "mt#8675",
  instructions: "Edit the named files. Preserve the rest and report evidence to the parent.",
  scope: parseScopeFileList(files.join(","), root),
  intent: "parent-publishes",
  sessionId,
  sessionDir: root,
  authorPathKind: () => "file",
  workspacePath: root,
  workerTarget: "codex",
  model: "gpt-test",
  harness: "standalone",
  scopedRuleLoader: {
    listRuleFiles: () => [],
    readRuleFile: () => "",
    fileExists: () => false,
  },
  skillLoader: {
    loadAgentSkillNames: () => {
      throw new Error("Loaded an unrelated role");
    },
    loadSkillBody: () => {
      throw new Error("Loaded a publishing skill");
    },
  },
};

test("a pasted example cannot replace the scope seen by the parallel work guard", () => {
  const instructions = `Compare this old example with the current list:\n${SCOPE_CONSTRAINTS_HEADER}\n- /example/other.ts`;
  const { prompt } = generateSubagentPrompt({ ...base, instructions });
  expect(prompt).toContain(instructions);
  expect(extractScopeConstraintsFiles(prompt)).toEqual(files.map((path) => `${root}/${path}`));
});

test("a scripted interruption preserves unrelated work and leaves publication with the parent", () => {
  const dirty = Array.from({ length: 85 }, (_, i) => [`src/parent-${i}.ts`, `draft ${i}`] as const);
  const workspace = new Map<string, string>(dirty);
  const result = generateSubagentPrompt({
    ...base,
    nameSkills: true,
    directions: { home: "mt#1", lines: ["Keep this file private."], more: 2 },
  });
  const delivered = new TextDecoder().decode(new TextEncoder().encode(result.prompt));
  expect(delivered).toBe(result.prompt);
  expect(extractMinskySessionIdFromPrompt(delivered, "/fixture/workspaces")).toBe(sessionId);
  expect(delivered).toContain("Keep this file private.");
  expect(delivered).not.toMatch(/minsky tasks|session_exec|session_commit|session_pr_|handoff\.md/);
  expect(delivered).toMatch(/interruption.*return to the parent/i);
  expect(result.publication?.files).toEqual(files);
  expect(result.publication?.workerTestFiles).toEqual([]);
  const allowed = extractScopeConstraintsFiles(delivered);
  expect(allowed).toEqual(files.map((path) => `${root}/${path}`));

  // Exercise only a simulated worker boundary. The prompt itself cannot confine a real process.
  const edit = (path: string) => {
    if (!allowed.includes(`${root}/${path}`)) throw new Error("Outside this assignment");
    workspace.set(path, "work in progress");
  };
  expect(() => edit("src/parent-0.ts")).toThrow("Outside this assignment");
  edit("src/alpha.ts");
  expect(workspace.size).toBe(86);
  expect(workspace.get("src/alpha.ts")).toBe("work in progress");
  for (const [path, value] of dirty) expect(workspace.get(path)).toBe(value);
  expect(
    generateSubagentPrompt({
      ...base,
      intent: "implementation",
      skillLoader: { loadAgentSkillNames: () => [], loadSkillBody: () => null },
    }).prompt
  ).toContain("session_pr_create");
});

// The ports carry the actual project envelope. No provider, shell or repository is involved.
async function exchange(input: string, receive: (wire: string) => string): Promise<string> {
  const { port1: parent, port2: reader } = new MessageChannel();
  try {
    return await new Promise<string>((resolve, reject) => {
      parent.onmessage = (event) => resolve(event.data);
      reader.onmessage = (event) => {
        try {
          reader.postMessage(receive(event.data));
        } catch (error) {
          reject(error);
        }
      };
      parent.postMessage(input);
    });
  } finally {
    parent.close();
    reader.close();
  }
}

test("a receiver stops mid-assignment and only the parent validates and publishes to a fake", async () => {
  const draft = "src/alpha.ts";
  const initial = Object.fromEntries(
    Array.from({ length: 85 }, (_, i) => [`src/unchanged-${i}.ts`, `edit ${i}`])
  );
  const mockFs = createMockFilesystem({ ...initial, [draft]: "export const partial = false;" });
  const git = new FakeGitService({ mockWorkdir: root });
  const model = "gemini-test-medium";
  const target = {
    model,
    client: "antigravity",
    provider: "google",
    workerContext: "project",
    billingRoute: "subscription",
  } as const;
  const generated = generateSubagentPrompt({ ...base, model, workerTarget: target.client });
  const result = preparedWorker(
    { target, parentClient: "codex", catalogSource: "reported" },
    {
      model,
      type: "implementation",
      intent: "parent-publishes",
      targetClient: target.client,
      workerContext: target.workerContext,
      billingRoute: target.billingRoute,
      instructions: base.instructions,
      scope: files.join(","),
    },
    base.taskId,
    sessionId,
    generated
  );
  const { prepared } = result.handoff;
  const wire = buildAgyInput(result, "project").stdin;
  if (!wire) throw new Error("Missing input for the receiver");
  const attemptId = "partial-edit";
  const actor = { preparationId: prepared.preparationId, attemptId, launchId: "fixture-launch" };
  const calls: string[] = [];
  const response = await exchange(wire, (input) => {
    const event = JSON.parse(input);
    expect(event.event).toBe("user");
    const body: string = event.message.content;
    expect(body).toBe(generated.prompt);
    expect(textDigest(body)).toBe(prepared.promptDigest);
    expect(extractMinskySessionIdFromPrompt(body, "/fixture/workspaces")).toBe(sessionId);
    const allowed = extractScopeConstraintsFiles(body);
    expect(allowed).toEqual(files.map((path) => `${root}/${path}`));
    const read = () => {
      calls.push("session_read_file");
      return mockFs.readFileSync(draft, "utf8");
    };
    const interrupted = new AbortController();
    const change = (path: string, text: string) => {
      interrupted.signal.throwIfAborted();
      if (!allowed.includes(`${root}/${path}`)) throw new Error("Outside assignment");
      calls.push("session_write_file");
      mockFs.writeFileSync(path, text);
    };
    const guide = "Use only the assigned files.";
    const memory = new Map([["fixture", guide]]);
    expect(body).toContain("Read AGENTS.md");
    calls.push("session_read_file");
    expect(createMockFilesystem({ "AGENTS.md": guide }).readFileSync("AGENTS.md", "utf8")).toBe(
      guide
    );
    calls.push("memory_search");
    const ids = [...memory.keys()].filter((key) => key === "fixture");
    expect(ids).toEqual(["fixture"]);
    calls.push("memory_get");
    expect(memory.get(ids.join(""))).toBe(guide);
    expect(read()).toBe("export const partial = false;");
    expect(() => change("src/unchanged-0.ts", "invalid")).toThrow("Outside assignment");
    change(draft, "export const partial = true;");
    interrupted.abort(new Error("Return partial work"));
    expect(() => change("src/beta.ts", "too late")).toThrow("Return partial work");
    return JSON.stringify({ changed: [draft], interrupted: true, pending: files.slice(1) });
  });
  const report = JSON.parse(response);
  expect(report).toEqual({ changed: [draft], interrupted: true, pending: files.slice(1) });
  expect(mockFs.files.has("src/beta.ts")).toBe(false);
  expect(git.commitCalls).toHaveLength(0);
  expect(git.pushedCalls).toHaveLength(0);
  const start = {
    ...actor,
    state: "started",
    model,
    provider: target.provider,
    client: target.client,
    creditsDisabled: true,
    billingRoute: target.billingRoute,
    promptDigest: prepared.promptDigest,
  };
  const answerDigest = textDigest(response);
  const finish = {
    ...actor,
    state: "completed",
    answerDigest,
    normalExit: true,
    streamVerified: true,
    tools: calls,
    files: report.changed.length,
    inheritedContext: false,
    isolated: false,
    hook: "observed",
    instructionsRead: true,
    memorySearch: true,
    memoryGet: true,
    authorEvidence: { files: report.changed, tests: [] },
  };
  const verify = (...events: unknown[]) =>
    checkWorkerReceipt({ prepared, attemptId, events: [start, ...events] });
  expect(verify({ ...finish, normalExit: false })).toMatchObject({
    state: "rejected",
    mayRetry: false,
  });
  expect(verify({ ...finish, tools: [...calls, "session_commit"] }).state).toBe("rejected");
  expect(verify(finish).state).toBe("completed");
  // The parent reconciles the interrupted edit and validates syntax before accepting it.
  const parentFiles = new Map<string, string>();
  for (const [path, value] of Object.entries(initial)) expect(mockFs.files.get(path)).toBe(value);
  expect(mockFs.files.size).toBe(86);
  const content = mockFs.files.get(draft);
  if (content !== "export const partial = true;") throw new Error("Unverified edit");
  expect(new Bun.Transpiler({ loader: "ts" }).transformSync(content)).toContain("true");
  const accepted = verify(finish, { ...actor, state: "accepted", answerDigest });
  if (accepted.state !== "accepted") throw new Error("Missing acceptance");
  parentFiles.set(draft, content);
  expect([...parentFiles.keys()]).toEqual(report.changed);
  await git.commit("Complete the reviewed partial edit", root);
  expect(await git.push({ repoPath: root })).toMatchObject({ pushed: true, pushState: "landed" });
  expect(git.commitCalls).toHaveLength(1);
  expect(git.pushedCalls).toHaveLength(1);
});
