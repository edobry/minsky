package dev.minsky.cockpit;

import android.content.Intent;
import android.net.Uri;

import com.google.androidbrowserhelper.trusted.LauncherActivity;

/**
 * Entry point for both the launcher icon and incoming {@code minsky://} links
 * (mt#5429). android-browser-helper's {@link LauncherActivity} does the TWA
 * work — picking a browser, verifying the origin through Digital Asset Links,
 * falling back to a Custom Tab when verification fails — and this subclass
 * only decides which URL it opens.
 *
 * <p>Cold and warm starts take the same path: every incoming link creates a
 * new instance of this activity, which launches the TWA with the new URL; the
 * browser reuses the existing TWA session, so the new destination replaces
 * the previous one instead of stacking a second Cockpit.
 */
public class CockpitLauncherActivity extends LauncherActivity {
    @Override
    protected Uri getLaunchingUrl() {
        Intent intent = getIntent();
        String action = intent == null ? null : intent.getAction();
        String data = intent == null ? null : intent.getDataString();
        return Uri.parse(LinkRouter.launchUrl(BuildConfig.COCKPIT_ORIGIN, action, data));
    }
}
