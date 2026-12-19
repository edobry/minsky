package dev.minsky.cockpit.update;

import android.app.PendingIntent;
import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The updater's only worker (mt#5465): checks the manifest, stages a verified
 * update, and installs it unattended when {@link UpdatePolicy#mayInstallUnattended}
 * allows. Scheduled by {@link UpdateScheduler}; JobScheduler runs it only when
 * the device has a network.
 */
public final class UpdateJobService extends JobService {
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    @Override
    public boolean onStartJob(JobParameters params) {
        EXECUTOR.execute(() -> {
            try {
                runOnce(getApplicationContext());
            } catch (RuntimeException e) {
                Log.w(UpdateChecker.TAG, "update job failed", e);
            } finally {
                jobFinished(params, false);
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false; // the periodic job will run again
    }

    static void runOnce(Context context) {
        UpdateChecker.Outcome outcome = new UpdateChecker(context).check();
        Log.i(UpdateChecker.TAG, "check outcome: " + outcome);
        if (outcome != UpdateChecker.Outcome.STAGED && outcome != UpdateChecker.Outcome.ALREADY_STAGED) {
            return;
        }
        UpdateStore store = new UpdateStore(context);
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        boolean screenOn = pm == null || pm.isInteractive();
        boolean may = UpdatePolicy.mayInstallUnattended(
                store.autoInstallConsented(),
                Build.VERSION.SDK_INT,
                UpdateInstaller.canRequestInstalls(context),
                screenOn);
        if (!may) {
            Log.i(UpdateChecker.TAG, "update staged; unattended install not allowed now (consent="
                    + store.autoInstallConsented() + ", sdk=" + Build.VERSION.SDK_INT
                    + ", canInstall=" + UpdateInstaller.canRequestInstalls(context)
                    + ", screenOn=" + screenOn + ")");
            UpdateNotifier.notifyStaged(context);
            return;
        }
        try {
            PendingIntent target = PendingIntent.getBroadcast(
                    context, 1, UpdateInstaller.receiverIntent(context), UpdateInstaller.statusFlags());
            UpdateInstaller.install(context, target, true);
        } catch (UpdateRejected e) {
            store.clearStaged();
            store.recordResult("rejected at install: " + e.getMessage());
            Log.w(UpdateChecker.TAG, "staged update rejected at install: " + e.getMessage());
        } catch (Exception e) {
            store.recordResult("unattended install failed: " + e.getClass().getSimpleName());
            Log.w(UpdateChecker.TAG, "unattended install failed", e);
        }
    }
}
