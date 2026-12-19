package dev.minsky.cockpit.update;

/**
 * An update offer, download or archive failed a check (mt#5465). The message
 * names the check, so a rejected release can be diagnosed from logcat
 * ({@code adb logcat -s CockpitUpdater}). Nothing that raised this is ever
 * handed to the package installer.
 */
public final class UpdateRejected extends Exception {
    public UpdateRejected(String reason) {
        super(reason);
    }
}
