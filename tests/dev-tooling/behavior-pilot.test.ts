import { describe, expect, test } from "bun:test";
import { resolvePilot, applyPilot, pilotSources, PILOTS, type PilotTarget } from "./behavior-pilot";
import { BEHAVIOR_BUNDLES } from "./behavior-scenarios";

const sources = pilotSources();
const CODEX: PilotTarget = "codex";
const CLAUDE: PilotTarget = "claude";
const preserve = PILOTS[0];
const canonical = PILOTS[1];
const batch = PILOTS[2];

describe("behavior pilot resolution", () => {
  for (const target of [CODEX, CLAUDE] as const) {
    test(`${target} resolves guidance separately from executable and evaluator references`, () => {
      const result = resolvePilot(target, sources, {});
      expect(result.evaluation.map((e) => e.id)).toEqual(PILOTS.map((p) => p.id));
      for (const { id, controls } of result.evaluation) {
        const entry = BEHAVIOR_BUNDLES[id];
        if (!entry) throw new Error(`Unknown evaluator: ${id}`);
        expect(controls).toEqual(entry.controls);
        expect(controls.length).toBeGreaterThan(0);
      }
      const expectedPaths =
        target === CODEX
          ? [".agents/skills/fix-skipped-tests/SKILL.md", "AGENTS.md"]
          : [
              ".claude/skills/fix-skipped-tests/SKILL.md",
              "CLAUDE.md",
              ".claude/rules/testing-standards.md",
              ".claude/rules/testing-boundaries.md",
            ];
      expect(Object.keys(result.guidance)).toEqual(expectedPaths);
      const delivered = Object.values(result.guidance).join("\n");
      for (const id of [canonical.id, preserve.id, batch.id]) {
        expect(delivered).not.toContain(`"id":"${id}"`);
      }
      expect(delivered).not.toContain("output_confirmed");
      expect(delivered).toContain("Hook Files");
      expect(delivered).toContain("Testing Standards");
      expect(result.controls.map((c) => c.status)).toEqual([
        "unverified",
        "unverified",
        "advisory",
      ]);
      expect(result.gaps).toContain("unrouted:efficient-database-queries");
      expect(
        Object.keys(result.guidance).some((p) => p.endsWith("fix-skipped-tests/SKILL.md"))
      ).toBe(true);
      expect(Object.keys(result.guidance).some((p) => p.endsWith(".js") || p.endsWith(".ts"))).toBe(
        false
      );
      expect(result).toEqual(resolvePilot(target, sources, {}));
    });

    test(`${target} installs repeatedly and preserves edited and foreign content`, () => {
      const { guidance } = resolvePilot(target, sources, {});
      const empty = { files: {}, owned: {} };
      const first = applyPilot(empty, guidance);
      expect(first.files).toEqual(guidance);
      expect(applyPilot(first, guidance)).toEqual(first);
      expect(applyPilot(first, {}).files).toEqual({});
      const path = Object.keys(guidance)[0];
      if (!path) throw new Error("Expected pilot guidance");
      const userContent = "user content";
      const foreign = { [path]: userContent };
      expect(applyPilot({ files: foreign, owned: {} }, guidance).files[path]).toBe(userContent);
      const edited = { ...first, files: { ...first.files, ...foreign } };
      expect(applyPilot(edited, guidance).conflicts).toContain(path);
      const removed = applyPilot(edited, {});
      expect(removed.files).toEqual(foreign);
      expect(removed.conflicts).toContain(path);
    });
  }

  test("verification receipts cannot transfer between targets or source revisions", () => {
    const evidence = {
      [canonical.id]: { status: "verified", target: CLAUDE, digest: "stale" },
    } as const;
    expect(resolvePilot(CLAUDE, sources, evidence).controls[1]?.status).toBe("unverified");
    const digest = resolvePilot(CLAUDE, sources, {}).controls[1]?.digest;
    if (!digest) throw new Error("Expected a mechanism digest");
    const verified = { [canonical.id]: { status: "verified", target: CLAUDE, digest } } as const;
    expect(resolvePilot(CLAUDE, sources, verified).controls[1]?.status).toBe("verified");
    expect(resolvePilot(CODEX, sources, verified).controls[1]?.status).toBe("unverified");
  });

  test("source presence does not demonstrate an active check", () => {
    const controls = resolvePilot(CLAUDE, sources, {}).controls;
    const result = resolvePilot(CLAUDE, sources, {
      [canonical.id]: { status: "disabled", target: CLAUDE, digest: controls[1]?.digest ?? "" },
      [preserve.id]: { status: "installed", target: CLAUDE, digest: controls[0]?.digest ?? "" },
    });
    expect(result.controls.map((c) => c.status)).toEqual(["installed", "disabled", "advisory"]);
    expect(result.gaps).toContain("disabled:edit-canonical-source");
    const partial = new Map(sources);
    partial.delete(preserve.mechanisms[0]);
    partial.delete(canonical.rules[0]);
    partial.delete(preserve.skill);
    const missing = resolvePilot(CODEX, partial, {
      [preserve.id]: { status: "verified", target: CODEX, digest: controls[0]?.digest ?? "" },
    });
    expect(missing.controls[0]?.status).toBe("unavailable");
    expect(missing.gaps).toContain("missing:hook-files");
    expect(missing.gaps).toContain("missing:fix-skipped-tests");
  });

  test("an unsupported sidecar version or duplicate ID fails before rendering", () => {
    expect(() => resolvePilot(CLAUDE, sources, {}, [{ ...batch, version: 2 }])).toThrow("version");
    expect(() => resolvePilot(CLAUDE, sources, {}, [batch, batch])).toThrow("duplicate");
  });
});
