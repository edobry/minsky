/**
 * Runs a program that may hang, without holding up this process (mt#6091).
 *
 * `pulumi` can run for minutes on a network that swallows requests. A synchronous run would stop
 * everything else in the caller for that long, and a program may ignore SIGTERM. So the run is
 * asynchronous, the caller is answered at the deadline, and the program is asked to end and then
 * killed a short time later.
 */
export interface FinishedRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunLimits {
  readonly timeoutMs: number;
  /** Between SIGTERM at the deadline and SIGKILL. */
  readonly graceMs: number;
}

/** Rejects when the program cannot start or has not finished at the deadline. */
export async function runBounded(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  { timeoutMs, graceMs }: RunLimits
): Promise<FinishedRun> {
  const child = Bun.spawn([...argv], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const { promise: late, reject } = Promise.withResolvers<never>();
  const deadline = setTimeout(() => {
    child.kill("SIGTERM");
    const hard = setTimeout(() => child.kill("SIGKILL"), graceMs);
    void child.exited.finally(() => clearTimeout(hard));
    // Not after its output has closed: a program it started itself can keep that open.
    reject(new Error(`${argv[0]} did not finish in time`));
  }, timeoutMs);
  const finished = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  try {
    const [exitCode, stdout, stderr] = await Promise.race([finished, late]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}
