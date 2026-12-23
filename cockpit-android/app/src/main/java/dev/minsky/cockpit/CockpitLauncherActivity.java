package dev.minsky.cockpit;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

import com.google.androidbrowserhelper.trusted.LauncherActivity;

import java.util.concurrent.atomic.AtomicBoolean;

import dev.minsky.cockpit.CockpitCheck.Outcome;
import dev.minsky.cockpit.update.UpdateActivity;
import dev.minsky.cockpit.update.UpdatePrompt;
import dev.minsky.cockpit.update.UpdateScheduler;

/**
 * Entry point for both the launcher icon and incoming {@code minsky://} links
 * (mt#5429). android-browser-helper's {@link LauncherActivity} does the TWA
 * work — picking a browser, verifying the origin through Digital Asset Links,
 * falling back to a Custom Tab when verification fails — and this subclass
 * decides which URL it opens, and when.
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
 *
 * <p>Reachability (mt#5898): the TWA opens only once the Cockpit has answered.
 * Until then this activity shows the launch logo itself, and if no answer comes
 * it says so and offers a retry. It keeps its own intent throughout, so a link
 * still opens its own page after a retry.
 */
public class CockpitLauncherActivity extends LauncherActivity {
    private static final String TAG = "CockpitLaunch";
    private static final String TAILSCALE_PACKAGE = "com.tailscale.ipn";

    /** Per connection attempt; see {@link CockpitCheck#run}. */
    private static final int CONNECT_TIMEOUT_MS = 5_000;
    /**
     * How long to keep listening for the reply. Longer than the deadline on
     * purpose: the message appears first, and a late answer still opens the Cockpit.
     */
    private static final int ANSWER_TIMEOUT_MS = 30_000;
    /** The longest the logo stays up, name lookup included. Then a message is shown. */
    private static final int MESSAGE_DEADLINE_MS = 6_000;

    private final Handler main = new Handler(Looper.getMainLooper());
    /** True from the moment a launch is held back until the TWA is opened. */
    private boolean waiting;
    private boolean resumed;
    private boolean messageShown;
    /** Counts checks, so a slow failure cannot overwrite the result of a later check. */
    private int attempt;

    @Override
    protected Uri getLaunchingUrl() {
        Intent intent = getIntent();
        String action = intent == null ? null : intent.getAction();
        String data = intent == null ? null : intent.getDataString();
        return Uri.parse(LinkRouter.launchUrl(BuildConfig.COCKPIT_ORIGIN, action, data));
    }

    /** Called once from onCreate. Holding the launch here hands it to {@link #onResume}. */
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
        waiting = true;
        setContentView(R.layout.activity_launch);
        return false;
    }

    /** Runs right after onCreate, and again on return from another app such as Tailscale. */
    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        if (waiting && !isFinishing()) startCheck();
    }

    @Override
    protected void onPause() {
        resumed = false;
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        waiting = false;
        main.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private void startCheck() {
        int id = ++attempt;
        long started = SystemClock.elapsedRealtime();
        main.removeCallbacksAndMessages(null);
        AtomicBoolean connected = new AtomicBoolean();
        main.postDelayed(
                () -> onOutcome(id, connected.get() ? Outcome.SLOW : Outcome.UNREACHABLE, started),
                MESSAGE_DEADLINE_MS);
        if (messageShown) showChecking();
        new Thread(() -> {
            Outcome outcome;
            try {
                outcome = CockpitCheck.run(BuildConfig.COCKPIT_ORIGIN, CONNECT_TIMEOUT_MS,
                        ANSWER_TIMEOUT_MS, () -> connected.set(true));
            } catch (RuntimeException e) {
                // A fault in the check says nothing about the Cockpit: open it as before.
                Log.w(TAG, "check failed; launching anyway", e);
                outcome = Outcome.REACHABLE;
            }
            Outcome result = outcome;
            main.post(() -> onOutcome(id, result, started));
        }, "cockpit-launch-check").start();
    }

    private void onOutcome(int id, Outcome outcome, long started) {
        // Not resumed: the user has left, and onResume checks again when they return.
        if (!waiting || !resumed || isFinishing()) return;
        // An answer is good news however late; a failure counts only for the newest check.
        if (outcome != Outcome.REACHABLE && id != attempt) return;
        Log.i(TAG, outcome + " after " + (SystemClock.elapsedRealtime() - started) + " ms");
        if (outcome == Outcome.REACHABLE) {
            open();
        } else {
            main.removeCallbacksAndMessages(null); // the deadline has nothing left to report
            showMessage(outcome);
        }
    }

    private void open() {
        waiting = false;
        main.removeCallbacksAndMessages(null);
        launchTwa();
    }

    private void showChecking() {
        Button retry = findViewById(R.id.unreachable_retry);
        retry.setEnabled(false);
        retry.setText(R.string.unreachable_checking);
    }

    private void showMessage(Outcome outcome) {
        if (!messageShown) {
            setContentView(R.layout.activity_unreachable);
            messageShown = true;
        }
        String host = CockpitCheck.host(BuildConfig.COCKPIT_ORIGIN);
        boolean tailnet = CockpitCheck.isTailnetHost(host);
        int titleText = R.string.unreachable_title;
        int bodyText = tailnet ? R.string.unreachable_body_tailnet : R.string.unreachable_body;
        if (outcome == Outcome.NOT_RUNNING) {
            titleText = R.string.not_running_title;
            bodyText = R.string.not_running_body;
        } else if (outcome == Outcome.SLOW) {
            titleText = R.string.slow_title;
            bodyText = R.string.slow_body;
        } else if (outcome == Outcome.BAD_ANSWER) {
            titleText = R.string.bad_answer_title;
            bodyText = R.string.bad_answer_body;
        }

        TextView title = findViewById(R.id.unreachable_title);
        TextView body = findViewById(R.id.unreachable_body);
        title.setText(titleText);
        body.setText(getString(bodyText, host));

        Button retry = findViewById(R.id.unreachable_retry);
        retry.setEnabled(true);
        retry.setText(R.string.unreachable_retry);
        retry.setOnClickListener(v -> startCheck());

        Button tailscale = findViewById(R.id.unreachable_tailscale);
        Intent openTailscale = tailnet && outcome == Outcome.UNREACHABLE
                ? getPackageManager().getLaunchIntentForPackage(TAILSCALE_PACKAGE) : null;
        tailscale.setVisibility(openTailscale == null ? View.GONE : View.VISIBLE);
        tailscale.setOnClickListener(v -> {
            try {
                startActivity(openTailscale);
            } catch (ActivityNotFoundException e) {
                Log.w(TAG, "Tailscale is no longer installed", e);
                tailscale.setVisibility(View.GONE);
            }
        });

        findViewById(R.id.unreachable_open).setOnClickListener(v -> open());
    }
}
