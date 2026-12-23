package dev.minsky.cockpit.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

import org.junit.Test;

/** JVM tests for every updater decision (mt#5465). */
public class UpdatePolicyTest {
    private static final String PKG = "dev.minsky.cockpit";
    private static final String OTHER_CERT =
            "aa00000000000000000000000000000000000000000000000000000000000000";

    private static UpdateManifest manifest() throws Exception {
        return UpdateManifest.parse(UpdateManifestTest.valid().toString(), UpdateManifestTest.MANIFEST_URL);
    }

    private static Set<String> set(String... s) {
        return new HashSet<>(java.util.Arrays.asList(s));
    }

    private interface Check {
        void run() throws Exception;
    }

    private static void assertRejected(Check c, String fragment) throws Exception {
        try {
            c.run();
            fail("expected rejection containing: " + fragment);
        } catch (UpdateRejected e) {
            assertTrue(e.getMessage(), e.getMessage().contains(fragment));
        }
    }

    // --- offer ---

    @Test
    public void newerOfferForThisAppIsAccepted() throws Exception {
        UpdatePolicy.checkOffer(manifest(), PKG, 3, 34);
    }

    @Test
    public void offerForAnotherPackageIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> UpdatePolicy.checkOffer(m, "com.example.other", 3, 34), "manifest is for");
    }

    @Test
    public void sameOrOlderVersionIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> UpdatePolicy.checkOffer(m, PKG, 4, 34), "not newer");
        assertRejected(() -> UpdatePolicy.checkOffer(m, PKG, 9, 34), "not newer");
    }

    @Test
    public void minSdkAboveDeviceIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> UpdatePolicy.checkOffer(m, PKG, 3, 23), "needs Android SDK 24");
    }

    // --- archive ---

    private static void archive(UpdateManifest m, String sha, long size, String pkg, long code,
            Set<String> apkSigners, Set<String> installed) throws Exception {
        UpdatePolicy.checkArchive(m, sha, size, pkg, code, apkSigners, installed);
    }

    @Test
    public void matchingArchiveIsAccepted() throws Exception {
        UpdateManifest m = manifest();
        // Signers in a different hex form than the manifest still match.
        archive(m, UpdateManifestTest.SHA, 3758717, PKG, 4,
                set(UpdateManifestTest.CERT_COLONS), set(UpdateManifestTest.CERT.toUpperCase()));
    }

    @Test
    public void sizeMismatchIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758716, PKG, 4,
                set(UpdateManifestTest.CERT), set(UpdateManifestTest.CERT)), "bytes");
    }

    @Test
    public void hashMismatchIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, OTHER_CERT, 3758717, PKG, 4,
                set(UpdateManifestTest.CERT), set(UpdateManifestTest.CERT)), "SHA-256 does not match");
    }

    @Test
    public void unparseableArchiveIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, null, -1,
                Collections.emptySet(), set(UpdateManifestTest.CERT)), "could not parse");
    }

    @Test
    public void archiveForAnotherPackageIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, "com.example.other", 4,
                set(UpdateManifestTest.CERT), set(UpdateManifestTest.CERT)), "APK is package");
    }

    @Test
    public void archiveVersionDifferentFromManifestIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, PKG, 5,
                set(UpdateManifestTest.CERT), set(UpdateManifestTest.CERT)), "APK versionCode");
    }

    @Test
    public void archiveSignedByAnotherKeyIsRejectedEvenIfTheManifestListsIt() throws Exception {
        UpdateManifest m = UpdateManifest.parse(UpdateManifestTest.valid()
                .put("signingCertSha256", new org.json.JSONArray().put(OTHER_CERT).put(UpdateManifestTest.CERT))
                .toString(), UpdateManifestTest.MANIFEST_URL);
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, PKG, 4,
                set(OTHER_CERT), set(UpdateManifestTest.CERT)), "does not match the installed");
    }

    @Test
    public void archiveSignerNotListedInManifestIsRejected() throws Exception {
        UpdateManifest m = UpdateManifest.parse(UpdateManifestTest.valid()
                .put("signingCertSha256", new org.json.JSONArray().put(OTHER_CERT))
                .toString(), UpdateManifestTest.MANIFEST_URL);
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, PKG, 4,
                set(UpdateManifestTest.CERT), set(UpdateManifestTest.CERT)), "not listed");
    }

    @Test
    public void extraSignerOnTheArchiveIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, PKG, 4,
                set(UpdateManifestTest.CERT, OTHER_CERT), set(UpdateManifestTest.CERT)), "does not match");
    }

    @Test
    public void unsignedArchiveIsRejected() throws Exception {
        UpdateManifest m = manifest();
        assertRejected(() -> archive(m, UpdateManifestTest.SHA, 3758717, PKG, 4,
                Collections.emptySet(), set(UpdateManifestTest.CERT)), "no signing certificate");
    }

    // --- prompt, cadence, unattended ---

    @Test
    public void promptOnlyOnLauncherLaunchWithANewerStagedUpdate() {
        long now = 1_000_000L;
        assertTrue(UpdatePolicy.shouldPrompt(UpdatePolicy.MAIN, 4, 3, 0, now));
        assertFalse("deep links never prompt", UpdatePolicy.shouldPrompt(UpdatePolicy.VIEW, 4, 3, 0, now));
        assertFalse(UpdatePolicy.shouldPrompt(null, 4, 3, 0, now));
        assertFalse("nothing newer staged", UpdatePolicy.shouldPrompt(UpdatePolicy.MAIN, 3, 3, 0, now));
        assertFalse("nothing staged", UpdatePolicy.shouldPrompt(UpdatePolicy.MAIN, 0, 3, 0, now));
        assertFalse("snoozed", UpdatePolicy.shouldPrompt(UpdatePolicy.MAIN, 4, 3, now + 1, now));
        assertTrue("snooze over", UpdatePolicy.shouldPrompt(UpdatePolicy.MAIN, 4, 3, now, now));
    }

    @Test
    public void launchCheckIsRateLimited() {
        long hour = UpdatePolicy.LAUNCH_CHECK_MIN_AGE_MILLIS;
        assertTrue(UpdatePolicy.launchCheckDue(0, 5 * hour));
        assertFalse(UpdatePolicy.launchCheckDue(5 * hour, 5 * hour + hour - 1));
        assertTrue(UpdatePolicy.launchCheckDue(5 * hour, 6 * hour));
        assertTrue("clock went backwards", UpdatePolicy.launchCheckDue(5 * hour, 4 * hour));
    }

    @Test
    public void unattendedInstallNeedsConsentAndroid12PermissionAndScreenOff() {
        assertTrue(UpdatePolicy.mayInstallUnattended(true, 31, true, false));
        assertFalse("no consent", UpdatePolicy.mayInstallUnattended(false, 34, true, false));
        assertFalse("Android 11", UpdatePolicy.mayInstallUnattended(true, 30, true, false));
        assertFalse("no permission", UpdatePolicy.mayInstallUnattended(true, 34, false, false));
        assertFalse("in use", UpdatePolicy.mayInstallUnattended(true, 34, true, true));
    }

    @Test
    public void sha256MatchesAKnownVector() throws Exception {
        String abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assertEquals(abc, UpdatePolicy.sha256Hex("abc".getBytes(StandardCharsets.US_ASCII)));
        assertEquals(abc, UpdatePolicy.sha256Hex(
                new ByteArrayInputStream("abc".getBytes(StandardCharsets.US_ASCII))));
    }
}
