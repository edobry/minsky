import { describe, it, expect } from "bun:test";
import { RuleService, type RuleServiceFs } from "./rule-service";

const WORKSPACE_PATH = "/workspace";
const MINSKY_RULES_DIR = `${WORKSPACE_PATH}/.minsky/rules`;
const CURSOR_RULES_DIR = `${WORKSPACE_PATH}/.cursor/rules`;
const GENERIC_RULES_DIR = `${WORKSPACE_PATH}/.ai/rules`;
const REPLACEMENT = "Replacement content";

interface InMemoryRuleFs {
  files: Record<string, string>;
  mkdirCalls: Array<{ path: string; options?: { recursive?: boolean } }>;
  fsPromises: RuleServiceFs;
  existsSyncFn: (filePath: string) => boolean;
}

function createInMemoryRuleFs(initialFiles: Record<string, string> = {}): InMemoryRuleFs {
  const files: Record<string, string> = { ...initialFiles };
  const mkdirCalls: Array<{ path: string; options?: { recursive?: boolean } }> = [];

  const fsPromises: RuleServiceFs = {
    async readdir(dirPath: string): Promise<string[]> {
      const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
      const entries = Object.keys(files)
        .filter((file) => file.startsWith(prefix) && !file.slice(prefix.length).includes("/"))
        .map((file) => file.slice(prefix.length));
      if (entries.length === 0) {
        throw Object.assign(new Error(`ENOENT: no such directory: ${dirPath}`), {
          code: "ENOENT",
        });
      }
      return entries;
    },
    async access(filePath: string): Promise<void> {
      if (!(filePath in files)) {
        throw Object.assign(new Error(`ENOENT: no such file: ${filePath}`), {
          code: "ENOENT",
        });
      }
    },
    async readFile(filePath: string, _encoding: BufferEncoding): Promise<string> {
      const content = files[filePath];
      if (content === undefined) {
        throw Object.assign(new Error(`ENOENT: no such file: ${filePath}`), {
          code: "ENOENT",
        });
      }
      return content;
    },
    async mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined> {
      mkdirCalls.push({ path: dirPath, options });
      return undefined;
    },
    async writeFile(filePath: string, data: string | Buffer): Promise<void> {
      files[filePath] = typeof data === "string" ? data : data.toString("utf-8");
    },
  };

  return {
    files,
    mkdirCalls,
    fsPromises,
    existsSyncFn: (filePath: string) => filePath in files,
  };
}

describe("RuleService.listRules() — tag filtering", () => {
  it("returns only rules with the requested tag within a single format", async () => {
    const memFs = createInMemoryRuleFs({
      [`${CURSOR_RULES_DIR}/alpha.mdc`]: `---
name: Alpha
description: Alpha rule
alwaysApply: false
tags:
  - testing
  - style
---
Alpha body
`,
      [`${CURSOR_RULES_DIR}/beta.mdc`]: `---
name: Beta
description: Beta rule
alwaysApply: false
tags:
  - security
---
Beta body
`,
      [`${CURSOR_RULES_DIR}/gamma.mdc`]: `---
name: Gamma
description: Untagged rule
alwaysApply: false
---
Gamma body
`,
    });

    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    const rules = await service.listRules({ format: "cursor", tag: "testing" });

    expect(rules).toEqual([
      {
        id: "alpha",
        name: "Alpha",
        description: "Alpha rule",
        globs: undefined,
        alwaysApply: false,
        tags: ["testing", "style"],
        plane: undefined,
        tier: undefined,
        minimumRung: undefined,
        content: "Alpha body",
        format: "cursor",
        path: `${CURSOR_RULES_DIR}/alpha.mdc`,
      },
    ]);
  });

  it("returns only rules with the requested tag across all formats", async () => {
    const memFs = createInMemoryRuleFs({
      [`${MINSKY_RULES_DIR}/minsky-match.mdc`]: `---
name: Minsky Match
tags:
  - security
---
Minsky match body
`,
      [`${MINSKY_RULES_DIR}/minsky-other.mdc`]: `---
name: Minsky Other
tags:
  - style
---
Minsky other body
`,
      [`${CURSOR_RULES_DIR}/cursor-match.mdc`]: `---
name: Cursor Match
tags:
  - security
  - review
---
Cursor match body
`,
      [`${CURSOR_RULES_DIR}/cursor-untagged.mdc`]: `---
name: Cursor Untagged
---
Cursor untagged body
`,
      [`${GENERIC_RULES_DIR}/generic-match.mdc`]: `---
name: Generic Match
tags:
  - security
---
Generic match body
`,
    });

    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    const rules = await service.listRules({ tag: "security" });

    expect(
      rules.map((r) => ({
        id: r.id,
        format: r.format,
        tags: r.tags,
        content: r.content,
      }))
    ).toEqual([
      {
        id: "minsky-match",
        format: "minsky",
        tags: ["security"],
        content: "Minsky match body",
      },
      {
        id: "cursor-match",
        format: "cursor",
        tags: ["security", "review"],
        content: "Cursor match body",
      },
      {
        id: "generic-match",
        format: "generic",
        tags: ["security"],
        content: "Generic match body",
      },
    ]);
  });
});

describe("RuleService.createRule()", () => {
  it("writes the rule file with YAML frontmatter and body content", async () => {
    const memFs = createInMemoryRuleFs();
    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    const created = await service.createRule("new-rule", "# New Rule\nFollow this rule.", {
      name: "New Rule",
      description: "Test rule",
      globs: ["src/**/*.ts"],
      alwaysApply: false,
      tags: ["testing"],
    });

    const expectedPath = `${MINSKY_RULES_DIR}/new-rule.mdc`;
    expect(memFs.mkdirCalls).toEqual([{ path: MINSKY_RULES_DIR, options: { recursive: true } }]);
    expect(memFs.files[expectedPath]).toBe(`---
name: New Rule
description: Test rule
globs:
  - src/**/*.ts
alwaysApply: false
tags:
  - testing
---
# New Rule
Follow this rule.`);
    expect(created).toEqual({
      id: "new-rule",
      name: "New Rule",
      description: "Test rule",
      globs: ["src/**/*.ts"],
      alwaysApply: false,
      tags: ["testing"],
      content: "# New Rule\nFollow this rule.",
      format: "minsky",
      path: expectedPath,
    });
  });

  it("refuses to overwrite an existing rule when overwrite is not set", async () => {
    const existingPath = `${MINSKY_RULES_DIR}/existing.mdc`;
    const originalFile = `---
name: Original
---
Original content
`;
    const memFs = createInMemoryRuleFs({ [existingPath]: originalFile });
    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    await expect(
      service.createRule("existing", REPLACEMENT, { name: "Replacement" })
    ).rejects.toThrow("Rule already exists: existing. Use --overwrite to replace it.");

    expect(memFs.files[existingPath]).toBe(originalFile);
  });

  it("overwrites an existing rule when overwrite is true", async () => {
    const existingPath = `${MINSKY_RULES_DIR}/existing.mdc`;
    const originalFile = `---
name: Original
---
Original content
`;
    const memFs = createInMemoryRuleFs({ [existingPath]: originalFile });
    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    const overwritten = await service.createRule(
      "existing",
      REPLACEMENT,
      { name: "Replacement", tags: ["updated"] },
      { overwrite: true }
    );

    expect(memFs.files[existingPath]).toBe(`---
name: Replacement
tags:
  - updated
---
${REPLACEMENT}`);
    expect(overwritten).toEqual({
      id: "existing",
      name: "Replacement",
      tags: ["updated"],
      content: REPLACEMENT,
      format: "minsky",
      path: existingPath,
    });
  });
});

describe("RuleService.updateRule()", () => {
  const editablePath = `${MINSKY_RULES_DIR}/editable.mdc`;
  const initialEditableFile = `---
name: Editable Rule
description: Initial description
globs:
  - src/**/*.ts
alwaysApply: false
tags:
  - initial
---
Initial body`;

  it("updates only content when given content and preserves existing metadata", async () => {
    const memFs = createInMemoryRuleFs({ [editablePath]: initialEditableFile });
    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    const updated = await service.updateRule("editable", { content: "Updated body" });

    expect(updated).toEqual({
      id: "editable",
      name: "Editable Rule",
      description: "Initial description",
      globs: ["src/**/*.ts"],
      alwaysApply: false,
      tags: ["initial"],
      plane: undefined,
      tier: undefined,
      minimumRung: undefined,
      content: "Updated body",
      format: "minsky",
      path: editablePath,
    });
    expect(memFs.files[editablePath]).toBe(`---
name: Editable Rule
description: Initial description
globs:
  - src/**/*.ts
alwaysApply: false
tags:
  - initial
---
Updated body`);
  });

  it("updates only supplied metadata fields and preserves content and other metadata", async () => {
    const memFs = createInMemoryRuleFs({ [editablePath]: initialEditableFile });
    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    const updated = await service.updateRule("editable", {
      meta: { description: "Changed description" },
    });

    expect(updated).toEqual({
      id: "editable",
      name: "Editable Rule",
      description: "Changed description",
      globs: ["src/**/*.ts"],
      alwaysApply: false,
      tags: ["initial"],
      plane: undefined,
      tier: undefined,
      minimumRung: undefined,
      content: "Initial body",
      format: "minsky",
      path: editablePath,
    });
    expect(memFs.files[editablePath]).toBe(`---
name: Editable Rule
description: Changed description
globs:
  - src/**/*.ts
alwaysApply: false
tags:
  - initial
---
Initial body`);
  });

  it("refuses to update a rule that does not exist", async () => {
    const memFs = createInMemoryRuleFs();
    const service = new RuleService(WORKSPACE_PATH, {
      fsPromises: memFs.fsPromises,
      existsSyncFn: memFs.existsSyncFn,
    });

    await expect(service.updateRule("missing-rule", { content: "New body" })).rejects.toThrow(
      "Rule not found: missing-rule"
    );
    expect(Object.keys(memFs.files)).toEqual([]);
  });
});
