package dev.minsky.cockpit.update;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.File;

/**
 * The updater's small amount of state (mt#5465): the staged update, the
 * user's consent to unattended installs, the snooze, and the last check.
 * The staged APK lives in {@code noBackupFilesDir/updates/}, private to the app.
 */
public final class UpdateStore {
    private static final String PREFS = "cockpit_updater";
    private static final String K_STAGED_CODE = "staged_version_code";
    private static final String K_STAGED_NAME = "staged_version_name";
    private static final String K_STAGED_SHA = "staged_sha256";
    private static final String K_STAGED_MANIFEST = "staged_manifest_json";
    private static final String K_AUTO = "auto_install_consent";
    private static final String K_SNOOZE = "snoozed_until";
    private static final String K_LAST_CHECK = "last_check_at";
    private static final String K_LAST_RESULT = "last_result";
    private static final String K_NOTIFIED = "notified_version_code";
    private static final String K_NOTIF_ASKED = "notification_permission_asked";

    private final Context context;
    private final SharedPreferences prefs;

    public UpdateStore(Context context) {
        this.context = context.getApplicationContext();
        this.prefs = this.context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public File updatesDir() {
        File dir = new File(context.getNoBackupFilesDir(), "updates");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    public File stagedFile(int versionCode) {
        return new File(updatesDir(), "cockpit-" + versionCode + ".apk");
    }

    public int stagedVersionCode() {
        return prefs.getInt(K_STAGED_CODE, 0);
    }

    public String stagedVersionName() {
        return prefs.getString(K_STAGED_NAME, "");
    }

    public String stagedSha256() {
        return prefs.getString(K_STAGED_SHA, "");
    }

    /** The manifest the staged file was verified against, kept to re-verify at install time. */
    public String stagedManifestJson() {
        return prefs.getString(K_STAGED_MANIFEST, "");
    }

    public void stage(UpdateManifest m, String manifestJson) {
        prefs.edit()
                .putInt(K_STAGED_CODE, m.versionCode)
                .putString(K_STAGED_NAME, m.versionName)
                .putString(K_STAGED_SHA, m.apkSha256)
                .putString(K_STAGED_MANIFEST, manifestJson)
                .apply();
    }

    /** Where an APK is downloaded before it is verified; never touched by {@link #clearStaged}. */
    public File downloadsDir() {
        File dir = new File(context.getNoBackupFilesDir(), "downloads");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    /** Forgets the staged update and deletes its file, whatever it is. */
    public void clearStaged() {
        synchronized (UpdateLock.STAGED) {
            clearStagedLocked();
        }
    }

    /**
     * Forgets the staged update only if it is still the one identified by
     * {@code versionCode} and {@code sha256}, so a caller that judged an older
     * stage can never discard a newer one staged meanwhile.
     */
    public boolean clearStagedIf(int versionCode, String sha256) {
        synchronized (UpdateLock.STAGED) {
            if (stagedVersionCode() != versionCode || !sha256.equals(stagedSha256())) return false;
            clearStagedLocked();
            return true;
        }
    }

    /** Forgets a staged update that is not newer than {@code installedVersionCode}. */
    public void clearStagedUpTo(long installedVersionCode) {
        synchronized (UpdateLock.STAGED) {
            int code = stagedVersionCode();
            if (code != 0 && code <= installedVersionCode) clearStagedLocked();
        }
    }

    private void clearStagedLocked() {
        prefs.edit()
                .remove(K_STAGED_CODE)
                .remove(K_STAGED_NAME)
                .remove(K_STAGED_SHA)
                .remove(K_STAGED_MANIFEST)
                .apply();
        File[] files = updatesDir().listFiles();
        if (files != null) {
            for (File f : files) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    public boolean autoInstallConsented() {
        return prefs.getBoolean(K_AUTO, false);
    }

    public void setAutoInstallConsented(boolean consented) {
        prefs.edit().putBoolean(K_AUTO, consented).apply();
    }

    public long snoozedUntil() {
        return prefs.getLong(K_SNOOZE, 0L);
    }

    public void snoozeUntil(long millis) {
        prefs.edit().putLong(K_SNOOZE, millis).apply();
    }

    public long lastCheckAt() {
        return prefs.getLong(K_LAST_CHECK, 0L);
    }

    public String lastResult() {
        return prefs.getString(K_LAST_RESULT, "");
    }

    public void recordCheck(long at, String result) {
        prefs.edit().putLong(K_LAST_CHECK, at).putString(K_LAST_RESULT, result).apply();
    }

    /** The staged version the "Update available" notification was last posted for. */
    public int notifiedVersionCode() {
        return prefs.getInt(K_NOTIFIED, 0);
    }

    public void setNotifiedVersionCode(int code) {
        prefs.edit().putInt(K_NOTIFIED, code).apply();
    }

    public boolean notificationPermissionAsked() {
        return prefs.getBoolean(K_NOTIF_ASKED, false);
    }

    public void setNotificationPermissionAsked() {
        prefs.edit().putBoolean(K_NOTIF_ASKED, true).apply();
    }

    public void recordResult(String result) {
        prefs.edit().putString(K_LAST_RESULT, result).apply();
    }
}
