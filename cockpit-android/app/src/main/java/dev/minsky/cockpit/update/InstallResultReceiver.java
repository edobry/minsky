package dev.minsky.cockpit.update;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.util.Log;

/**
 * Status of an UNATTENDED install (mt#5465). If Android wants the user to
 * confirm after all, the session is abandoned and the update stays staged: the
 * "Update available" notification and launch prompt offer it instead. Not
 * exported.
 */
public final class InstallResultReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        UpdateStore store = new UpdateStore(context);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            int sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
            if (sessionId != -1) {
                try {
                    context.getPackageManager().getPackageInstaller().abandonSession(sessionId);
                } catch (SecurityException e) {
                    Log.w(UpdateChecker.TAG, "could not abandon session " + sessionId, e);
                }
            }
            store.recordResult("unattended install needs confirmation; will prompt on launch");
            Log.i(UpdateChecker.TAG, "unattended install needs user action; left staged");
            UpdateNotifier.notifyStaged(context);
            return;
        }
        String result = UpdateInstaller.describe(status, message);
        store.recordResult("unattended: " + result);
        Log.i(UpdateChecker.TAG, "unattended install result: " + result);
    }
}
