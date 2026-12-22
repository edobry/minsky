import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runNativeProbe } from "./native-distribution-smoke";

/** Exercise only disposable, trusted modules. No deployment adapter may run. */
export async function verifyProjectModules(
  cli: string[],
  env: Record<string, string>,
  mode: "native" | "js"
): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), "minsky-modules-"));
  const run = (...args: string[]) => runNativeProbe([...cli, ...args], env, project);
  const marker = "fixture-token";
  const platform = "fixture-platform";
  try {
    // Sorted before the TS rule. A late rejection would leave this file behind.
    const flatOutput = join(project, ".cursor/rules/a.mdc");
    await Bun.write(
      join(project, ".minsky/rules/a.mdc"),
      "---\ndescription: Flat example\nalwaysApply: true\n---\nFlat rule body\n"
    );
    await Bun.write(
      join(project, ".minsky/rules/example/rule.ts"),
      `const name: string = "example";
       export default {name, description: "Example rule", alwaysApply: true, content: "${marker}"};`
    );
    await Bun.write(
      join(project, "services/example/deploy.config.ts"),
      `const platform: string = "${platform}"; export default {platform};`
    );
    await Bun.write(
      join(project, "src/example.ts"),
      `const items: string[] = ["text"];
       const bad: number = items.map(x => x.trim())[0];
       const more: Promise<string> = Promise.resolve("ok");`
    );
    for (const [target, output] of [
      ["cursor-rules-ts", ".cursor/rules/example.mdc"],
      ["agents.md", "AGENTS.md"],
    ] as const) {
      const result = run("compile", "--target", target);
      const path = join(project, output);
      const diagnostic = result.stderr + result.stdout;
      const valid =
        mode === "native"
          ? result.exitCode === 1 &&
            diagnostic.includes("rule.ts") &&
            diagnostic.includes("JS CLI") &&
            !existsSync(path)
          : result.exitCode === 0 && readFileSync(path, "utf8").includes(marker);
      if (!valid) throw new Error(`${mode} ${target} failed module check: ${diagnostic}`);
    }

    if (existsSync(flatOutput) !== (mode === "js")) {
      throw new Error(`${mode} unexpected flat rule output state: ${flatOutput}`);
    }

    const status = run("deployment", "status", "--service", "example");
    const expected = mode === "native" ? "JS CLI" : platform;
    if (
      status.exitCode !== 1 ||
      !status.stderr.includes(expected) ||
      !status.stderr.includes("deploy.config.ts")
    ) {
      throw new Error(`${mode} deployment module check failed: ${status.stderr}`);
    }

    const context = run("context", "generate", "--components", "error-context");
    if (
      context.exitCode !== 0 ||
      !context.stdout.includes(`${join("src", "example.ts")}:2:`) ||
      !context.stdout.includes("2322") ||
      !context.stdout.includes("**Total Errors**: 1")
    ) {
      throw new Error(`${mode} TypeScript check failed: ${context.stderr}${context.stdout}`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
