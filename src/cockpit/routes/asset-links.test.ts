/**
 * `/.well-known/assetlinks.json` for the Android TWA (mt#5429).
 *
 * Two layers: the pure statement builder, and the route as mounted by the
 * real `createCockpitServer` — including on the passkey-gated public
 * deployment, where Chrome's credential-less fetch must still succeed.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { createServer } from "http";
import type { Server } from "http";
import { createCockpitServer } from "../server";
import type { PasskeyStore } from "../passkey-auth";
import {
  buildAssetLinksStatement,
  normalizeCertFingerprint,
  ASSET_LINKS_PATH,
} from "./asset-links";

const FINGERPRINT_COLON =
  "14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5";
const FINGERPRINT_BARE_LOWER = FINGERPRINT_COLON.replace(/:/g, "").toLowerCase();
const PACKAGE = "dev.minsky.cockpit";

describe("normalizeCertFingerprint", () => {
  test("keeps the keytool colon form, upper-cased", () => {
    expect(normalizeCertFingerprint(FINGERPRINT_COLON.toLowerCase())).toBe(FINGERPRINT_COLON);
  });

  test("accepts bare hex and inserts colons", () => {
    expect(normalizeCertFingerprint(FINGERPRINT_BARE_LOWER)).toBe(FINGERPRINT_COLON);
  });

  test("rejects a SHA-1 length fingerprint and non-hex input", () => {
    expect(
      normalizeCertFingerprint("AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01")
    ).toBeNull();
    expect(normalizeCertFingerprint("zz".repeat(32))).toBeNull();
  });
});

describe("buildAssetLinksStatement", () => {
  test("builds the canonical handle_all_urls statement, de-duplicating fingerprints", () => {
    const built = buildAssetLinksStatement({
      packageName: PACKAGE,
      sha256CertFingerprints: [FINGERPRINT_COLON, FINGERPRINT_BARE_LOWER],
    });
    expect(built.statements).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: PACKAGE,
          sha256_cert_fingerprints: [FINGERPRINT_COLON],
        },
      },
    ]);
  });

  test("unset config publishes nothing", () => {
    expect(buildAssetLinksStatement(undefined).statements).toBeNull();
  });

  test("fails closed on a partial or malformed config instead of publishing part of it", () => {
    expect(buildAssetLinksStatement({ packageName: PACKAGE }).statements).toBeNull();
    expect(
      buildAssetLinksStatement({ sha256CertFingerprints: [FINGERPRINT_COLON] }).statements
    ).toBeNull();
    expect(
      buildAssetLinksStatement({
        packageName: "nodots",
        sha256CertFingerprints: [FINGERPRINT_COLON],
      }).statements
    ).toBeNull();
    expect(
      buildAssetLinksStatement({
        packageName: PACKAGE,
        sha256CertFingerprints: [FINGERPRINT_COLON, "not-a-fingerprint"],
      }).statements
    ).toBeNull();
  });
});

function alwaysAuthenticatedPasskeyStore(): PasskeyStore {
  return {
    listPasskeys: async () => [{ id: "p1", credentialId: "c1", publicKey: "", counter: 0 }],
    findPasskeyByCredentialId: async () => null,
    insertPasskey: async () => "p1",
    updatePasskeyCounter: async () => {},
    createSession: async () => {},
    findValidSession: async () => ({ id: "s1" }),
    deleteSession: async () => {},
  };
}

describe("GET /.well-known/assetlinks.json on the cockpit server", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function start(opts: Parameters<typeof createCockpitServer>[0]): Promise<string> {
    const app = createCockpitServer({ overrideToken: "asset-links-test", ...opts });
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    closers.push(
      () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    );
    return `http://127.0.0.1:${addr.port}`;
  }

  test("serves the configured statement as JSON", async () => {
    const url = await start({
      androidApp: { packageName: PACKAGE, sha256CertFingerprints: [FINGERPRINT_COLON] },
    });
    const res = await fetch(`${url}${ASSET_LINKS_PATH}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as Array<{ target: { package_name: string } }>;
    expect(body[0]?.target.package_name).toBe(PACKAGE);
  });

  test("answers 404 JSON — not the SPA's index.html — when no app is paired", async () => {
    const url = await start({ androidApp: null });
    const res = await fetch(`${url}${ASSET_LINKS_PATH}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  test("is readable without credentials on the passkey-gated public deployment", async () => {
    const url = await start({
      isPublicDeployment: true,
      passkeyStore: alwaysAuthenticatedPasskeyStore(),
      androidApp: { packageName: PACKAGE, sha256CertFingerprints: [FINGERPRINT_COLON] },
    });
    const res = await fetch(`${url}${ASSET_LINKS_PATH}`);
    expect(res.status).toBe(200);
    // Control: the same deployment still gates a data route.
    const gated = await fetch(`${url}/api/tasks`);
    expect(gated.status).toBe(401);
  });
});
