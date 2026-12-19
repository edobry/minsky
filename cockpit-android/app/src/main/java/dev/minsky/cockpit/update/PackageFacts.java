package dev.minsky.cockpit.update;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashSet;
import java.util.Set;

/**
 * What Android itself says about the installed app and about a downloaded APK
 * (mt#5465): package, versionCode and signing certificates. These are the
 * facts {@link UpdatePolicy#checkArchive} judges.
 */
final class PackageFacts {
    private PackageFacts() {}

    static long installedVersionCode(Context c) {
        try {
            return versionCode(c.getPackageManager().getPackageInfo(c.getPackageName(), 0));
        } catch (PackageManager.NameNotFoundException e) {
            throw new IllegalStateException("own package not found", e);
        }
    }

    static String installedVersionName(Context c) {
        try {
            String name = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
            return name == null ? "" : name;
        } catch (PackageManager.NameNotFoundException e) {
            return "";
        }
    }

    static Set<String> installedSigners(Context c) {
        try {
            PackageInfo info = c.getPackageManager().getPackageInfo(c.getPackageName(), signingFlags());
            return signers(info);
        } catch (PackageManager.NameNotFoundException e) {
            throw new IllegalStateException("own package not found", e);
        }
    }

    /** Android's reading of an APK on disk, or null if it cannot parse it. */
    static PackageInfo archiveInfo(Context c, File apk) {
        return c.getPackageManager().getPackageArchiveInfo(apk.getAbsolutePath(), signingFlags());
    }

    /**
     * Runs every archive check on a file: size, SHA-256, package, versionCode, signer.
     * Used when staging a download and again just before installing it.
     */
    static void verifyFile(Context c, UpdateManifest m, File apk) throws UpdateRejected, IOException {
        String sha;
        try (InputStream in = new FileInputStream(apk)) {
            sha = UpdatePolicy.sha256Hex(in);
        }
        PackageInfo info = archiveInfo(c, apk);
        UpdatePolicy.checkArchive(
                m,
                sha,
                apk.length(),
                info == null ? null : info.packageName,
                info == null ? -1 : versionCode(info),
                info == null ? new HashSet<>() : signers(info),
                installedSigners(c));
    }

    @SuppressWarnings("deprecation")
    private static int signingFlags() {
        return Build.VERSION.SDK_INT >= 28
                ? PackageManager.GET_SIGNING_CERTIFICATES
                : PackageManager.GET_SIGNATURES;
    }

    @SuppressWarnings("deprecation")
    static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Set<String> signers(PackageInfo info) {
        Signature[] sigs;
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo si = info.signingInfo;
            // The CURRENT signer(s) of the APK contents. With key rotation this is
            // the newest key, which is the one an update must carry.
            sigs = si == null ? null : si.getApkContentsSigners();
        } else {
            sigs = info.signatures;
        }
        Set<String> out = new HashSet<>();
        if (sigs != null) {
            for (Signature s : sigs) out.add(UpdatePolicy.sha256Hex(s.toByteArray()));
        }
        return out;
    }
}
