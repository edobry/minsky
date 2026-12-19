package dev.minsky.cockpit.update;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.HttpsURLConnection;

import dev.minsky.cockpit.BuildConfig;

/**
 * Fetches the release manifest, downloads a newer APK and stages it once every
 * check passes (mt#5465). Runs only on the job's background thread — never on
 * the launch path — so a phone that is offline or off the tailnet launches
 * exactly as before.
 */
public final class UpdateChecker {
    static final String TAG = "CockpitUpdater";
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int MAX_MANIFEST_BYTES = 64 * 1024;

    public enum Outcome { DISABLED, UP_TO_DATE, STAGED, ALREADY_STAGED, REJECTED, FAILED }

    private final Context context;
    private final UpdateStore store;

    public UpdateChecker(Context context) {
        this.context = context.getApplicationContext();
        this.store = new UpdateStore(this.context);
    }

    /** True when this build was given a manifest URL. */
    public static boolean enabled() {
        return !BuildConfig.UPDATE_MANIFEST_URL.isEmpty();
    }

    /** Runs one check; stops between steps, and before staging, once {@code cancel} is set. */
    Outcome check(Cancellation cancel) {
        if (!enabled()) return Outcome.DISABLED;
        long now = System.currentTimeMillis();
        URI manifestUrl = URI.create(BuildConfig.UPDATE_MANIFEST_URL);
        long installed = PackageFacts.installedVersionCode(context);
        store.clearStagedUpTo(installed); // installed already; drop the leftover
        try {
            String json = new String(fetch(manifestUrl, MAX_MANIFEST_BYTES), StandardCharsets.UTF_8);
            UpdateManifest m = UpdateManifest.parse(json, manifestUrl);
            try {
                UpdatePolicy.checkOffer(m, context.getPackageName(), installed, Build.VERSION.SDK_INT);
            } catch (UpdateRejected notNewer) {
                if (m.versionCode <= installed && m.packageName.equals(context.getPackageName())) {
                    synchronized (UpdateLock.STAGED) {
                        cancel.throwIfCancelled(); // a stopped job changes nothing
                        store.clearStaged();
                    }
                    store.recordCheck(now, "up to date (" + m.versionName + ")");
                    Log.i(TAG, "up to date: installed " + installed + ", latest " + m.versionCode);
                    return Outcome.UP_TO_DATE;
                }
                throw notNewer;
            }
            File target = store.stagedFile(m.versionCode);
            synchronized (UpdateLock.STAGED) {
                if (store.stagedVersionCode() == m.versionCode
                        && m.apkSha256.equals(store.stagedSha256()) && target.isFile()) {
                    try {
                        PackageFacts.verifyFile(context, m, target);
                    } catch (UpdateRejected | IOException e) {
                        // Drop it so the next check downloads a clean copy instead of
                        // failing (and offering this file) forever.
                        store.clearStagedIf(m.versionCode, m.apkSha256);
                        throw e;
                    }
                    store.recordCheck(now, "update " + m.versionName + " ready");
                    return Outcome.ALREADY_STAGED;
                }
            }
            cancel.throwIfCancelled();
            File tmp = new File(store.downloadsDir(), "download.tmp");
            try {
                download(m.apkUrl, tmp, m.apkSize, cancel);
                PackageFacts.verifyFile(context, m, tmp);
                cancel.throwIfCancelled();
                synchronized (UpdateLock.STAGED) {
                    // Re-checked under the lock: the job may have been stopped while
                    // this thread waited for an install to finish copying.
                    cancel.throwIfCancelled();
                    store.clearStaged();
                    if (!tmp.renameTo(target)) throw new IOException("could not stage the download");
                    store.stage(m, json);
                }
            } finally {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete(); // no-op once renamed
            }
            store.recordCheck(now, "update " + m.versionName + " ready");
            Log.i(TAG, "staged update " + m.versionName + " (" + m.versionCode + ")");
            return Outcome.STAGED;
        } catch (UpdateRejected e) {
            store.recordCheck(now, "rejected: " + e.getMessage());
            Log.w(TAG, "update rejected: " + e.getMessage());
            return Outcome.REJECTED;
        } catch (IOException | RuntimeException e) {
            // Offline, off the tailnet, server down: try again next time.
            store.recordCheck(now, "check failed: " + e.getClass().getSimpleName());
            Log.i(TAG, "update check failed: " + e);
            return Outcome.FAILED;
        }
    }

    private static HttpsURLConnection open(URI uri) throws IOException {
        URL url = uri.toURL();
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        if (!(c instanceof HttpsURLConnection)) {
            c.disconnect();
            throw new IOException("not an https connection");
        }
        // A redirect could leave the manifest's origin; refuse to follow any.
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(CONNECT_TIMEOUT_MS);
        c.setReadTimeout(READ_TIMEOUT_MS);
        c.setUseCaches(false);
        c.setRequestProperty("Cache-Control", "no-cache");
        return (HttpsURLConnection) c;
    }

    private static byte[] fetch(URI uri, int maxBytes) throws IOException {
        HttpsURLConnection c = open(uri);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code + " for manifest");
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    if (out.size() > maxBytes) throw new IOException("manifest too large");
                }
                return out.toByteArray();
            }
        } finally {
            c.disconnect();
        }
    }

    private static void download(URI uri, File dest, long expectedSize, Cancellation cancel)
            throws IOException {
        HttpsURLConnection c = open(uri);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code + " for APK");
            long written = 0;
            try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) {
                    cancel.throwIfCancelled();
                    written += n;
                    // Stop as soon as the server sends more than promised.
                    if (written > expectedSize) throw new IOException("APK larger than the manifest says");
                    out.write(buf, 0, n);
                }
            }
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            dest.delete();
            throw e;
        } finally {
            c.disconnect();
        }
    }
}
