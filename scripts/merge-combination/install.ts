/**
 * Starts programs, and installs the packages of a tree.
 *
 * The combined files come without packages. So this file and what it imports must do with what Bun
 * itself brings: it runs before there is anything else.
 */
export interface Detail {
  /** The same for the same fault in another version of the file: without the line. */
  id: string;
  text: string;
}

/** Something that is wrong with one file. */
export interface Finding {
  check: "types" | "lint" | "format" | "tests" | "dependencies";
  file: string;
  details: Detail[];
}

export interface Outcome {
  findings: Finding[];
  /** Why this check has no result. */
  problem?: string;
}

const startedAt = performance.now();

export function say(message: string): void {
  console.log(`[${((performance.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
}

export type Exec = (
  command: string[],
  cwd: string
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** Without the variables that are meant for this script, and without a terminal. */
export const exec: Exec = async (command, cwd) => {
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith("MERGE_CHECK_")
  );
  const child = Bun.spawn(command, {
    cwd,
    env: { ...Object.fromEntries(inherited), AGENT: "1", HUSKY: "0", NO_COLOR: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode: await child.exited, stdout, stderr };
};

function describeProblem(output: string): Outcome {
  const lines = output.split("\n").filter((line) => line.trim() !== "");
  return { findings: [], problem: `bun install failed: ${lines.slice(-5).join("\n")}` };
}

/** The packages of this tree, from the cache of this machine. About three seconds. */
export async function installPackages(root: string, run: Exec = exec): Promise<Outcome> {
  const command = ["bun", "install", "--no-progress"];
  const strict = await run([...command, "--frozen-lockfile"], root);
  if (strict.exitCode === 0) return { findings: [] };
  const output = `${strict.stdout}\n${strict.stderr}`;
  if (!/lockfile had changes/.test(output)) return describeProblem(output);

  // Two changes of the packages that do not fit together. The other checks still need packages.
  const loose = await run(command, root);
  if (loose.exitCode !== 0) return describeProblem(`${loose.stdout}\n${loose.stderr}`);
  const text = "does not fit the package.json files, run bun install";
  return {
    findings: [{ check: "dependencies", file: "bun.lock", details: [{ id: text, text }] }],
  };
}
