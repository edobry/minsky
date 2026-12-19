#!/usr/bin/env bun
/**
 * Writes the updater's release manifest (`update.json`) for a signed APK (mt#5465).
 *
 * Every field is read from the APK itself — package, versionCode, versionName and
 * minSdk via `aapt2 dump badging`, the signing certificate via `apksigner verify
 * --print-certs`, and the SHA-256 and size from the bytes — so the manifest cannot
 * disagree with the file it describes. `apksigner verify` must pass first.
 *
 * Usage:
 *   bun scripts/android/make-update-manifest.ts --apk <signed.apk> \
 *     [--apk-url <name or same-origin https URL>] [--out <update.json>]
 *
 * `--apk-url` defaults to the APK's file name, resolved by the app against the
 * manifest's own URL. Needs ANDROID_HOME (build-tools 35.0.0 or newer).
 * Prints nothing secret: the output is the public manifest.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

interface Args {
  apk: string;
  apkUrl?: string;
  out?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Partial<Args> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--apk") args.apk = value;
    else if (flag === "--apk-url") args.apkUrl = value;
    else if (flag === "--out") args.out = value;
    else throw new Error(`unknown argument: ${flag}`);
    i++;
  }
  if (!args.apk) throw new Error("--apk is required");
  return args as Args;
}

function buildTool(name: string): string {
  const home = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!home) throw new Error("set ANDROID_HOME");
  const dir = join(home, "build-tools");
  const versions = readdirSync(dir)
    .filter((v) => existsSync(join(dir, v, name)))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const latest = versions.at(-1);
  if (!latest) throw new Error(`${name} not found under ${dir}`);
  return join(dir, latest, name);
}

function run(cmd: string[]): string {
  const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (proc.exitCode !== 0) {
    throw new Error(
      `${basename(cmd[0] ?? "command")} failed (exit ${proc.exitCode}): ${proc.stderr.toString()}`
    );
  }
  return proc.stdout.toString();
}

function badging(apk: string) {
  const out = run([buildTool("aapt2"), "dump", "badging", apk]);
  const pkg = out.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m);
  if (!pkg) throw new Error("could not read package from aapt2 badging");
  const sdk = out.match(/^(?:minSdkVersion|sdkVersion):'(\d+)'/m);
  // The app rejects a manifest without minSdk, so fail here rather than publish one.
  if (!sdk) throw new Error("could not read minSdkVersion from aapt2 badging");
  return {
    packageName: pkg[1],
    versionCode: Number(pkg[2]),
    versionName: pkg[3],
    minSdk: Number(sdk[1]),
  };
}

function signerDigests(apk: string): string[] {
  const out = run([buildTool("apksigner"), "verify", "--print-certs", apk]);
  const digests = [...out.matchAll(/certificate SHA-256 digest: ([0-9a-f]{64})/gi)].map((m) =>
    (m[1] ?? "").toLowerCase()
  );
  if (digests.length === 0) throw new Error("apksigner found no signing certificate");
  return [...new Set(digests)];
}

/** `51bdd1…` → `51:BD:D1:…`, the form keytool and the install page show. */
function colonHex(hex: string): string {
  return (hex.toUpperCase().match(/../g) ?? []).join(":");
}

/**
 * The manifest's default `apkUrl`: the APK's file name as ONE relative path segment, so a
 * name with a space, `#`, `?` or `%` cannot become a broken URL, a fragment or a query.
 */
export function defaultApkUrl(apkPath: string): string {
  return encodeURIComponent(basename(apkPath));
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const bytes = readFileSync(args.apk);
  const info = badging(args.apk);
  const manifest = {
    schema: 1,
    packageName: info.packageName,
    versionCode: info.versionCode,
    versionName: info.versionName,
    apkUrl: args.apkUrl ?? defaultApkUrl(args.apk),
    apkSha256: createHash("sha256").update(bytes).digest("hex"),
    apkSize: statSync(args.apk).size,
    signingCertSha256: signerDigests(args.apk).map(colonHex),
    minSdk: info.minSdk,
  };
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (args.out) writeFileSync(args.out, json);
  else process.stdout.write(json);
}

if (import.meta.main) main();
