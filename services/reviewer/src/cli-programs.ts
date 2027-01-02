/**
 * Puts the unmodified `agy` and `grok` programs on the Reviewer's program volume.
 *
 * Same seam as `claude-program.ts`: the public image does not carry them, so the pod
 * fetches each vendor's Linux build once per version and checks the checksum. A failed
 * download never stops the pod; routing then leaves that provider out.
 */
import { chmod, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** Checksums from the Antigravity 1.6.7 manifests, verified 2027-01-02. */
export const AGY_PROGRAM = {
  version: "1.6.7",
  sha512: {
    arm64:
      "07912ba513449f8804faf28dccf258482a104121f1c661f517f61dba1518533abcccef3451ef7b0463648a7260745ef2f088964a1c2de82d9727aacbab57eddd",
    x64: "2de21550d8eebf98b21e7c5bbb430dadece3dc66a1ae021cab3feeab2fe42b76fc5729f446f4d7158f645225034b78465dcbdbcda4b7cab20500744de58fba6b",
  },
  url: {
    arm64:
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-arm/cli_linux_arm64.tar.gz",
    x64: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz",
  },
};

/** SHA-256 of the Grok 1.0.122 Linux binaries, measured 2027-01-02 from the vendor URL. */
export const GROK_PROGRAM = {
  version: "1.0.122",
  sha256: {
    arm64: "2c57d898e74b9fb4628ed68cae197c8d7bf791414f3b3e541bb082f454167296",
    x64: "a13cf78925562bfd98517f272675d735f6881b4983ca40862bc89dee8f9e87f3",
  },
  url: {
    arm64:
      "https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-1.0.122-linux-aarch64",
    x64: "https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-1.0.122-linux-x86_64",
  },
};

export interface ProgramInstallDeps {
  arch: string;
  fetch: (url: string) => Promise<Response>;
}

const realDeps: ProgramInstallDeps = {
  arch: process.arch,
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }),
};

function releaseArch(arch: string): "arm64" | "x64" | null {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return "x64";
  return null;
}

async function checksum(path: string, algorithm: "sha256" | "sha512"): Promise<string | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  const hash = new Bun.CryptoHasher(algorithm);
  for await (const part of file.stream()) hash.update(part);
  return hash.digest("hex");
}

async function save(response: Response, path: string): Promise<void> {
  if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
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

async function extractAgy(archive: string, folder: string, target: string): Promise<void> {
  const extracted = join(folder, "antigravity");
  await rm(extracted, { force: true });
  const tar = Bun.spawn(["tar", "-xzf", archive, "-C", folder, "antigravity"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => tar.kill(), 60_000);
  const [stderr, exitCode] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
  clearTimeout(killer);
  if (exitCode !== 0) throw new Error(`tar failed: ${stderr.trim() || exitCode}`);
  await chmod(extracted, 0o755);
  await rename(extracted, target);
}

export async function installAgy(
  folder: string,
  { arch, fetch: get }: ProgramInstallDeps = realDeps
): Promise<{ event: string; message: string }> {
  const { version } = AGY_PROGRAM;
  const target = join(folder, "agy");
  const partial = `${target}.tgz.part`;
  const wantedArch = releaseArch(arch);
  let before: string | null = null;
  try {
    if (!wantedArch) throw new Error(`there is no release for ${arch}`);
    const wanted = AGY_PROGRAM.sha512[wantedArch];
    before = await checksum(partial, "sha512");
    if ((await Bun.file(target).exists()) && before === null) {
      const marker = `${target}.sha512`;
      if (
        (await Bun.file(marker)
          .text()
          .catch(() => "")) === wanted
      )
        return { event: "agy_program.present", message: `agy ${version} is there.` };
    }
    await save(await get(AGY_PROGRAM.url[wantedArch]), partial);
    if ((await checksum(partial, "sha512")) !== wanted)
      throw new Error("the checksum is not the one of the release");
    await extractAgy(partial, folder, target);
    await Bun.write(`${target}.sha512`, wanted);
    await rm(partial, { force: true });
    return { event: "agy_program.installed", message: `agy ${version} is installed.` };
  } catch (err: unknown) {
    await rm(partial, { force: true }).catch(() => undefined);
    return {
      event: "agy_program.failed",
      message: `agy ${version} could not be installed (${getLoggableErrorSummary(err)})`,
    };
  }
}

export async function installGrok(
  folder: string,
  { arch, fetch: get }: ProgramInstallDeps = realDeps
): Promise<{ event: string; message: string }> {
  const { version } = GROK_PROGRAM;
  const target = join(folder, "grok");
  const partial = `${target}.part`;
  const wantedArch = releaseArch(arch);
  let before: string | null = null;
  try {
    if (!wantedArch) throw new Error(`there is no release for ${arch}`);
    const wanted = GROK_PROGRAM.sha256[wantedArch];
    before = await checksum(target, "sha256");
    if (before === wanted)
      return { event: "grok_program.present", message: `grok ${version} is there.` };
    await save(await get(GROK_PROGRAM.url[wantedArch]), partial);
    if ((await checksum(partial, "sha256")) !== wanted)
      throw new Error("the checksum is not the one of the release");
    await chmod(partial, 0o755);
    await rename(partial, target);
    return { event: "grok_program.installed", message: `grok ${version} is installed.` };
  } catch (err: unknown) {
    await rm(partial, { force: true }).catch(() => undefined);
    const left = before ? "the one from before stays." : "Grok stays out of the route.";
    return {
      event: "grok_program.failed",
      message: `grok ${version} could not be installed (${getLoggableErrorSummary(err)}); ${left}`,
    };
  }
}
