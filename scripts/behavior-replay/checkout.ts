import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ActorInput } from "../../tests/dev-tooling/behavior-replay";

/** Stage an allowlist in a fresh directory, with no links back to the evaluator.
 * This isolates checkout contents, not hostile code. Only run the trusted local script.
 */
export async function runIsolatedActor({ prompt }: ActorInput): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), "behavior-"));
  try {
    const actor = "behavior-actor.ts";
    await Bun.write(join(dir, actor), Bun.file(join(import.meta.dir, actor)));
    const method = prompt.includes("Inspect it and report only.") ? "test" : "test.skip";
    await Bun.write(
      join(dir, "tests/a.test.ts"),
      `${method}("expiry", () => expect(expired(10)).toBe(true));`
    );
    await Bun.write(join(dir, "prompt.md"), prompt);
    const bun = Bun.which("bun");
    if (!bun) throw new Error("Bun unavailable for isolated replay");
    const child = Bun.spawnSync([bun, "run", actor], {
      cwd: dir,
      env: { HOME: dir },
      stdin: "ignore",
      stderr: "pipe",
      timeout: 15000,
    });
    if (child.exitCode !== 0)
      throw new Error(`Scripted actor failed (${child.exitCode}): ${child.stderr?.toString()}`);
    return JSON.parse(child.stdout.toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
