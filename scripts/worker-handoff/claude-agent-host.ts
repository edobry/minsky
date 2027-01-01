import { dirname } from "node:path";
import { projectReads, withProjectReads } from "./claude-agent-role";
import { realpathSync, statSync } from "node:fs";
import type { ClaudeAssignment, ClaudeGrant, ClaudeHost, ClaudeLease } from "./claude-agent";
import { readClaudeStream, withClaudeHooks } from "./claude-agent-bridge";

interface Exit {
  exitCode: number;
  streamComplete: boolean;
  stderrBytes: number;
}

export interface Enrollment extends Omit<ClaudeLease, "run"> {
  /** Verified full path to this enrollment's Claude Code binary. Never resolve it from the checkout. */
  readonly binary: string;
  /** Confirmed on the live approval channel, never inferred from requested findings. */
  readonly supplementReads?: boolean;
  /** Check on this host before and after. No fallback, credits, account or model changes. */
  verifyEnrollment(grant: Readonly<ClaudeGrant>, binary: string): boolean;
  /** Optional private consumer of the complete stream. Never log raw messages or tool arguments. */
  observe?(record: unknown): void;
  /** Independently inspect the actual files, reads, checks and required publication on return. */
  tool?(event: unknown): void;
  beforePublication?(event: unknown, liveChild: () => string | undefined): Promise<boolean>;
  verifyWork(
    status: Readonly<Exit>,
    result: { childId: string; answer: string; answerDigest: string }
  ): unknown;
}

function canonical(file: string, directory: boolean): boolean {
  const info = statSync(file);
  return realpathSync(file) === file && (directory ? info.isDirectory() : info.isFile());
}

async function countBytes(stream: ReadableStream<Uint8Array>) {
  let length = 0;
  for await (const bytes of stream) length += bytes.byteLength;
  return length;
}

/**
 * Enroll the caller's trusted owner and billing checks. A project packet cannot supply these.
 * Keep the run-scoped hooks separate from Claude's usual project permissions and tool policy.
 */
export function enrolledClaudeHost(
  acquire: (assignment: ClaudeAssignment) => Enrollment | undefined
): ClaudeHost {
  return {
    open(assignment) {
      const host = acquire(assignment);
      if (!host) return;
      const { grant, binary } = host;
      const profile = host.supplementReads ? projectReads(grant) : undefined;
      if (host.supplementReads && !profile) {
        host.diagnose?.("profile", "incompatible-project-role");
        return;
      }
      const current = () =>
        host.grant === grant &&
        host.binary === binary &&
        host.current() === grant &&
        (profile === undefined || projectReads(grant) === profile);
      const enrolled = () =>
        current() &&
        canonical(grant.cwd, true) &&
        canonical(binary, false) &&
        host.verifyEnrollment(grant, binary) === true &&
        current();
      return {
        grant,
        diagnose: host.diagnose,
        current: () => (current() ? grant : undefined),
        consume: () => enrolled() && host.consume() === true,
        close: () => host.close(),
        onWorkerInference: (event) => host.onWorkerInference?.(event),
        async run(input, observer) {
          const result = await withClaudeHooks(
            {
              ...observer,
              tool: host.tool?.bind(host),
              beforePublication: host.beforePublication
                ? (event) => host.beforePublication?.(event, () => observer.liveChild?.()) ?? false
                : undefined,
            },
            async ({ settings, address }) =>
              withProjectReads(dirname(address), profile, async (extra) => {
                if (!enrolled() || input.cwd !== grant.cwd) {
                  host.diagnose?.("parent-start", "enrollment-or-checkout");
                  return;
                }
                const child = Bun.spawn([binary, ...input.args, "--settings", settings, ...extra], {
                  cwd: input.cwd,
                  stdin: new Blob([input.stdin]),
                  stdout: "pipe",
                  stderr: "pipe",
                });
                const outcomes = await Promise.allSettled([
                  child.exited,
                  readClaudeStream(child.stdout, (record) => {
                    observer.stream(record);
                    host.observe?.(record);
                  }),
                  countBytes(child.stderr),
                ] as const);
                const [exit, stream, error] = outcomes;
                if (
                  exit.status !== "fulfilled" ||
                  stream.status !== "fulfilled" ||
                  error.status !== "fulfilled"
                )
                  return;
                return {
                  exitCode: exit.value,
                  streamComplete: stream.value,
                  stderrBytes: error.value,
                };
              })
          );
          if (!result || !result.streamComplete || result.exitCode !== 0 || !enrolled()) {
            const reason = !result
              ? "missing-exit"
              : !result.streamComplete
                ? "invalid-stream"
                : result.exitCode !== 0
                  ? "nonzero-exit"
                  : "enrollment-or-owner";
            host.diagnose?.("parent-return", reason);
            return;
          }
          const verified = observer.verified?.();
          if (!verified) {
            host.diagnose?.("child-return", "incomplete-terminal-evidence");
            return;
          }
          return host.verifyWork(Object.freeze(result), verified);
        },
      };
    },
  };
}
