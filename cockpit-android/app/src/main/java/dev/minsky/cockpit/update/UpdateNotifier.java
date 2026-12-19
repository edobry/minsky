package dev.minsky.cockpit.update;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;

import dev.minsky.cockpit.R;

/**
 * The "Update available" notification (mt#5465). Needed because tapping the
 * icon of an app whose Cockpit is still open only brings that screen back:
 * the launcher activity, and so the launch prompt, does not run. Posted once
 * per staged version; tapping it opens {@link UpdateActivity}.
 */
public final class UpdateNotifier {
    private static final String CHANNEL = "updates";
    private static final int NOTIFICATION_ID = 5465;

    private UpdateNotifier() {}

    /** Whether posting is allowed. On Android 13+ that needs the runtime permission. */
    public static boolean canPost(Context c) {
        if (Build.VERSION.SDK_INT >= 33
                && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        return nm != null && nm.areNotificationsEnabled();
    }

    /** Posts the notification for the staged update unless it was already posted for it. */
    static void notifyStaged(Context context) {
        UpdateStore store = new UpdateStore(context);
        int staged = store.stagedVersionCode();
        if (staged == 0 || staged == store.notifiedVersionCode()) return;
        if (!canPost(context)) {
            Log.i(UpdateChecker.TAG, "update staged; notifications not allowed, prompt on next cold launch");
            return;
        }
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel(
                    CHANNEL, context.getString(R.string.update_channel), NotificationManager.IMPORTANCE_DEFAULT));
        }
        Intent open = new Intent(context, UpdateActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent tap = PendingIntent.getActivity(context, 2, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(context, CHANNEL)
                : legacyBuilder(context);
        Notification n = b.setSmallIcon(R.drawable.ic_stat_update)
                .setColor(context.getColor(R.color.update_accent))
                .setContentTitle(context.getString(R.string.update_title))
                .setContentText(context.getString(R.string.update_notification_text, store.stagedVersionName()))
                .setContentIntent(tap)
                .setAutoCancel(true)
                .build();
        nm.notify(NOTIFICATION_ID, n);
        store.setNotifiedVersionCode(staged);
        Log.i(UpdateChecker.TAG, "posted update notification for " + store.stagedVersionName());
    }

    @SuppressWarnings("deprecation")
    private static Notification.Builder legacyBuilder(Context context) {
        return new Notification.Builder(context);
    }

    static void cancel(Context context) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(NOTIFICATION_ID);
    }
}
