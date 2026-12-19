package dev.minsky.cockpit.update;

import android.content.Context;
import android.content.Intent;

/** Android-side facts for {@link UpdatePolicy#shouldPrompt} (mt#5465). No I/O beyond preferences. */
public final class UpdatePrompt {
    private UpdatePrompt() {}

    public static boolean shouldShow(Context context, Intent intent) {
        if (!UpdateChecker.enabled()) return false;
        UpdateStore store = new UpdateStore(context);
        int staged = store.stagedVersionCode();
        if (staged == 0) return false;
        boolean show = UpdatePolicy.shouldPrompt(
                intent == null ? null : intent.getAction(),
                staged,
                PackageFacts.installedVersionCode(context),
                store.snoozedUntil(),
                System.currentTimeMillis());
        // The file must still be there; a full verify happens when the user taps Update.
        return show && store.stagedFile(staged).isFile();
    }
}
