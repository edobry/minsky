/**
 * Puts the unmodified `claude` program on a volume of the Reviewer's pod (pod-start.ts).
 *
 * It cannot be in the image. The image is public, and the license of Claude Code does not
 * allow handing it on. So each cluster takes it from Anthropic itself, once per version. The
 * checksums are from the signed manifest that Anthropic publishes beside each release:
 * https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing
 *
 * It never stops the pod. Without the program the Reviewer reviews with ChatGPT only, and
 * says so at its start (claude-sign-in.ts).
 */
import { chmod, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/** To change the version, take both checksums from `<RELEASES>/<version>/manifest.json`. */
export const CLAUDE_PROGRAM = {
  version: "2.1.353",
  sha256: {
    arm64: "c0a351036fc325af165946ea617f801764388bfa24adf211f778fcbcefb5b75c",
    x64: "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399",
  },
};
const RELEASES = "https://downloads.claude.ai/claude-code-releases";
const PROGRAM = "claude";
/** 350 MB. The pod waits for it, so a stalled download must not take forever. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export interface InstallDeps {
  release: typeof CLAUDE_PROGRAM;
  arch: string;
  fetch: (url: string) => Promise<Response>;
}

const realDeps: InstallDeps = {
  release: CLAUDE_PROGRAM,
  arch: process.arch,
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }),
};

async function checksum(path: string): Promise<string | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  const hash = new Bun.CryptoHasher("sha256");
  for await (const part of file.stream()) hash.update(part);
  return hash.digest("hex");
}

/** Writes the answer to `path`, piece by piece. */
async function save(response: Response, path: string): Promise<void> {
  if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
  // Bun's writer keeps what is longer in a file that is there already.
  await rm(path, { force: true });
  const file = Bun.file(path).writer();
  try {
    for await (const part of response.body) {
      file.write(part);
      await file.flush();
    }
  } finally {
    await file.end();
  }
}

export async function installClaude(
  folder: string,
  { release, arch, fetch: get }: InstallDeps = realDeps
): Promise<{ event: string; message: string }> {
  const { version } = release;
  const target = join(folder, PROGRAM);
  const partial = `${target}.part`;
  const wanted = Object.entries(release.sha256).find(([name]) => name === arch)?.[1];
  let before: string | null = null;
  try {
    if (!wanted) throw new Error(`there is no release for ${arch}`);
    before = await checksum(target);
    if (before === wanted)
      return { event: "claude_program.present", message: `claude ${version} is there.` };
    await save(await get(`${RELEASES}/${version}/linux-${arch}/${PROGRAM}`), partial);
    // Of the file as it lies there, not of what came over the network.
    if ((await checksum(partial)) !== wanted)
      throw new Error("the checksum is not the one of the release");
    await chmod(partial, 0o755);
    await rename(partial, target);
    return { event: "claude_program.installed", message: `claude ${version} is installed.` };
  } catch (err: unknown) {
    await rm(partial, { force: true }).catch(() => undefined);
    const left = before
      ? "the one from before stays."
      : "until the next start of the pod every review runs with ChatGPT.";
    return {
      event: "claude_program.failed",
      message: `claude ${version} could not be installed (${getLoggableErrorSummary(err)}); ${left}`,
    };
  }
}
