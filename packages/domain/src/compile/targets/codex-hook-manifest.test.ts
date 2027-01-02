/* eslint-disable custom/no-real-fs-in-tests -- the first part runs the emitter over the real `.claude/settings.json`; the last part runs the emitted command text through a shell in scratch git repositories, because only git can say which folder it names in a linked worktree. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasGenerationBanner } from "../monolithic-ownership";
import { classifyClaudeMatcher, classifyCodexEvent } from "./codex-hook-contract";
import {
  buildCodexHookManifest,
  claudeHookEntries,
  codexHookCommand,
  NOT_TURNED_ON_REASON,
  type ClaudeHooksBlock,
  type CodexHookManifest,
} from "./codex-hook-manifest";
import {
  CODEX_LEFT_OUT,
  CODEX_REGISTRATIONS,
  CODEX_TURNED_ON,
  type CodexRegistration,
  type LeftOutEntry,
  type TurnedOnEntry,
} from "./codex-hook-policy";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");
const PRE = "PreToolUse";
const EDIT_MATCHER = "Edit|Write";
const HANDED_BACK = "handed-back-work-check";

describe("the local prompt lookup route", () => {
  const bare = "$CLAUDE_PROJECT_DIR/.claude/hooks/dispatch-userpromptsubmit.ts";
  const marked = `${bare} --minsky-claude-entry`;
  function script(command: string, event = "UserPromptSubmit") {
    const [entry] = claudeHookEntries({ [event]: [{ hooks: [{ command, timeout: 250 }] }] });
    if (!entry) throw new Error("Missing hook entry");
    return entry;
  }

  test("only the exact Claude entry loses its private argument when compiling another client", () => {
    expect(script(marked)).toEqual(script(bare));
    expect(script(marked)?.script).toBe("dispatch-userpromptsubmit");
    expect(script(marked, "Stop")).not.toEqual(script(bare, "Stop"));
    expect(script(`${marked} extra`)).not.toEqual(script(bare));
    expect(script(marked.replace("CLAUDE_PROJECT_DIR", "OTHER"))).not.toEqual(script(bare));
    expect(script(marked.replace("userpromptsubmit", "pretooluse"))?.script).not.toBe(
      "dispatch-pretooluse"
    );
  });

  test("the tracked list marks only the prompt dispatcher and leaves generated commands unchanged", () => {
    const { hooks } = JSON.parse(
      readFileSync(join(REPO_ROOT, "./.claude/settings.json"), "utf-8")
    ) as { hooks: ClaudeHooksBlock };
    const matches = Object.entries(hooks).flatMap(([event, groups]) =>
      groups.flatMap((group) =>
        group.hooks
          .filter((hook) => hook.command?.includes("--minsky-claude-entry"))
          .map(({ command }) => ({ event, command }))
      )
    );
    expect(matches).toEqual([{ event: "UserPromptSubmit", command: marked }]);
    const unmarked = structuredClone(hooks);
    for (const group of unmarked.UserPromptSubmit ?? []) {
      for (const hook of group.hooks) {
        if (hook.command === marked) hook.command = bare;
      }
    }
    expect(claudeHookEntries(hooks)).toEqual(claudeHookEntries(unmarked));
    expect(buildCodexHookManifest(hooks)).toEqual(buildCodexHookManifest(unmarked));
  });
});

/** One Claude entry in its own group, as `.claude/settings.json` writes it. */
function group(script: string, matcher?: string, extra: Record<string, unknown> = {}) {
  return {
    ...(matcher === undefined ? {} : { matcher }),
    hooks: [
      { type: "command", command: `$CLAUDE_PROJECT_DIR/.claude/hooks/${script}.ts`, ...extra },
    ],
  };
}

const GUARD: TurnedOnEntry = {
  event: PRE,
  script: "guard",
  claudeMatcher: "Bash",
  timeout: 30,
  statusMessage: "Guarding...",
};
const GUARD_GROUP = group("guard", "Bash", { timeout: 30, statusMessage: "Guarding..." });

function build(
  hooks: ClaudeHooksBlock,
  turnedOn: readonly CodexRegistration[] = [GUARD],
  leftOut: readonly LeftOutEntry[] = []
): CodexHookManifest {
  const result = buildCodexHookManifest(hooks, { turnedOn, leftOut });
  if (result.kind !== "manifest") throw new Error(`no manifest: ${result.reason}`);
  return result;
}

interface CodexGroup {
  matcher?: string;
  hooks: { type: string; command: string; timeout?: number; statusMessage?: string }[];
}
function parse(json: string): { description: string; hooks: Record<string, CodexGroup[]> } {
  return JSON.parse(json);
}

describe("over Claude's real list", () => {
  const settings = JSON.parse(
    readFileSync(join(REPO_ROOT, "./.claude/settings.json"), "utf-8")
  ) as { hooks: ClaudeHooksBlock };
  const real = buildCodexHookManifest(settings.hooks);
  if (real.kind !== "manifest") throw new Error(real.reason);
  const groups = Object.entries(parse(real.json).hooks).flatMap(([event, gs]) =>
    gs.map((g) => ({ event, ...g }))
  );

  test("every entry is in one class, and the emitted ones are exactly the turned-on list", () => {
    // No counts are pinned: the next hook added for Claude must not break a Codex test.
    const total = Object.values(real.counts).reduce((a, b) => a + b, 0);
    expect(total).toBe(claudeHookEntries(settings.hooks).length);
    // Counted in Claude's entries: one of them may be turned on in two steps.
    const claudeEntries = new Set(
      CODEX_TURNED_ON.map((e) => `${e.event} ${e.claudeMatcher ?? "-"} ${e.script}`)
    );
    expect(real.counts.emitted).toBe(claudeEntries.size);
    const narrower = real.withheld.split("## Narrower than Claude")[1]?.split("Not run,")[0];
    expect(narrower).not.toContain("check-task-spec-read");
    expect(groups.map((g) => [g.event, g.hooks[0]?.command])).toEqual(
      CODEX_REGISTRATIONS.map((e) => [e.event, codexHookCommand(e.script)])
    );
  });

  test("the connector follows the earlier 27 pre-tool groups without moving a trusted command", () => {
    const prior = build(settings.hooks, CODEX_TURNED_ON, CODEX_LEFT_OUT);
    const now = parse(real.json).hooks;
    for (const [event, earlier] of Object.entries(parse(prior.json).hooks)) {
      // New entries may follow these. A reordered command invalidates the trust at its position.
      expect(now[event]?.slice(0, earlier.length)).toEqual(earlier);
    }
    const extra = now[PRE]?.[27];
    expect(extra?.hooks[0]?.command).toBe(codexHookCommand("block-github-mcp-pr-writes"));
    expect(extra?.matcher).toContain("mcp__codex_apps__github__convert_pull_request_to_draft");
    expect(real.counts).toEqual(prior.counts);
    // Updating: two more Codex-only registrations follow the connector (mt#7011).
    expect(real.withheld).toContain("3 Codex-only registrations");
    expect(now[PRE]?.[28]?.hooks[0]?.command).toBe(codexHookCommand(HANDED_BACK));
    expect(now.Stop?.at(-1)?.hooks[0]?.command).toBe(codexHookCommand(HANDED_BACK));
  });

  test("the generated notes distinguish selected denials from the rest of the dispatcher", () => {
    // The app focus check joins the six original dispatcher denials.
    expect(real.withheld).toContain("seven reviewed checks");
    expect(real.withheld).toContain("worker identity");
    expect(real.withheld).not.toContain("None of those checks");
    expect(real.withheld).toContain(`${groups.length} registrations`);
    expect(real.withheld).toContain("twelve hexadecimal digits");
    const fixture = build({ [PRE]: [GUARD_GROUP] });
    expect(fixture.withheld).not.toContain("seven reviewed checks");
  });

  test("every emitted entry is classified as firing", () => {
    for (const entry of real.entries.filter((e) => e.class === "emitted")) {
      expect(classifyClaudeMatcher(entry.claudeMatcher)).toBe("fires");
      expect(classifyCodexEvent(entry.event)?.status).toBe("measured");
    }
  });

  test("nothing in the file names a machine or a person's folder", () => {
    expect(real.json).not.toMatch(/\/Users\/|\/home\/|~\/|[A-Za-z]:\\/);
    expect(real.withheld).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\/);
    for (const g of groups) {
      expect(g.hooks).toHaveLength(1);
      expect(g.hooks[0]?.command).toMatch(
        /^"\$\(dirname "\$\(git rev-parse --path-format=absolute --git-common-dir\)"\)\/\.codex\/hooks\/[a-z0-9-]+\.ts"$/
      );
    }
  });

  test("a matcher on file edits names apply_patch as one item of a plain list", () => {
    // The expression `evals/agent/harness_preflight.py` uses in `names()`.
    const onEdits = groups.filter((g) => /(^|\|)(Edit|Write)($|\|)/.test(g.matcher ?? ""));
    expect(onEdits.length).toBeGreaterThan(0);
    for (const g of onEdits) expect(g.matcher).toMatch(/(^|\|)apply_patch($|\|)/);
  });

  test("both files carry the generated mark where the edit guard looks for it", () => {
    expect(hasGenerationBanner(real.json)).toBe(true);
    expect(real.json.split("\n")[1]).toContain("Do not edit directly");
    expect(hasGenerationBanner(real.withheld)).toBe(true);
  });

  test("the same input gives the same bytes, without Claude's comments", () => {
    const again = buildCodexHookManifest(structuredClone(settings.hooks));
    expect(again).toEqual(real);
    expect(real.json).not.toContain("_comment");
    // An unknown top-level field makes Codex drop the whole file.
    expect(Object.keys(parse(real.json))).toEqual(["description", "hooks"]);
  });
});

describe("tools that only Codex has", () => {
  const ask = "request_user_input";
  const notify = "send_message_to_user_async";
  const entry = {
    event: PRE,
    script: "message-check",
    codexTools: [ask, notify],
    timeout: 12,
    statusMessage: "Checking a message...",
  } as const;
  const input = { [PRE]: [GUARD_GROUP] };

  test("adds exactly one command without changing the Claude inventory or trusted groups", () => {
    const before = build(input);
    const after = build(input, [GUARD, entry]);
    const original = parse(before.json).hooks[PRE] ?? [];
    expect(parse(after.json).hooks[PRE]).toEqual([
      ...original,
      {
        matcher: [ask, notify].join("|"),
        hooks: [
          {
            type: "command",
            command: codexHookCommand(entry.script),
            timeout: entry.timeout,
            statusMessage: entry.statusMessage,
          },
        ],
      },
    ]);
    expect(after.entries).toEqual(before.entries);
    expect(after.counts).toEqual(before.counts);
    expect(after.diagnostics).toEqual(before.diagnostics);
    expect(after.withheld).toContain("1 Codex-only registration");
    expect(after.withheld).toContain(notify);
  });

  test("a native matcher cannot satisfy a missing Claude entry or identify a different project", () => {
    const duplicate = { ...GUARD, script: entry.script };
    expect(() => build(input, [GUARD, entry, duplicate])).toThrow(/message-check.*no longer/);
    expect(() => build({ [PRE]: [GUARD_GROUP, GUARD_GROUP] }, [GUARD, entry])).toThrow(
      /found 2 times/
    );
    const unrelated = buildCodexHookManifest(
      { [PRE]: [group(entry.script)] },
      { turnedOn: [GUARD, entry], leftOut: [] }
    );
    expect(unrelated.kind).toBe("none");
  });

  test("keeps later registrations after a Codex-only entry", () => {
    const second = { ...GUARD, script: "second" };
    const manifest = build({ [PRE]: [GUARD_GROUP, group(second.script, "Bash")] }, [
      GUARD,
      entry,
      second,
    ]);
    expect(parse(manifest.json).hooks[PRE]?.map((g) => g.hooks[0]?.command)).toEqual(
      [GUARD, entry, second].map((item) => codexHookCommand(item.script))
    );
  });

  test("rejects catch-alls, expressions, repeats and ambiguous sources", () => {
    for (const tools of [[], [""], ["*"], ["bad|Bash"], ["mcp__.*"], [ask, ask]]) {
      // Malformed runtime input must never turn into an unfiltered hook.
      const malformed = { ...entry, codexTools: tools } as unknown as CodexRegistration;
      expect(() => build(input, [GUARD, malformed])).toThrow(/Codex-only/);
    }
    const mixed = { ...entry, claudeMatcher: "Bash" } as unknown as CodexRegistration;
    expect(() => build(input, [GUARD, mixed])).toThrow(/Codex-only/);
    expect(() => build(input, [GUARD, entry, entry])).toThrow(/Codex-only/);
  });

  test("writes a Stop-only Codex registration after the existing Stop group", () => {
    const stop = {
      event: "Stop" as const,
      script: HANDED_BACK,
      timeout: 15,
      statusMessage: "Checking for work handed back...",
      codexOnly: true as const,
    };
    const stopGroup = {
      hooks: [{ command: "$CLAUDE_PROJECT_DIR/.claude/hooks/typecheck-on-stop.ts", timeout: 60 }],
    };
    const before = build({ Stop: [stopGroup] }, [
      { event: "Stop", script: "typecheck-on-stop", timeout: 60 },
    ]);
    const after = build({ Stop: [stopGroup] }, [
      { event: "Stop", script: "typecheck-on-stop", timeout: 60 },
      stop,
    ]);
    expect(parse(after.json).hooks.Stop).toEqual([
      ...(parse(before.json).hooks.Stop ?? []),
      {
        hooks: [
          {
            type: "command",
            command: codexHookCommand(stop.script),
            timeout: stop.timeout,
            statusMessage: stop.statusMessage,
          },
        ],
      },
    ]);
    expect(after.withheld).toContain(HANDED_BACK);
    expect(after.counts).toEqual(before.counts);
  });
});

describe("classification", () => {
  test("an entry nobody turned on is reported and not emitted", () => {
    const result = build({ [PRE]: [GUARD_GROUP, group("newcomer", "Bash")] });
    expect(result.json).not.toContain("newcomer");
    expect(result.entries.find((e) => e.script === "newcomer")).toMatchObject({
      class: "not-turned-on",
      reason: NOT_TURNED_ON_REASON,
    });
    expect(result.summary).toContain("newcomer");
    expect(result.withheld).toContain("newcomer");
  });

  test("events Codex rejects or the contract does not know yield one diagnostic each", () => {
    const result = build({
      [PRE]: [GUARD_GROUP],
      Notification: [group("notify")],
      MadeUpEvent: [group("invented")],
    });
    expect(Object.keys(parse(result.json).hooks)).toEqual([PRE]);
    expect(result.diagnostics.filter((d) => d.text.includes("Notification"))).toHaveLength(1);
    expect(result.diagnostics.filter((d) => d.text.includes("MadeUpEvent"))).toHaveLength(1);
    expect(result.entries.find((e) => e.script === "notify")?.class).toBe("never");
    expect(result.entries.find((e) => e.script === "invented")?.class).toBe("not-turned-on");
  });

  test("an entry that names only Claude tools cannot run; naming Bash changes that", () => {
    const classOf = (matcher: string) =>
      build({ [PRE]: [GUARD_GROUP, group("other", matcher)] }).entries.find(
        (e) => e.script === "other"
      )?.class;
    expect(classOf("Skill")).toBe("cannot-run");
    expect(classOf("Bash|Skill")).toBe("not-turned-on");
  });

  test("an open question is called one, not a tool Codex lacks", () => {
    const result = build({ [PRE]: [GUARD_GROUP, group("spawning", "Agent")] });
    const entry = result.entries.find((e) => e.script === "spawning");
    expect(entry?.class).toBe("not-turned-on");
    expect(entry?.reason).toContain("not known");
    expect(result.withheld).toMatch(/`spawning` on `Agent`.*not known/);
  });

  test("the second file gives each fact the version it was measured on", () => {
    const { withheld } = build({ [PRE]: [GUARD_GROUP] });
    expect(withheld).toContain("- `SubagentStop`: measured (live, 0.177.4)");
    expect(withheld).toContain("- `PreToolUse`: measured (live, 0.179.0)");
    expect(withheld).toMatch(/- `mcp__<server>__<tool>`: fires \(live, 0\.179\.0\).*asp_workspace/);
    expect(withheld).not.toContain("Checked against");
  });

  test("a left-out entry carries its own reason", () => {
    const leftOut = [
      { event: PRE, script: "skilled", claudeMatcher: "Skill", reason: "WHY", needs: "WHAT" },
    ];
    const result = build({ [PRE]: [GUARD_GROUP, group("skilled", "Skill")] }, [GUARD], leftOut);
    expect(result.counts["left-out"]).toBe(1);
    expect(result.withheld).toContain("WHY");
    expect(result.withheld).toContain("WHAT");
  });
});

describe("a turned-on entry that no longer matches Claude's list", () => {
  const SECOND: TurnedOnEntry = { event: "Stop", script: "second" };

  test("one missing while another is found: the build fails and names it", () => {
    expect(() =>
      buildCodexHookManifest({ [PRE]: [GUARD_GROUP] }, { turnedOn: [GUARD, SECOND], leftOut: [] })
    ).toThrow(/Stop.*second/);
  });

  test("an edited matcher counts as missing", () => {
    expect(() =>
      buildCodexHookManifest(
        { [PRE]: [group("guard", EDIT_MATCHER)], Stop: [group("second")] },
        { turnedOn: [GUARD, SECOND], leftOut: [] }
      )
    ).toThrow(/guard/);
  });

  test("one found twice: the build fails", () => {
    expect(() => build({ [PRE]: [GUARD_GROUP, GUARD_GROUP] })).toThrow(/found 2 times/);
  });

  test("none found: another project, so there is no manifest and one reason", () => {
    const result = buildCodexHookManifest(
      { [PRE]: [group("their-own-hook", "Bash")] },
      { turnedOn: [GUARD, SECOND], leftOut: [] }
    );
    expect(result.kind).toBe("none");
  });
});

describe("fields", () => {
  test("timeout and status text come from the turned-on list; Claude's differing ones are reported", () => {
    const result = build({
      [PRE]: [group("guard", "Bash", { timeout: 99, statusMessage: "Reworded" })],
    });
    expect(parse(result.json).hooks[PRE]?.[0]?.hooks[0]).toEqual({
      type: "command",
      command: codexHookCommand("guard"),
      timeout: 30,
      statusMessage: "Guarding...",
    });
    expect(
      result.diagnostics.some((d) => d.text.includes("timeout") && d.text.includes("99"))
    ).toBe(true);
    expect(result.diagnostics.some((d) => d.text.includes("Reworded"))).toBe(true);
  });

  test("a split registration reports each distinct drift once", () => {
    const claudeMatcher = "Bash|mcp__minsky__tasks_create";
    const key = { ...GUARD, claudeMatcher };
    const hooks = {
      [PRE]: [group("guard", claudeMatcher, { timeout: 99, statusMessage: "Changed" })],
    };
    const split = [
      { ...key, leaveOut: ["Bash"] },
      { ...key, leaveOut: ["mcp__minsky__tasks_create"] },
    ];
    const same = build(hooks, split);
    expect(same.diagnostics.filter((d) => d.kind === "differs-from-claude")).toHaveLength(2);

    // Distinct Codex timeouts must both be visible even for a single Claude key.
    const different = build(
      hooks,
      split.map((part, i) => ({ ...part, timeout: 30 + i }))
    );
    expect(different.diagnostics.filter((d) => d.text.includes("timeout"))).toHaveLength(2);
    expect(different.diagnostics.filter((d) => d.text.includes("Changed"))).toHaveLength(1);
  });

  test("a SessionEnd entry is cut to 3 seconds, and refused unless marked as that fast", () => {
    const hooks = { SessionEnd: [group("closing", undefined, { timeout: 45 })] };
    const entry: TurnedOnEntry = { event: "SessionEnd", script: "closing", timeout: 45 };
    expect(() => build(hooks, [entry])).toThrow(/3 seconds/);
    const marked = build(hooks, [{ ...entry, finishesWithinSessionEndLimit: true }]);
    expect(parse(marked.json).hooks.SessionEnd?.[0]?.hooks[0]?.timeout).toBe(3);
  });

  test("an entry on an event that is not measured cannot be turned on", () => {
    expect(() =>
      build({ Notification: [group("notify")] }, [{ event: "Notification", script: "notify" }])
    ).toThrow(/Notification/);
  });
});

describe("the command, run by a shell", () => {
  let scratch = "";
  let main = "";
  let linked = "";
  // A commit hook runs this suite with GIT_DIR set; the scratch repositories must not see it.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))
  ) as Record<string, string>;

  function run(command: string, args: string[], cwd: string): string {
    const r = Bun.spawnSync([command, ...args], { cwd, env, timeout: 10_000 });
    if (r.exitCode !== 0) throw new Error(`${command} ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  }

  function writeProbe(checkout: string, says: string): void {
    mkdirSync(join(checkout, ".codex", "hooks"), { recursive: true });
    writeFileSync(join(checkout, ".codex", "hooks", "probe.ts"), `#!/bin/sh\necho ${says}\n`, {
      mode: 0o755,
    });
  }

  beforeAll(() => {
    // A space in the path: the command must stay one word.
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "codex hook command ")));
    main = join(scratch, "main");
    linked = join(scratch, "linked");
    mkdirSync(join(main, "src", "deep"), { recursive: true });
    run("git", ["init", "-q"], main);
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    run("git", [...who, "commit", "-q", "--allow-empty", "--no-verify", "-m", "x"], main);
    run("git", ["worktree", "add", "-q", linked], main);
    writeProbe(main, "main");
    // A stale copy in the worktree, as an older branch would have.
    writeProbe(linked, "linked");
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("names the main checkout's script from its root, a sub-folder and a linked worktree", () => {
    const command = codexHookCommand("probe");
    expect(run("/bin/sh", ["-c", command], main)).toBe("main");
    expect(run("/bin/sh", ["-c", command], join(main, "src", "deep"))).toBe("main");
    expect(run("/bin/sh", ["-c", command], linked)).toBe("main");
  });

  test("control: the worktree's own root holds the other script", () => {
    const ownRoot = '"$(git rev-parse --show-toplevel)/.codex/hooks/probe.ts"';
    expect(run("/bin/sh", ["-c", ownRoot], linked)).toBe("linked");
  });
});
