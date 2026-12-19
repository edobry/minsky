package dev.minsky.cockpit.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.net.URI;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** JVM tests for release-manifest parsing (mt#5465). */
public class UpdateManifestTest {
    static final URI MANIFEST_URL = URI.create("https://cockpit.example.ts.net:8443/update.json");
    static final String SHA = "e48a0b2dee7409a82128495f839d242061580dd887bc764b37a7be0caa78be45";
    static final String CERT_COLONS =
            "51:BD:D1:2C:C1:BE:B9:2D:80:F9:2D:29:E4:8E:9B:F6:4C:AB:BB:20:2E:06:69:7F:5E:E7:B9:53:6F:6F:FA:6C";
    static final String CERT = "51bdd12cc1beb92d80f92d29e48e9bf64cabbb202e06697f5ee7b9536f6ffa6c";

    static JSONObject valid() throws Exception {
        return new JSONObject()
                .put("schema", 1)
                .put("packageName", "dev.minsky.cockpit")
                .put("versionCode", 4)
                .put("versionName", "0.2.1")
                .put("apkUrl", "minsky-cockpit-0.2.1.apk")
                .put("apkSha256", SHA.toUpperCase())
                .put("apkSize", 3758717)
                .put("signingCertSha256", new JSONArray().put(CERT_COLONS))
                .put("minSdk", 24);
    }

    private static void assertRejected(JSONObject o, String expectedFragment) {
        try {
            UpdateManifest.parse(o.toString(), MANIFEST_URL);
            fail("expected rejection containing: " + expectedFragment);
        } catch (UpdateRejected e) {
            assertTrue(e.getMessage(), e.getMessage().contains(expectedFragment));
        }
    }

    @Test
    public void validManifestParsesAndNormalises() throws Exception {
        UpdateManifest m = UpdateManifest.parse(valid().toString(), MANIFEST_URL);
        assertEquals("dev.minsky.cockpit", m.packageName);
        assertEquals(4, m.versionCode);
        assertEquals("0.2.1", m.versionName);
        assertEquals(URI.create("https://cockpit.example.ts.net:8443/minsky-cockpit-0.2.1.apk"), m.apkUrl);
        assertEquals(SHA, m.apkSha256);
        assertEquals(3758717L, m.apkSize);
        assertEquals(CERT, m.signingCertSha256.get(0));
        assertEquals(24, m.minSdk);
    }

    @Test
    public void absoluteApkUrlOnTheSameOriginIsAccepted() throws Exception {
        UpdateManifest m = UpdateManifest.parse(
                valid().put("apkUrl", "https://COCKPIT.example.ts.net:8443/a/b.apk").toString(),
                MANIFEST_URL);
        assertEquals("/a/b.apk", m.apkUrl.getPath());
    }

    @Test
    public void apkUrlOnAnotherHostIsRejected() throws Exception {
        assertRejected(valid().put("apkUrl", "https://evil.example.com:8443/x.apk"), "origin");
    }

    @Test
    public void apkUrlOnAnotherPortIsRejected() throws Exception {
        assertRejected(valid().put("apkUrl", "https://cockpit.example.ts.net:9443/x.apk"), "origin");
    }

    @Test
    public void protocolRelativeApkUrlToAnotherHostIsRejected() throws Exception {
        assertRejected(valid().put("apkUrl", "//evil.example.com/x.apk"), "origin");
    }

    @Test
    public void plainHttpApkUrlIsRejected() throws Exception {
        assertRejected(valid().put("apkUrl", "http://cockpit.example.ts.net:8443/x.apk"), "https");
    }

    @Test
    public void apkUrlWithCredentialsIsRejected() throws Exception {
        assertRejected(valid().put("apkUrl", "https://u:p@cockpit.example.ts.net:8443/x.apk"), "credentials");
    }

    @Test
    public void plainHttpManifestUrlIsRejected() throws Exception {
        try {
            UpdateManifest.parse(valid().toString(), URI.create("http://cockpit.example.ts.net/update.json"));
            fail("expected rejection");
        } catch (UpdateRejected e) {
            assertTrue(e.getMessage().contains("https"));
        }
    }

    @Test
    public void malformedHashIsRejected() throws Exception {
        assertRejected(valid().put("apkSha256", "abc123"), "apkSha256");
        assertRejected(valid().put("apkSha256", SHA.substring(0, 63) + "g"), "apkSha256");
    }

    @Test
    public void malformedSignerIsRejected() throws Exception {
        assertRejected(valid().put("signingCertSha256", new JSONArray().put("nope")), "signingCertSha256[0]");
        assertRejected(valid().put("signingCertSha256", new JSONArray()), "empty");
    }

    @Test
    public void unknownSchemaIsRejected() throws Exception {
        assertRejected(valid().put("schema", 2), "schema");
    }

    @Test
    public void missingFieldIsRejected() throws Exception {
        JSONObject o = valid();
        o.remove("apkSize");
        assertRejected(o, "missing");
    }

    @Test
    public void oversizedApkIsRejected() throws Exception {
        assertRejected(valid().put("apkSize", UpdateManifest.MAX_APK_BYTES + 1), "apkSize");
        assertRejected(valid().put("apkSize", 0), "apkSize");
    }

    @Test
    public void nonPositiveVersionCodeIsRejected() throws Exception {
        assertRejected(valid().put("versionCode", 0), "versionCode");
    }

    @Test
    public void missingMinSdkIsRejected() throws Exception {
        JSONObject o = valid();
        o.remove("minSdk");
        assertRejected(o, "minSdk");
    }

    @Test
    public void malformedMinSdkIsRejected() throws Exception {
        assertRejected(valid().put("minSdk", "24"), "minSdk must be a positive integer");
        assertRejected(valid().put("minSdk", 24.5), "minSdk must be a positive integer");
        assertRejected(valid().put("minSdk", 0), "minSdk must be a positive integer");
    }

    @Test
    public void notJsonIsRejected() {
        try {
            UpdateManifest.parse("<html>", MANIFEST_URL);
            fail("expected rejection");
        } catch (UpdateRejected e) {
            assertTrue(e.getMessage().contains("JSON"));
        }
    }
}
