package dev.minsky.cockpit.update;

/**
 * Serialises every change to the staged update (mt#5465). The checker, the
 * installer's snapshot copy and the package-replaced cleanup all take it, so a
 * check can never swap or delete the staged APK while an install is reading it.
 */
final class UpdateLock {
    static final Object STAGED = new Object();

    private UpdateLock() {}
}
