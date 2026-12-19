package dev.minsky.cockpit.update;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The release manifest the updater reads from the private install page (mt#5465),
 * {@code update.json}:
 *
 * <pre>
 * {
 *   "schema": 1,
 *   "packageName": "dev.minsky.cockpit",
 *   "versionCode": 3,
 *   "versionName": "0.2.0",
 *   "apkUrl": "minsky-cockpit-0.2.0.apk",
 *   "apkSha256": "&lt;64 hex&gt;",
 *   "apkSize": 3758717,
 *   "signingCertSha256": ["51:BD:…:FA:6C"],
 *   "minSdk": 24
 * }
 * </pre>
 *
 * <p>Parsing is strict: anything missing, malformed or pointing off the
 * manifest's own origin is rejected rather than defaulted. The manifest is a
 * claim, not proof — {@link UpdatePolicy} checks the downloaded bytes and the
 * APK's signer against it and against the installed app before anything is
 * installed.
 *
 * <p>No Android types, so it is covered by plain JVM tests.
 */
public final class UpdateManifest {
    /** The only manifest format this build understands. */
    public static final int SCHEMA = 1;

    /** Hard ceiling on an update download. The app is ~4 MB. */
    public static final long MAX_APK_BYTES = 64L * 1024 * 1024;

    public final String packageName;
    public final int versionCode;
    public final String versionName;
    /** Absolute https URL on the manifest's own origin. */
    public final URI apkUrl;
    /** Lowercase hex, 64 characters. */
    public final String apkSha256;
    public final long apkSize;
    /** Lowercase hex without separators, 64 characters each. */
    public final List<String> signingCertSha256;
    public final int minSdk;

    private UpdateManifest(
            String packageName,
            int versionCode,
            String versionName,
            URI apkUrl,
            String apkSha256,
            long apkSize,
            List<String> signingCertSha256,
            int minSdk) {
        this.packageName = packageName;
        this.versionCode = versionCode;
        this.versionName = versionName;
        this.apkUrl = apkUrl;
        this.apkSha256 = apkSha256;
        this.apkSize = apkSize;
        this.signingCertSha256 = Collections.unmodifiableList(signingCertSha256);
        this.minSdk = minSdk;
    }

    /**
     * @param json        the manifest body
     * @param manifestUrl the https URL it was fetched from; {@code apkUrl} resolves against it
     */
    public static UpdateManifest parse(String json, URI manifestUrl) throws UpdateRejected {
        requireHttps(manifestUrl, "manifest URL");
        JSONObject o;
        try {
            o = new JSONObject(json);
        } catch (JSONException e) {
            throw new UpdateRejected("manifest is not a JSON object");
        }
        try {
            int schema = o.getInt("schema");
            if (schema != SCHEMA) {
                throw new UpdateRejected("manifest schema " + schema + " is not " + SCHEMA);
            }
            String packageName = nonEmpty(o.getString("packageName"), "packageName");
            int versionCode = o.getInt("versionCode");
            if (versionCode <= 0) throw new UpdateRejected("versionCode must be positive");
            String versionName = nonEmpty(o.getString("versionName"), "versionName");
            URI apkUrl = resolveApkUrl(manifestUrl, nonEmpty(o.getString("apkUrl"), "apkUrl"));
            String apkSha256 = hex64(o.getString("apkSha256"), "apkSha256");
            long apkSize = o.getLong("apkSize");
            if (apkSize <= 0 || apkSize > MAX_APK_BYTES) {
                throw new UpdateRejected("apkSize " + apkSize + " is outside 1.." + MAX_APK_BYTES);
            }
            JSONArray certs = o.getJSONArray("signingCertSha256");
            if (certs.length() == 0) throw new UpdateRejected("signingCertSha256 is empty");
            List<String> certList = new ArrayList<>();
            for (int i = 0; i < certs.length(); i++) {
                certList.add(hex64(certs.getString(i), "signingCertSha256[" + i + "]"));
            }
            // Required and strict: a missing or non-integer value must not read as "any device".
            Object rawMinSdk = o.get("minSdk");
            if (!(rawMinSdk instanceof Integer) || (Integer) rawMinSdk < 1) {
                throw new UpdateRejected("minSdk must be a positive integer");
            }
            int minSdk = (Integer) rawMinSdk;
            return new UpdateManifest(
                    packageName, versionCode, versionName, apkUrl, apkSha256, apkSize, certList, minSdk);
        } catch (JSONException e) {
            throw new UpdateRejected("manifest field missing or wrong type: " + e.getMessage());
        }
    }

    /**
     * Resolves {@code apkUrl} against the manifest URL and requires the result
     * to be https on the SAME host and port. The manifest can choose which file
     * to download, never which server to download it from.
     */
    static URI resolveApkUrl(URI manifestUrl, String raw) throws UpdateRejected {
        URI resolved;
        try {
            resolved = manifestUrl.resolve(new URI(raw));
        } catch (URISyntaxException | IllegalArgumentException e) {
            throw new UpdateRejected("apkUrl is not a valid URI");
        }
        requireHttps(resolved, "apkUrl");
        if (resolved.getRawUserInfo() != null) throw new UpdateRejected("apkUrl carries credentials");
        if (!sameOrigin(manifestUrl, resolved)) {
            throw new UpdateRejected("apkUrl is not on the manifest's origin");
        }
        return resolved;
    }

    static boolean sameOrigin(URI a, URI b) {
        return a.getScheme().equalsIgnoreCase(b.getScheme())
                && a.getHost().equalsIgnoreCase(b.getHost())
                && effectivePort(a) == effectivePort(b);
    }

    private static int effectivePort(URI u) {
        return u.getPort() == -1 ? 443 : u.getPort();
    }

    private static void requireHttps(URI u, String what) throws UpdateRejected {
        if (u == null || !"https".equalsIgnoreCase(u.getScheme()) || u.getHost() == null
                || u.getHost().isEmpty()) {
            throw new UpdateRejected(what + " must be an https URL with a host");
        }
    }

    private static String nonEmpty(String s, String field) throws UpdateRejected {
        if (s == null || s.trim().isEmpty()) throw new UpdateRejected(field + " is empty");
        return s.trim();
    }

    /**
     * Normalises a SHA-256 written as 64 hex digits, optionally colon-separated
     * (the {@code keytool}/{@code apksigner} form), to lowercase without separators.
     */
    public static String hex64(String raw, String field) throws UpdateRejected {
        String s = raw == null ? "" : raw.replace(":", "").trim().toLowerCase(Locale.ROOT);
        if (s.length() != 64) throw new UpdateRejected(field + " is not a SHA-256 (64 hex digits)");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) throw new UpdateRejected(field + " is not a SHA-256 (64 hex digits)");
        }
        return s;
    }
}
