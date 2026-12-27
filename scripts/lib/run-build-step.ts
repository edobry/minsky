/** No step has a time limit of its own: on a busy machine each can take minutes. */
export function run(cwd: string, command: string[]): void {
  const result = Bun.spawnSync(command, { cwd, stdout: "inherit", stderr: "inherit" });
  if (!result.success) {
    const how = result.signalCode
      ? `was stopped by ${result.signalCode}`
      : `ended with ${result.exitCode}`;
    throw new Error(`Build step \`${command.slice(0, 3).join(" ")}\` ${how}`);
  }
}
