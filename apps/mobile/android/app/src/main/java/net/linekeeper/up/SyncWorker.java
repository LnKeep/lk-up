package net.linekeeper.up;

import android.content.Context;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * The periodic background sync worker (plan 5.10, phase 1 contracts §13). It does not sync
 * itself: it asks the live WebView, through {@link LkUpBackgroundPlugin}, to run one round and
 * waits for {@code complete} (up to 9 minutes). Without a live bridge — the app was swiped away or
 * never opened since boot — it returns success without work; there is no headless WebView in
 * phase 1, the foreground loop syncs as soon as the app opens.
 */
public class SyncWorker extends Worker {

    private static final String TAG = LkUpBackgroundPlugin.TAG;

    private volatile CountDownLatch waiting;

    public SyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        CountDownLatch latch = LkUpBackgroundPlugin.beginRun(LkUpBackgroundPlugin.WAIT_MS);
        if (latch == null) {
            Log.i(TAG, "no live WebView: nothing to do (the foreground loop syncs when the app opens)");
            return Result.success();
        }
        Log.i(TAG, "asked the web app for a sync round, waiting up to " + LkUpBackgroundPlugin.WAIT_MS + " ms");
        waiting = latch;
        boolean completed = false;
        try {
            completed = latch.await(LkUpBackgroundPlugin.WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        waiting = null;
        boolean ok = LkUpBackgroundPlugin.endRun(latch, completed);
        if (isStopped()) {
            Log.w(TAG, "stopped by the system before the web app completed the round");
            return Result.failure();
        }
        if (!completed) {
            Log.w(TAG, "the web app did not complete the round in time");
            return Result.failure();
        }
        return ok ? Result.success() : Result.failure();
    }

    @Override
    public void onStopped() {
        // Constraints no longer met or the 10-minute limit: stop waiting; a late `complete` from
        // the web app then finds no worker and is a no-op.
        CountDownLatch latch = waiting;
        if (latch != null) {
            latch.countDown();
        }
    }
}
