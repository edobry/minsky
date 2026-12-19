package dev.minsky.cockpit.update;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.TextView;

import dev.minsky.cockpit.CockpitLauncherActivity;
import dev.minsky.cockpit.R;

/**
 * The "Update available" prompt (mt#5465). Reached only from a launcher-icon
 * launch with a verified update staged. Every way out — Not now, Back, a
 * failure — continues to the Cockpit, so the prompt can delay a launch by one
 * tap but never block it. Not exported.
 */
public final class UpdateActivity extends Activity {
    static final String ACTION_STATUS = "dev.minsky.cockpit.update.STATUS";
    private static final String TAG = UpdateChecker.TAG;
    private static final int REQ_NOTIFICATIONS = 1;

    private UpdateStore store;
    private TextView title;
    private TextView body;
    private CheckBox auto;
    private Button primary;
    private Button secondary;
    private Button tertiary;
    private boolean awaitingPermission;
    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        store = new UpdateStore(this);
        if (store.stagedVersionCode() <= PackageFacts.installedVersionCode(this)) {
            continueToCockpit();
            return;
        }
        setContentView(R.layout.activity_update);
        title = findViewById(R.id.update_title);
        body = findViewById(R.id.update_body);
        auto = findViewById(R.id.update_auto);
        primary = findViewById(R.id.update_primary);
        secondary = findViewById(R.id.update_secondary);
        tertiary = findViewById(R.id.update_tertiary);
        auto.setChecked(store.autoInstallConsented());
        showOffer();
        if (ACTION_STATUS.equals(getIntent().getAction())) onStatus(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (ACTION_STATUS.equals(intent.getAction())) onStatus(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Back from the "Install unknown apps" setting: carry on if it was granted.
        if (awaitingPermission && UpdateInstaller.canRequestInstalls(this)) {
            awaitingPermission = false;
            startInstall();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        notNow();
    }

    private void showOffer() {
        title.setText(R.string.update_title);
        body.setText(getString(R.string.update_body, store.stagedVersionName(),
                PackageFacts.installedVersionName(this)));
        auto.setVisibility(View.VISIBLE);
        setButton(primary, R.string.update_now, v -> onUpdate());
        setButton(secondary, R.string.update_not_now, v -> {
            store.setAutoInstallConsented(auto.isChecked());
            notNow();
        });
        tertiary.setVisibility(View.GONE);
    }

    private void onUpdate() {
        store.setAutoInstallConsented(auto.isChecked());
        if (UpdateInstaller.canRequestInstalls(this)) {
            startInstall();
        } else {
            showNeedsPermission();
        }
    }

    private void showNeedsPermission() {
        title.setText(R.string.update_permission_title);
        body.setText(R.string.update_permission_body);
        auto.setVisibility(View.GONE);
        setButton(primary, R.string.update_open_settings, v -> {
            awaitingPermission = true;
            try {
                startActivity(UpdateInstaller.installPermissionSettings(this));
            } catch (ActivityNotFoundException e) {
                awaitingPermission = false;
                openInstallPage();
            }
        });
        setButton(secondary, R.string.update_not_now, v -> notNow());
        setButton(tertiary, R.string.update_install_page, v -> openInstallPage());
    }

    private void startInstall() {
        title.setText(R.string.update_installing_title);
        body.setText(getString(R.string.update_installing_body, store.stagedVersionName()));
        auto.setVisibility(View.GONE);
        primary.setEnabled(false);
        secondary.setEnabled(false);
        tertiary.setVisibility(View.GONE);
        Intent status = new Intent(this, UpdateActivity.class)
                .setAction(ACTION_STATUS)
                .setPackage(getPackageName());
        PendingIntent target = PendingIntent.getActivity(this, 0, status, UpdateInstaller.statusFlags());
        new Thread(() -> {
            try {
                UpdateInstaller.install(getApplicationContext(), target, false);
            } catch (UpdateRejected e) {
                Log.w(TAG, "staged update rejected at install: " + e.getMessage());
                store.clearStaged();
                main.post(() -> showFailed(getString(R.string.update_failed_rejected)));
            } catch (Exception e) {
                Log.w(TAG, "install failed", e);
                main.post(() -> showFailed(e.getClass().getSimpleName()));
            }
        }, "cockpit-update-install").start();
    }

    private void onStatus(Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = confirmIntent(intent);
            if (confirm != null) {
                try {
                    startActivity(confirm);
                    return;
                } catch (ActivityNotFoundException e) {
                    Log.w(TAG, "no installer confirmation screen", e);
                }
            }
            showFailed(getString(R.string.update_failed_generic));
            return;
        }
        String result = UpdateInstaller.describe(status, message);
        store.recordResult("attended: " + result);
        Log.i(TAG, "attended install result: " + result);
        if (status == PackageInstaller.STATUS_SUCCESS) {
            body.setText(R.string.update_done);
            return;
        }
        showFailed(result);
    }

    @SuppressWarnings("deprecation")
    private static Intent confirmIntent(Intent statusIntent) {
        return Build.VERSION.SDK_INT >= 33
                ? statusIntent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
                : statusIntent.getParcelableExtra(Intent.EXTRA_INTENT);
    }

    private void showFailed(String reason) {
        title.setText(R.string.update_failed_title);
        body.setText(getString(R.string.update_failed_body, reason));
        auto.setVisibility(View.GONE);
        primary.setEnabled(true);
        secondary.setEnabled(true);
        setButton(primary, R.string.update_continue, v -> notNow());
        if (store.stagedVersionCode() > 0) {
            setButton(secondary, R.string.update_retry, v -> onUpdate());
        } else {
            secondary.setVisibility(View.GONE);
        }
        setButton(tertiary, R.string.update_install_page, v -> openInstallPage());
    }

    private void openInstallPage() {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, UpdateInstaller.installPage())
                    .addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException e) {
            Log.w(TAG, "no browser for the install page", e);
        }
    }

    /**
     * Snoozes the prompt for a day and opens the Cockpit. The first time an
     * update is deferred without automatic installs, asks (once) for permission
     * to post the "Update available" notification, which is how a later update
     * is announced while the Cockpit stays open.
     */
    private void notNow() {
        store.snoozeUntil(System.currentTimeMillis() + UpdatePolicy.SNOOZE_MILLIS);
        if (Build.VERSION.SDK_INT >= 33
                && !store.autoInstallConsented()
                && !store.notificationPermissionAsked()
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            store.setNotificationPermissionAsked();
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
            return;
        }
        continueToCockpit();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFICATIONS) continueToCockpit();
    }

    private void continueToCockpit() {
        startActivity(new Intent(this, CockpitLauncherActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER));
        finish();
    }

    private static void setButton(Button b, int text, View.OnClickListener l) {
        b.setVisibility(View.VISIBLE);
        b.setEnabled(true);
        b.setText(text);
        b.setOnClickListener(l);
    }
}
