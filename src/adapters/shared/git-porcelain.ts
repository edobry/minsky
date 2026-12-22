import type { DispatchRecoveryProbeGitStatus } from "@minsky/domain/session/dispatch-recovery-probe";

const GIT_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

// Git quotes a single pathname using C escapes. Leave composite rename/copy
// records intact, including their separator and separately quoted paths.
function decodeGitPath(path: string): string {
  if (!/^"(?:[^"\\]|\\.)*"$/.test(path)) return path;
  return path.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\./g, (escape) => {
    if (escape.length === 2) return GIT_ESCAPES[escape.charAt(1)] ?? escape;
    // Octal escapes encode bytes, not Unicode code points.
    const bytes = escape
      .slice(1)
      .split("\\")
      .map((octal) => Number.parseInt(octal, 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

export function parseGitPorcelainV1(stdout: string): DispatchRecoveryProbeGitStatus {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  // A leading space is the index column. Trailing spaces belong to the path.
  for (const line of stdout.split("\n")) {
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    const filePath = decodeGitPath(line.slice(3));
    if (x === "?" && y === "?") {
      untracked.push(filePath);
    } else {
      if (x && x !== " " && x !== "?") staged.push(filePath);
      if (y && y !== " " && y !== "?") unstaged.push(filePath);
    }
  }
  return { staged, unstaged, untracked };
}
