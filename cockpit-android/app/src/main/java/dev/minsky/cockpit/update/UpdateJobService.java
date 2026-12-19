package dev.minsky.cockpit.update;

import android.app.PendingIntent;
import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;

import java.io.InterruptedIOException;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * The updater's only worker (mt#5465): checks the manifest, stages a verified
 * update, and installs it unattended when {@link UpdatePolicy#mayInstallUnattended}
 * allows. Scheduled by {@link UpdateScheduler}; JobScheduler runs it only when
 * the device has a network, and {@link #onStopJob} cancels a run that is queued
 * or in flight, so a stopped job never stages or installs.
 */
public final class UpdateJobService extends JobService {
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    private static final class Run {
        final Cancellation cancel = new Cancellation();
        volatile Future<?> future;
    }

    private final Map<Integer, Run> runs = new ConcurrentHashMap<>();

    @Override
    public boolean onStartJob(JobParameters params) {
        Run run = new Run();
        runs.put(params.getJobId(), run);
        run.future = EXECUTOR.submit(() -> {
            try {
                if (!run.cancel.isCancelled()) runOnce(getApplicationContext(), run.cancel);
            } catch (RuntimeException e) {
                Log.w(UpdateChecker.TAG, "update job failed", e);
            } finally {
                if (runs.remove(params.getJobId(), run) && !run.cancel.isCancelled()) {
                    jobFinished(params, false);
                }
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        Run run = runs.remove(params.getJobId());
        if (run != null) {
            run.cancel.cancel();
            Future<?> f = run.future;
            if (f != null) f.cancel(false); // drops it if still queued
            Log.i(UpdateChecker.TAG, "update job " + params.getJobId() + " stopped");
        }
        return false; // the periodic job will run again
    }

    static void runOnce(Context context, Cancellation cancel) {
        UpdateChecker.Outcome outcome = new UpdateChecker(context).check(cancel);
        Log.i(UpdateChecker.TAG, "check outcome: " + outcome);
        if (cancel.isCancelled()) return;
        if (outcome != UpdateChecker.Outcome.STAGED && outcome != UpdateChecker.Outcome.ALREADY_STAGED) {
            return;
        }
        UpdateStore store = new UpdateStore(context);
        if (!unattendedAllowed(context, store, true)) {
            UpdateNotifier.notifyStaged(context);
            return;
        }
        try {
            PendingIntent target = PendingIntent.getBroadcast(
                    context, 1, UpdateInstaller.receiverIntent(context), UpdateInstaller.statusFlags());
            boolean committed = UpdateInstaller.install(context, target, true,
                    () -> !cancel.isCancelled() && unattendedAllowed(context, store, false));
            if (!committed) UpdateNotifier.notifyStaged(context);
        } catch (UpdateRejected e) {
            store.clearStaged();
            store.recordResult("rejected at install: " + e.getMessage());
            Log.w(UpdateChecker.TAG, "staged update rejected at install: " + e.getMessage());
        } catch (InterruptedIOException e) {
            Log.i(UpdateChecker.TAG, "unattended install stopped with the job");
        } catch (Exception e) {
            store.recordResult("unattended install failed: " + e.getClass().getSimpleName());
            Log.w(UpdateChecker.TAG, "unattended install failed", e);
        }
    }

    /** Current consent, permission, SDK and screen state; sampled again right before commit. */
    private static boolean unattendedAllowed(Context context, UpdateStore store, boolean log) {
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        boolean screenOn = pm == null || pm.isInteractive();
        boolean consent = store.autoInstallConsented();
        boolean canInstall = UpdateInstaller.canRequestInstalls(context);
        boolean may = UpdatePolicy.mayInstallUnattended(
                consent, Build.VERSION.SDK_INT, canInstall, screenOn);
        if (!may && log) {
            Log.i(UpdateChecker.TAG, "update staged; unattended install not allowed now (consent="
                    + consent + ", sdk=" + Build.VERSION.SDK_INT + ", canInstall=" + canInstall
                    + ", screenOn=" + screenOn + ")");
        }
        return may;
    }
}
