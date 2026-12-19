/**
 * `GET /.well-known/assetlinks.json` — Digital Asset Links statement for the
 * Android Trusted Web Activity (mt#5429, `cockpit-android/`).
 *
 * A TWA shows a site full-screen, without browser controls, only when the
 * site vouches for the app. Chrome fetches this file FROM THE PHONE
 * (Chromium `components/content_relationship_verification/
 * digital_asset_links_handler.cc`: `origin.GetURL().Resolve(
 * ".well-known/assetlinks.json")`), so a tailnet-only cockpit can be verified
 * without being public. If the statement is missing or does not list the
 * APK's signing certificate, Chrome falls back to a Custom Tab with its URL
 * bar showing.
 *
 * The statement is built from `cockpit.androidApp` config. Fail closed: an
 * unset or malformed config answers 404 rather than publishing a partial
 * statement, because a statement naming the wrong certificate is worse than
 * none — it looks configured and still fails verification.
 *
 * Mounted BEFORE the public deployment's passkey gate in `server.ts`: Chrome
 * fetches it with no credentials, and a statement behind a login is a
 * statement Chrome can never read.
 */
import type express from "express";

export interface AndroidAppConfig {
  packageName?: string;
  sha256CertFingerprints?: readonly string[];
}

export interface AssetLinkStatement {
  relation: string[];
  target: {
    namespace: "android_app";
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

/** Java-style application id: two or more dot-separated identifiers. */
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/**
 * Normalize a SHA-256 certificate fingerprint to the form the Digital Asset
 * Links spec uses: 32 upper-case hex pairs joined by colons. Accepts the
 * colon form `keytool` prints, or bare hex. Returns null for anything that is
 * not exactly 32 bytes of hex.
 */
export function normalizeCertFingerprint(raw: string): string | null {
  const hex = raw.trim().replace(/:/g, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) return null;
  const pairs: string[] = [];
  for (let i = 0; i < hex.length; i += 2) pairs.push(hex.slice(i, i + 2));
  return pairs.join(":");
}

/**
 * Build the statement list, or null when the config is unset or invalid.
 * `reason` explains a null so the caller can log it once at startup.
 */
export function buildAssetLinksStatement(
  config: AndroidAppConfig | undefined
): { statements: AssetLinkStatement[] } | { statements: null; reason: string } {
  const packageName = config?.packageName?.trim();
  const rawFingerprints = config?.sha256CertFingerprints ?? [];
  if (!packageName && rawFingerprints.length === 0) {
    return { statements: null, reason: "cockpit.androidApp is not configured" };
  }
  if (!packageName || !PACKAGE_NAME.test(packageName)) {
    return {
      statements: null,
      reason: `cockpit.androidApp.packageName is missing or not an application id: ${JSON.stringify(packageName ?? "")}`,
    };
  }
  if (rawFingerprints.length === 0) {
    return {
      statements: null,
      reason: "cockpit.androidApp.sha256CertFingerprints is empty",
    };
  }
  const fingerprints: string[] = [];
  for (const raw of rawFingerprints) {
    const normalized = normalizeCertFingerprint(raw);
    if (!normalized) {
      return {
        statements: null,
        reason:
          "cockpit.androidApp.sha256CertFingerprints has an entry that is not a SHA-256 fingerprint",
      };
    }
    if (!fingerprints.includes(normalized)) fingerprints.push(normalized);
  }
  return {
    statements: [
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: packageName,
          sha256_cert_fingerprints: fingerprints,
        },
      },
    ],
  };
}

/** Path Chrome requests. Exported for the server's public-path wiring and tests. */
export const ASSET_LINKS_PATH = "/.well-known/assetlinks.json";

/**
 * Register the route. The statement is resolved once, at mount, the same way
 * `cockpit.allowedHosts` is: a config change takes effect on daemon restart.
 */
export function mountAssetLinksRoute(
  app: express.Express,
  config: AndroidAppConfig | undefined,
  onUnavailable?: (reason: string) => void
): void {
  const built = buildAssetLinksStatement(config);
  // Warn only on a PARTIAL or malformed config — the operator tried to pair an
  // app and it will not verify. An absent config is the normal case.
  const attempted =
    Boolean(config?.packageName?.trim()) || (config?.sha256CertFingerprints?.length ?? 0) > 0;
  if (built.statements === null && attempted) {
    onUnavailable?.(built.reason);
  }
  app.get(ASSET_LINKS_PATH, (_req, res) => {
    if (built.statements === null) {
      res.status(404).json({ error: "No Android app is paired with this cockpit" });
      return;
    }
    res.setHeader("Cache-Control", "no-cache");
    res.json(built.statements);
  });
}
