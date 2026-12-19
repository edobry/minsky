package dev.minsky.cockpit.update;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * After this app is updated (by the updater or by hand), drop the downloaded
 * file and clear the snooze, then re-register the periodic check (mt#5465).
 */
public final class PackageReplacedReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) return;
        UpdateStore store = new UpdateStore(context);
        long installed = PackageFacts.installedVersionCode(context);
        if (store.stagedVersionCode() <= installed) store.clearStaged();
        store.snoozeUntil(0L);
        UpdateNotifier.cancel(context);
        store.recordResult("now running " + PackageFacts.installedVersionName(context));
        Log.i(UpdateChecker.TAG, "package replaced; now versionCode " + installed);
        UpdateScheduler.onLaunch(context);
    }
}
