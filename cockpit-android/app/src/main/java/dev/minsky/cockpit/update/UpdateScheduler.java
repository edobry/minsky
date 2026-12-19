package dev.minsky.cockpit.update;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.util.Log;

/**
 * Schedules update checks (mt#5465). Cheap and network-free, so it is safe on
 * the launch path: it only registers jobs, and JobScheduler runs them later on
 * a background thread when a network is available.
 */
public final class UpdateScheduler {
    static final int PERIODIC_JOB_ID = 5465;
    static final int SOON_JOB_ID = 5466;
    private static final long PERIOD_MILLIS = 6L * 60 * 60 * 1000;

    private UpdateScheduler() {}

    /** Called on every launch. Never throws: updating must not be able to break a launch. */
    public static void onLaunch(Context context) {
        if (!UpdateChecker.enabled()) return;
        try {
            Context app = context.getApplicationContext();
            ensurePeriodic(app);
            if (UpdatePolicy.launchCheckDue(new UpdateStore(app).lastCheckAt(), System.currentTimeMillis())) {
                checkSoon(app);
            }
        } catch (RuntimeException e) {
            Log.w(UpdateChecker.TAG, "could not schedule update check", e);
        }
    }

    static void ensurePeriodic(Context app) {
        JobScheduler js = app.getSystemService(JobScheduler.class);
        if (js == null || js.getPendingJob(PERIODIC_JOB_ID) != null) return;
        js.schedule(new JobInfo.Builder(PERIODIC_JOB_ID, component(app))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(PERIOD_MILLIS)
                .build());
    }

    static void checkSoon(Context app) {
        JobScheduler js = app.getSystemService(JobScheduler.class);
        // Already queued or running: scheduling again would stop and replace it.
        if (js == null || js.getPendingJob(SOON_JOB_ID) != null) return;
        js.schedule(new JobInfo.Builder(SOON_JOB_ID, component(app))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setMinimumLatency(0)
                .build());
    }

    private static ComponentName component(Context app) {
        return new ComponentName(app, UpdateJobService.class);
    }
}
