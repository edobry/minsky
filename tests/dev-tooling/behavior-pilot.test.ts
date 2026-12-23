import { describe, expect, test } from "bun:test";
import { resolvePilot, applyPilot, pilotSources, PILOTS, type PilotTarget } from "./behavior-pilot";
import { BEHAVIOR_BUNDLES } from "./behavior-scenarios";

const sources = pilotSources();
// Disposable effective settings, separate from the source and from the execution receipt.
const lintConfig = "effective:eslint";
const hookConfig = "effective:pre-tool-use";
sources.set(
  lintConfig,
  "sample.test.ts custom/no-skipped-tests=error\n" +
    "service.ts custom/no-db-call-in-loop=error custom/no-unguarded-bulk-upsert=error"
);
sources.set(hookConfig, "Edit check-generated-file-edit");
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
          ? [".agents/skills/testing-guide/SKILL.md", "AGENTS.md"]
          : [
              ".claude/skills/testing-guide/SKILL.md",
              "CLAUDE.md",
              ".claude/rules/testing-standards.md",
              ".claude/rules/testing-boundaries.md",
              ".claude/rules/efficient-database-queries.md",
            ];
      expect(Object.keys(result.guidance)).toEqual(expectedPaths);
      if (target === CLAUDE) {
        const lookups = result.guidance[".claude/rules/efficient-database-queries.md"];
        for (const folder of ["'scripts/**'", "'services/reviewer/scripts/**'"]) {
          expect(lookups).toContain(folder);
        }
      }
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
        "unverified",
      ]);
      // Path-scoped: Claude gets the rule as a scoped file; AGENTS.md does not carry it.
      expect(result.gaps.includes("unrouted:efficient-database-queries")).toBe(target === CODEX);
      expect(Object.keys(result.guidance).some((p) => p.endsWith("testing-guide/SKILL.md"))).toBe(
        true
      );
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

  test("unsupported hook routes cannot be certified even by matching receipts", () => {
    const digest = resolvePilot(CODEX, sources, {}).controls[1]?.digest ?? "";
    const result = resolvePilot(CODEX, sources, {
      [canonical.id]: { status: "verified", target: CODEX, digest },
    });
    expect(result.controls[1]?.status).toBe("unverified");
    expect(result.gaps).toContain("unsupported:edit-canonical-source");
  });

  test("execution evidence expires on registration or effective configuration changes", () => {
    for (const [index, path] of [
      [0, lintConfig],
      [1, hookConfig],
      [1, ".claude/settings.json"],
      [2, lintConfig],
      [2, "eslint-rules/db-call-detection.js"],
    ] as const) {
      const control = resolvePilot(CLAUDE, sources, {}).controls[index];
      if (!control) throw new Error("Missing control");
      const evidence = {
        [control.id]: { target: CLAUDE, digest: control.digest, status: "verified" },
      } as const;
      expect(resolvePilot(CLAUDE, sources, evidence).controls[index]?.status).toBe("verified");
      const changed = new Map(sources);
      changed.set(path, "changed");
      expect(resolvePilot(CLAUDE, changed, evidence).controls[index]?.status).toBe("unverified");
      changed.delete(path);
      expect(resolvePilot(CLAUDE, changed, evidence).controls[index]?.status).toBe("unavailable");
    }
  });

  test("a conflicting install preserves the existing version and ownership", () => {
    const { guidance } = resolvePilot(CLAUDE, sources, {});
    const first = applyPilot({ files: {}, owned: {} }, guidance, 1);
    const second = applyPilot(first, { ...guidance, "CLAUDE.md": "different release" }, 2);
    expect(second.conflicts).toContain("CLAUDE.md");
    expect(second.files).toEqual(first.files);
    expect(second.owned).toEqual(first.owned);
    expect(applyPilot(second, guidance, 1)).toEqual(first);
  });

  test("source presence does not demonstrate an active check", () => {
    const controls = resolvePilot(CLAUDE, sources, {}).controls;
    const result = resolvePilot(CLAUDE, sources, {
      [canonical.id]: { status: "disabled", target: CLAUDE, digest: controls[1]?.digest ?? "" },
      [preserve.id]: { status: "installed", target: CLAUDE, digest: controls[0]?.digest ?? "" },
    });
    expect(result.controls.map((c) => c.status)).toEqual(["installed", "disabled", "unverified"]);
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
    expect(missing.gaps).toContain("missing:testing-guide");
  });

  test("an unsupported sidecar version or duplicate ID fails before rendering", () => {
    expect(() => resolvePilot(CLAUDE, sources, {}, [{ ...batch, version: 2 }])).toThrow("version");
    expect(() => resolvePilot(CLAUDE, sources, {}, [batch, batch])).toThrow("duplicate");
  });
});
