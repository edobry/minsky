/**
 * A workspace without the generated rules folder (mt#6329): a file read starts the compile once
 * and says so, and the worker's prompt says the rules could not be listed. Never silence where
 * rules are expected; unchanged silence in a project that has none.
 */
import { describe, expect, test } from "bun:test";
import type { CompileResult } from "../compile/run-checkout-compile";
import {
  SCOPED_RULE_GENERATE_RETRY_MS,
  createMemoryShownStore,
  createScopedRuleDelivery,
  type ScopedRuleDeliveryDeps,
} from "./scoped-rule-delivery";
import {
  SCOPED_RULES_HEADER,
  createScopedRuleLoader,
  renderScopedRulesSection,
  type ScopedRuleLoader,
} from "./scoped-rules";

const WORKSPACE = "/ws/fresh";
const CHAT = "com.anthropic.claude-code:conv:33333333-3333-4333-8333-333333333333";
const WIDGET_FILE = "src/widgets/panel.ts";
const WIDGET_RULE = "widget-layout";
const WIDGET_BODY = "# Widget layout\n\nA made-up rule: keep a panel under forty lines.";
const RULE_TEXT = `---\npaths: ['src/widgets/**']\n---\n${WIDGET_BODY}\n`;
const COMPILE_COMMAND = "bun run src/cli.ts compile";
const NOT_LOADED = "could not be loaded: .claude/rules/ is not in this workspace";
const STARTED = "Minsky has started generating it";

/** A workspace whose rules folder can appear later, as after a compile. */
function workspace(options: { generated?: boolean } = {}) {
  const state = { folderPresent: false, files: [`${WIDGET_RULE}.md`] };
  const loader: ScopedRuleLoader = {
    listRuleFiles: () => (state.folderPresent ? [...state.files] : null),
    readRuleFile: () => RULE_TEXT,
    fileExists: () => false,
    rulesAreGenerated: () => options.generated ?? true,
  };
  return { state, loader };
}

/** A compile whose end the test decides. */
function compileByHand() {
  const calls: string[] = [];
  let end: (result: CompileResult) => void = () => {};
  const generateRules = (sessionDir: string) => {
    calls.push(sessionDir);
    return new Promise<CompileResult>((resolve) => {
      end = resolve;
    });
  };
  return { calls, generateRules, end: (result: CompileResult) => end(result) };
}

function deliveryOf(loader: ScopedRuleLoader, overrides: Partial<ScopedRuleDeliveryDeps> = {}) {
  const clock = { now: 5_000_000 };
  const delivery = createScopedRuleDelivery({
    loader,
    store: createMemoryShownStore(),
    now: () => clock.now,
    disabled: () => false,
    ...overrides,
  });
  const read = () =>
    delivery.deliver({ sessionDir: WORKSPACE, files: [WIDGET_FILE], caller: CHAT, mode: "full" });
  return { read, clock };
}

/** Lets the promise chain behind a finished compile run. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

describe("a rules folder that holds a part of the rules", () => {
  const SECOND_RULE = "widget-naming";
  const PART = [`${WIDGET_RULE}.md`];
  const WHOLE = [`${WIDGET_RULE}.md`, `${SECOND_RULE}.md`];
  const namesOf = (block: ReturnType<ReturnType<typeof deliveryOf>["read"]>) =>
    block?.rules.map((rule) => rule.name);

  test("a read while the compile writes the folder gets the note, not the part written so far", async () => {
    const { state, loader } = workspace();
    const compile = compileByHand();
    const { read } = deliveryOf(loader, { generateRules: compile.generateRules });

    read();
    // The compile has made the folder and written the first of two files.
    state.folderPresent = true;
    state.files = PART;
    const during = read();
    expect(during?.rules).toEqual([]);
    expect(during?.note).toContain(STARTED);

    state.files = WHOLE;
    compile.end({ ok: true, detail: "" });
    await settled();

    // Nothing of the part was kept: the read right after the compile brings both rules.
    expect(namesOf(read())).toEqual([WIDGET_RULE, SECOND_RULE]);
    expect(compile.calls).toHaveLength(1);
  });

  test("a read after a compile that stopped part-way gets the reason, and the rules only after a compile that ended well", async () => {
    const { state, loader } = workspace();
    const compile = compileByHand();
    const { read, clock } = deliveryOf(loader, { generateRules: compile.generateRules });

    read();
    state.folderPresent = true;
    state.files = PART;
    compile.end({ ok: false, detail: "stopped after 60 seconds" });
    await settled();

    const stopped = read();
    expect(stopped?.rules).toEqual([]);
    expect(stopped?.note).toContain("is not in this workspace or is not complete");
    expect(stopped?.note).toContain("Generating it failed: stopped after 60 seconds");
    for (let reads = 0; reads < 20; reads++) expect(read()?.rules).toEqual([]);
    expect(compile.calls).toHaveLength(1);

    clock.now += SCOPED_RULE_GENERATE_RETRY_MS;
    expect(read()?.note).toContain(STARTED);
    expect(compile.calls).toHaveLength(2);
    state.files = WHOLE;
    compile.end({ ok: true, detail: "" });
    await settled();

    expect(namesOf(read())).toEqual([WIDGET_RULE, SECOND_RULE]);
  });

  test("the notes fit a write and a search as well as a read", async () => {
    const { loader } = workspace();
    const compile = compileByHand();
    const { read } = deliveryOf(loader, { generateRules: compile.generateRules });

    const started = read()?.note ?? "";
    compile.end({ ok: false, detail: "exit code 1" });
    await settled();
    const failed = read()?.note ?? "";

    for (const note of [started, failed]) {
      expect(note).toContain("the files of this call");
      expect(note).toContain("If this call already changed a file, check that change");
      expect(note).not.toContain("Read the file again");
    }
  });
});

describe("a file read in a workspace without the generated rules folder", () => {
  test("says the rules could not be loaded, starts one compile, and the next read brings the rule", async () => {
    const { state, loader } = workspace();
    const compile = compileByHand();
    const { read } = deliveryOf(loader, { generateRules: compile.generateRules });

    const first = read();
    expect(first?.rules).toEqual([]);
    expect(first?.note).toContain(NOT_LOADED);
    expect(first?.note).toContain(STARTED);
    expect(first?.note).toContain(COMPILE_COMMAND);
    expect(compile.calls).toEqual([WORKSPACE]);

    // More reads while it runs start nothing more and still say why no rule came.
    expect(read()?.note).toContain(STARTED);
    expect(read()?.note).toContain(STARTED);
    expect(compile.calls).toHaveLength(1);

    state.folderPresent = true;
    compile.end({ ok: true, detail: "" });
    await settled();

    const after = read();
    expect(after?.rules.map((rule) => rule.name)).toEqual([WIDGET_RULE]);
    expect(after?.rules[0]?.content).toBe(WIDGET_BODY);
    expect(compile.calls).toHaveLength(1);
  });

  test("a failed compile is said with its reason and is not started again on every read", async () => {
    const { loader } = workspace();
    const compile = compileByHand();
    const { read, clock } = deliveryOf(loader, { generateRules: compile.generateRules });

    read();
    compile.end({ ok: false, detail: "exit code 1\nrule made-up: no closing bracket" });
    await settled();

    const failed = read();
    expect(failed?.rules).toEqual([]);
    expect(failed?.note).toContain(NOT_LOADED);
    expect(failed?.note).toContain("Generating it failed: exit code 1");
    expect(failed?.note).toContain("no closing bracket");
    expect(failed?.note).toContain(`Run in the workspace: ${COMPILE_COMMAND}`);
    for (let reads = 0; reads < 20; reads++) read();
    expect(compile.calls).toHaveLength(1);

    clock.now += SCOPED_RULE_GENERATE_RETRY_MS;
    expect(read()?.note).toContain(STARTED);
    expect(compile.calls).toHaveLength(2);
  });

  test("a failed attempt is not remembered as 'no rules': a folder made by hand is read at once", async () => {
    const { state, loader } = workspace();
    const compile = compileByHand();
    const { read } = deliveryOf(loader, { generateRules: compile.generateRules });

    read();
    compile.end({ ok: false, detail: "stopped after 60 seconds" });
    await settled();
    expect(read()?.rules).toEqual([]);

    state.folderPresent = true;
    expect(read()?.rules.map((rule) => rule.name)).toEqual([WIDGET_RULE]);
    expect(compile.calls).toHaveLength(1);
  });

  test("a compile that ends well and leaves no folder is a failure, not a compile per read", async () => {
    const { loader } = workspace();
    const compile = compileByHand();
    const { read } = deliveryOf(loader, { generateRules: compile.generateRules });

    read();
    compile.end({
      ok: true,
      detail: "",
      skipped: [{ kind: "rule", name: "made-up", reason: "cannot be parsed" }],
    });
    await settled();

    const note = read()?.note ?? "";
    expect(note).toContain("ended without an error and .claude/rules/ is still not there");
    expect(note).toContain("rule made-up: cannot be parsed");
    for (let reads = 0; reads < 20; reads++) read();
    expect(compile.calls).toHaveLength(1);
  });

  test("a compile that cannot be started is said, and the read does not throw", async () => {
    const { loader } = workspace();
    let calls = 0;
    const { read } = deliveryOf(loader, {
      generateRules: () => {
        calls++;
        throw new Error("spawn bun ENOENT");
      },
    });

    expect(read()?.note).toContain("Generating it failed: spawn bun ENOENT");
    expect(read()?.note).toContain("Generating it failed: spawn bun ENOENT");
    expect(calls).toBe(1);
  });

  test("a project whose rules folder is not generated gets nothing, and no compile", () => {
    const { loader } = workspace({ generated: false });
    const compile = compileByHand();
    const { read } = deliveryOf(loader, { generateRules: compile.generateRules });

    expect(read()).toBeNull();
    expect(compile.calls).toEqual([]);
  });

  test("without a way to generate, and while delivery is switched off, nothing is said or started", () => {
    const { loader } = workspace();
    expect(deliveryOf(loader).read()).toBeNull();

    const compile = compileByHand();
    const off = deliveryOf(loader, {
      generateRules: compile.generateRules,
      disabled: () => true,
    });
    expect(off.read()).toBeNull();
    expect(compile.calls).toEqual([]);
  });
});

describe("the worker's prompt in a workspace without the generated rules folder", () => {
  test("says the rules could not be listed and what to run", () => {
    const { loader } = workspace();
    const section = renderScopedRulesSection(WORKSPACE, [WIDGET_FILE], false, loader);

    expect(section).toContain(SCOPED_RULES_HEADER);
    expect(section).toContain("could not be listed: `.claude/rules/` is not in this workspace");
    expect(section).toContain(`Run \`${COMPILE_COMMAND}\``);
    expect(section).toContain("before editing it");
    expect(renderScopedRulesSection(WORKSPACE, undefined, true, loader)).toContain(
      "before reviewing it"
    );
  });

  test("stays empty for a project whose rules folder is not generated", () => {
    const { loader } = workspace({ generated: false });
    expect(renderScopedRulesSection(WORKSPACE, [WIDGET_FILE], false, loader)).toBe("");

    const { rulesAreGenerated: _unused, ...plain } = loader;
    expect(renderScopedRulesSection(WORKSPACE, [WIDGET_FILE], false, plain)).toBe("");
  });
});

describe("whether an absent rules folder would be generated", () => {
  const fsWith = (paths: string[]) => ({
    existsSync: (path: string) => paths.includes(path),
    readdirSync: () => [],
    readTextFileSync: () => "",
  });
  const sources = `${WORKSPACE}/.minsky/rules`;

  test("only with rule sources in a checkout that has the compile command", () => {
    const inCheckout = () => true;
    expect(
      createScopedRuleLoader(fsWith([sources]), inCheckout).rulesAreGenerated?.(WORKSPACE)
    ).toBe(true);
    expect(createScopedRuleLoader(fsWith([]), inCheckout).rulesAreGenerated?.(WORKSPACE)).toBe(
      false
    );
    expect(
      createScopedRuleLoader(fsWith([sources]), () => false).rulesAreGenerated?.(WORKSPACE)
    ).toBe(false);
    expect(createScopedRuleLoader(fsWith([sources])).rulesAreGenerated?.(WORKSPACE)).toBe(false);
  });
});
