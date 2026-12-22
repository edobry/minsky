import type { DispatchRecoveryProbeGitStatus } from "@minsky/domain/session/dispatch-recovery-probe";

export function parseGitPorcelainV1(stdout: string): DispatchRecoveryProbeGitStatus {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  // A leading space is the index column. Trailing spaces belong to the path.
  for (const line of stdout.split("\n")) {
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    const filePath = line.slice(3);
    if (x === "?" && y === "?") {
      untracked.push(filePath);
    } else {
      if (x && x !== " " && x !== "?") staged.push(filePath);
      if (y && y !== " " && y !== "?") unstaged.push(filePath);
    }
  }
  return { staged, unstaged, untracked };
}
