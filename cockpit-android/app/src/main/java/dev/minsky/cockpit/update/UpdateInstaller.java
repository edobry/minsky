package dev.minsky.cockpit.update;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.io.FileOutputStream;

import dev.minsky.cockpit.BuildConfig;

/**
 * Hands a staged, verified APK to Android's {@link PackageInstaller} (mt#5465).
 * The staged file is first copied to a private snapshot under {@link UpdateLock},
 * and that snapshot (which nothing else writes or deletes) is the file verified
 * and then streamed, so the bytes Android receives are the bytes just checked.
 */
public final class UpdateInstaller {
    private static final String TAG = UpdateChecker.TAG;
    public static final String EXTRA_UNATTENDED = "dev.minsky.cockpit.update.UNATTENDED";

    private UpdateInstaller() {}

    /** Whether Android lets this app ask to install packages ("Install unknown apps"). */
    public static boolean canRequestInstalls(Context c) {
        return Build.VERSION.SDK_INT < 26 || c.getPackageManager().canRequestPackageInstalls();
    }

    /**
     * The system screen where the user grants "Install unknown apps" to this app.
     * Before Android 8 that is one device-wide switch under Security.
     */
    public static Intent installPermissionSettings(Context c) {
        if (Build.VERSION.SDK_INT < 26) return new Intent(Settings.ACTION_SECURITY_SETTINGS);
        return new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + c.getPackageName()));
    }

    /** The private install page the manifest lives on, for a manual download. */
    public static Uri installPage() {
        return Uri.parse(URI.create(BuildConfig.UPDATE_MANIFEST_URL).resolve("./").toString());
    }

    /** Re-checked right before commit; false abandons the session and leaves the update staged. */
    public interface Gate {
        boolean stillAllowed();
    }

    private static final Gate ALWAYS = () -> true;

    /** Attended install: the user just tapped Update. */
    public static boolean install(Context context, PendingIntent statusTarget)
            throws UpdateRejected, IOException {
        return install(context, statusTarget, false, ALWAYS);
    }

    /**
     * Re-verifies the staged update and commits an install session.
     *
     * @param statusTarget where Android reports progress: an activity (attended
     *                     install, which can show the confirmation dialog) or
     *                     the result receiver (unattended)
     * @param unattended   ask Android not to show a dialog (Android 12+; honoured
     *                     only when this app installed the current copy)
     * @param gate         checked again just before commit
     * @return true if committed; false if the gate closed (session abandoned)
     * @throws UpdateRejected if the update fails a check; the installer has
     *         already discarded that stage (and only that stage)
     */
    public static boolean install(
            Context context, PendingIntent statusTarget, boolean unattended, Gate gate)
            throws UpdateRejected, IOException {
        UpdateStore store = new UpdateStore(context);
        File apk = new File(snapshotDir(context), "install-" + System.nanoTime() + ".apk");
        UpdateManifest m;
        try {
            synchronized (UpdateLock.STAGED) {
                int code = store.stagedVersionCode();
                if (code == 0) throw new UpdateRejected("no update is staged");
                m = UpdateManifest.parse(
                        store.stagedManifestJson(), URI.create(BuildConfig.UPDATE_MANIFEST_URL));
                File staged = store.stagedFile(code);
                if (!staged.isFile()) {
                    store.clearStaged(); // under the lock, so this is the stage just read
                    throw new UpdateRejected("staged file is missing");
                }
                copy(staged, apk);
            }
            try {
                UpdatePolicy.checkOffer(
                        m, context.getPackageName(), PackageFacts.installedVersionCode(context),
                        Build.VERSION.SDK_INT);
                PackageFacts.verifyFile(context, m, apk);
            } catch (UpdateRejected e) {
                // Drop the rejected stage only if a newer one has not replaced it meanwhile.
                store.clearStagedIf(m.versionCode, m.apkSha256);
                throw e;
            }
            return commit(context, m, apk, statusTarget, unattended, gate);
        } finally {
            //noinspection ResultOfMethodCallIgnored
            apk.delete();
        }
    }

    private static void copy(File from, File to) throws IOException {
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        }
    }

    private static File snapshotDir(Context context) {
        File dir = new File(context.getNoBackupFilesDir(), "install-snapshots");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    private static boolean commit(Context context, UpdateManifest m, File apk,
            PendingIntent statusTarget, boolean unattended, Gate gate) throws IOException {

        PackageInstaller pi = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= 31) {
            params.setRequireUserAction(unattended
                    ? PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED
                    : PackageInstaller.SessionParams.USER_ACTION_UNSPECIFIED);
        }
        int sessionId = pi.createSession(params);
        try (PackageInstaller.Session session = pi.openSession(sessionId)) {
            try (InputStream in = new FileInputStream(apk);
                    OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                session.fsync(out);
            }
            if (!gate.stillAllowed()) {
                pi.abandonSession(sessionId);
                Log.i(TAG, "install of " + m.versionName + " not committed: conditions changed");
                return false;
            }
            IntentSender sender = statusTarget.getIntentSender();
            session.commit(sender);
            Log.i(TAG, "install committed for " + m.versionName + (unattended ? " (unattended)" : ""));
            return true;
        } catch (IOException | RuntimeException e) {
            pi.abandonSession(sessionId);
            throw e;
        }
    }

    /** PendingIntent flags for a status target: PackageInstaller fills in extras, so it must be mutable. */
    public static int statusFlags() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        return flags;
    }

    /** Human-readable status for the prompt and the log. */
    public static String describe(int status, String message) {
        switch (status) {
            case PackageInstaller.STATUS_SUCCESS:
                return "installed";
            case PackageInstaller.STATUS_FAILURE_ABORTED:
                return "install cancelled";
            case PackageInstaller.STATUS_FAILURE_BLOCKED:
                return "install blocked by the device";
            case PackageInstaller.STATUS_FAILURE_CONFLICT:
                return "install conflicts with the installed app";
            case PackageInstaller.STATUS_FAILURE_INCOMPATIBLE:
                return "update is incompatible with this device";
            case PackageInstaller.STATUS_FAILURE_INVALID:
                return "update file is invalid";
            case PackageInstaller.STATUS_FAILURE_STORAGE:
                return "not enough storage";
            default:
                return "install failed" + (message == null ? "" : ": " + message);
        }
    }

    /** Builds an Intent for the result receiver so an unattended commit can report back. */
    static Intent receiverIntent(Context c) {
        return new Intent(c, InstallResultReceiver.class)
                .setPackage(c.getPackageName())
                .putExtra(EXTRA_UNATTENDED, true);
    }
}
