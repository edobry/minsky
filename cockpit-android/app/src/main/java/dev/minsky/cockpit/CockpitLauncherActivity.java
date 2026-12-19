package dev.minsky.cockpit;

import android.content.Intent;
import android.net.Uri;
import android.util.Log;

import com.google.androidbrowserhelper.trusted.LauncherActivity;

import dev.minsky.cockpit.update.UpdateActivity;
import dev.minsky.cockpit.update.UpdatePrompt;
import dev.minsky.cockpit.update.UpdateScheduler;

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
 *
 * <p>Updates (mt#5465): every launch registers the background update check,
 * which does no network work here. A launcher-icon launch with a verified
 * update already staged shows the "Update available" prompt instead of the
 * TWA; a {@code minsky://} link never does. Any failure in that path falls
 * through to the normal launch.
 */
public class CockpitLauncherActivity extends LauncherActivity {
    @Override
    protected Uri getLaunchingUrl() {
        Intent intent = getIntent();
        String action = intent == null ? null : intent.getAction();
        String data = intent == null ? null : intent.getDataString();
        return Uri.parse(LinkRouter.launchUrl(BuildConfig.COCKPIT_ORIGIN, action, data));
    }

    @Override
    protected boolean shouldLaunchImmediately() {
        try {
            UpdateScheduler.onLaunch(this);
            if (UpdatePrompt.shouldShow(this, getIntent())) {
                startActivity(new Intent(this, UpdateActivity.class));
                finish();
                return false;
            }
        } catch (RuntimeException e) {
            Log.w("CockpitUpdater", "update prompt check failed; launching normally", e);
        }
        return true;
    }
}
