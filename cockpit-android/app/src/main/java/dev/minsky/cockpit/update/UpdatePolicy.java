package dev.minsky.cockpit.update;

import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Every decision the updater makes, as pure functions (mt#5465). The Android
 * classes gather facts — the installed version, the device SDK, the signers
 * Android reads from an APK — and ask this class what to do with them, so each
 * rule is covered by plain JVM tests.
 */
public final class UpdatePolicy {
    static final String VIEW = "android.intent.action.VIEW";
    static final String MAIN = "android.intent.action.MAIN";

    /** How long "Not now" keeps the prompt away. */
    public static final long SNOOZE_MILLIS = 24L * 60 * 60 * 1000;

    /** A launch asks for a fresh check only if the last one is older than this. */
    public static final long LAUNCH_CHECK_MIN_AGE_MILLIS = 60L * 60 * 1000;

    private UpdatePolicy() {}

    /**
     * Is this manifest an update THIS install should take? Checked before
     * anything is downloaded.
     */
    public static void checkOffer(
            UpdateManifest m, String ownPackage, long installedVersionCode, int deviceSdk)
            throws UpdateRejected {
        if (!m.packageName.equals(ownPackage)) {
            throw new UpdateRejected(
                    "manifest is for " + m.packageName + ", this app is " + ownPackage);
        }
        if (m.versionCode <= installedVersionCode) {
            throw new UpdateRejected(
                    "manifest versionCode " + m.versionCode + " is not newer than installed "
                            + installedVersionCode);
        }
        if (m.minSdk > deviceSdk) {
            throw new UpdateRejected(
                    "update needs Android SDK " + m.minSdk + ", device is " + deviceSdk);
        }
    }

    /**
     * Checks the downloaded file against the manifest and the installed app. All
     * of it must hold before the file is staged, and again before it is installed.
     *
     * @param actualSha256      SHA-256 of the bytes on disk, lowercase hex
     * @param actualSize        byte length on disk
     * @param archivePackage    package name Android parsed from the APK, or null if it could not
     * @param archiveSigners    SHA-256s of the APK's signing certificates, any hex form
     * @param installedSigners  SHA-256s of the INSTALLED app's signing certificates
     */
    public static void checkArchive(
            UpdateManifest m,
            String actualSha256,
            long actualSize,
            String archivePackage,
            long archiveVersionCode,
            Set<String> archiveSigners,
            Set<String> installedSigners)
            throws UpdateRejected {
        if (actualSize != m.apkSize) {
            throw new UpdateRejected("download is " + actualSize + " bytes, manifest says " + m.apkSize);
        }
        if (!m.apkSha256.equals(actualSha256 == null ? "" : actualSha256.toLowerCase(Locale.ROOT))) {
            throw new UpdateRejected("download SHA-256 does not match the manifest");
        }
        if (archivePackage == null) {
            throw new UpdateRejected("Android could not parse the downloaded APK");
        }
        if (!m.packageName.equals(archivePackage)) {
            throw new UpdateRejected("APK is package " + archivePackage + ", manifest says " + m.packageName);
        }
        if (archiveVersionCode != m.versionCode) {
            throw new UpdateRejected(
                    "APK versionCode " + archiveVersionCode + ", manifest says " + m.versionCode);
        }
        Set<String> archive = normalize(archiveSigners, "APK signer");
        Set<String> installed = normalize(installedSigners, "installed signer");
        if (archive.isEmpty()) throw new UpdateRejected("APK has no signing certificate");
        if (installed.isEmpty()) throw new UpdateRejected("installed app has no signing certificate");
        // The trust anchor: the update must be signed by exactly the key that
        // signed the app already on the phone. Android enforces this too; this
        // check makes a mismatch fail BEFORE the installer, with a clear reason.
        if (!archive.equals(installed)) {
            throw new UpdateRejected("APK signer does not match the installed app's signer");
        }
        if (!new HashSet<>(m.signingCertSha256).containsAll(archive)) {
            throw new UpdateRejected("APK signer is not listed in the manifest");
        }
    }

    /**
     * Show the "Update available" screen on this launch? Only for the launcher
     * icon: a {@code minsky://} link always goes straight to the Cockpit.
     */
    public static boolean shouldPrompt(
            String action,
            int stagedVersionCode,
            long installedVersionCode,
            long snoozedUntilMillis,
            long nowMillis) {
        if (!MAIN.equals(action)) return false;
        if (stagedVersionCode <= installedVersionCode) return false;
        return nowMillis >= snoozedUntilMillis;
    }

    /** Should a launch ask for a check now (it never runs one itself)? */
    public static boolean launchCheckDue(long lastCheckMillis, long nowMillis) {
        return lastCheckMillis <= 0
                || nowMillis < lastCheckMillis
                || nowMillis - lastCheckMillis >= LAUNCH_CHECK_MIN_AGE_MILLIS;
    }

    /**
     * May the background job install without anyone watching? Requires the
     * user's explicit consent, Android 12+ (the first version that lets an app
     * update itself without a confirmation dialog), the "install unknown apps"
     * permission, and the screen off, so the app is never replaced mid-use.
     */
    public static boolean mayInstallUnattended(
            boolean consented, int deviceSdk, boolean canRequestInstalls, boolean screenOn) {
        return consented && deviceSdk >= 31 && canRequestInstalls && !screenOn;
    }

    public static String sha256Hex(InputStream in) throws IOException {
        MessageDigest md;
        try {
            md = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError("SHA-256 unavailable", e);
        }
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) != -1) md.update(buf, 0, n);
        return toHex(md.digest());
    }

    public static String sha256Hex(byte[] bytes) {
        try {
            return toHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError("SHA-256 unavailable", e);
        }
    }

    public static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return sb.toString();
    }

    private static Set<String> normalize(Set<String> in, String what) throws UpdateRejected {
        Set<String> out = new HashSet<>();
        if (in == null) return out;
        for (String s : in) out.add(UpdateManifest.hex64(s, what));
        return out;
    }
}
