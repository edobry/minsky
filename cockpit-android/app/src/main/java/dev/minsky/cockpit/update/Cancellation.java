package dev.minsky.cockpit.update;

import java.io.InterruptedIOException;

/** Set when JobScheduler stops a job; the worker checks it between steps (mt#5465). */
final class Cancellation {
    static final Cancellation NONE = new Cancellation();

    private volatile boolean cancelled;

    void cancel() {
        if (this != NONE) cancelled = true;
    }

    boolean isCancelled() {
        return cancelled;
    }

    void throwIfCancelled() throws InterruptedIOException {
        if (cancelled) throw new InterruptedIOException("update job stopped");
    }
}
