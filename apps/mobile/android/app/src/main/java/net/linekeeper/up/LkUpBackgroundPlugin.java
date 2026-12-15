package net.linekeeper.up;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.ref.WeakReference;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/**
 * {@code LkUpBackground} — background sync, best effort (plan 5.10, phase 1 contracts §13).
 * Mirrors {@code ios/App/App/LkUpBackgroundPlugin.swift}; the TypeScript side is
 * {@code src/background-plugin.ts}.
 *
 * <p>Methods: {@code schedule}, {@code cancel}, {@code complete({ ok })},
 * {@code setPending({ count })}, {@code getPending}. Event: {@code backgroundSync}
 * {@code { reason: "processing", budget_ms }} — WorkManager ran {@link SyncWorker} (unique periodic
 * work {@code lkup-sync}, every 15 minutes, network connected).
 *
 * <p>The worker can only ask a <em>live</em> WebView to sync: it posts the event when this plugin
 * is loaded on a bridge whose activity is alive and waits for {@code complete} on a
 * {@link CountDownLatch} (up to 9 minutes; WorkManager stops a worker after 10). With no live
 * bridge it returns success without work — there is no headless WebView in phase 1, the
 * foreground loop syncs as soon as the app opens. The event is kept until {@code complete}, so
 * {@code getPending()} still finds it when the web listener attaches late.
 *
 * <p>Registered from {@link MainActivity#onCreate} with {@code registerPlugin(...)} before
 * {@code super.onCreate}, which is when the bridge is built.
 */
@CapacitorPlugin(name = LkUpBackgroundPlugin.NAME)
public class LkUpBackgroundPlugin extends Plugin {

    static final String NAME = "LkUpBackground";

    static final String TAG = "LkUpBackground";

    /** Unique name of the periodic work; {@code UPDATE} keeps its period on re-schedule. */
    static final String WORK_NAME = "lkup-sync";

    /** WorkManager's minimum period. */
    static final long PERIOD_MINUTES = 15;

    /** How long the worker waits for {@code complete}; WorkManager stops a worker after 10 minutes. */
    static final long WAIT_MS = TimeUnit.MINUTES.toMillis(9);

    private static final Object LOCK = new Object();

    /** The instance loaded on a live bridge (MainActivity alive), or an empty reference. */
    private static WeakReference<LkUpBackgroundPlugin> shared = new WeakReference<>(null);

    /** The last event nobody completed; cleared by {@code complete} and when the worker gives up. */
    private static JSObject pending;

    /** The worker waiting for {@code complete}, while a run is in flight. */
    private static CountDownLatch latch;

    /** Outcome reported by the last {@code complete}. */
    private static boolean lastOk;

    /** Outbox size as last reported by the web app; informational on Android. */
    private static int pendingCount;

    private final Handler mainThread = new Handler(Looper.getMainLooper());

    @Override
    public void load() {
        synchronized (LOCK) {
            shared = new WeakReference<>(this);
        }
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (LOCK) {
            if (shared.get() == this) {
                shared = new WeakReference<>(null);
            }
        }
    }

    // --- Methods -----------------------------------------------------------------------------

    @PluginMethod
    public void schedule(PluginCall call) {
        enqueue(getContext());
        call.resolve();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        WorkManager.getInstance(getContext().getApplicationContext()).cancelUniqueWork(WORK_NAME);
        Log.i(TAG, "periodic sync work cancelled");
        call.resolve();
    }

    @PluginMethod
    public void complete(PluginCall call) {
        boolean ok = Boolean.TRUE.equals(call.getBoolean("ok", false));
        finish(ok);
        call.resolve();
    }

    @PluginMethod
    public void setPending(PluginCall call) {
        Integer count = call.getInt("count");
        if (count == null || count < 0) {
            call.reject("count must be a non-negative integer");
            return;
        }
        synchronized (LOCK) {
            pendingCount = count;
        }
        call.resolve();
    }

    @PluginMethod
    public void getPending(PluginCall call) {
        JSObject result = new JSObject();
        synchronized (LOCK) {
            result.put("event", pending != null ? pending : JSONObject.NULL);
        }
        call.resolve(result);
    }

    // --- WorkManager -------------------------------------------------------------------------

    static void enqueue(Context context) {
        Constraints constraints = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(SyncWorker.class, PERIOD_MINUTES, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build();
        WorkManager
            .getInstance(context.getApplicationContext())
            .enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.UPDATE, request);
        Log.i(TAG, "periodic sync work enqueued: " + WORK_NAME + ", every " + PERIOD_MINUTES + " min, network connected");
    }

    /**
     * Called by {@link SyncWorker} on its thread. Posts the event to the web app and returns the
     * latch the worker awaits, or null when no live bridge can run the round.
     */
    static CountDownLatch beginRun(long budgetMs) {
        LkUpBackgroundPlugin plugin;
        CountDownLatch created;
        JSObject event;
        synchronized (LOCK) {
            plugin = shared.get();
            if (plugin == null || plugin.getBridge() == null) {
                return null;
            }
            if (latch != null) {
                Log.w(TAG, "a background run is already in flight");
                return null;
            }
            created = new CountDownLatch(1);
            latch = created;
            lastOk = false;
            event = new JSObject();
            event.put("reason", "processing");
            event.put("budget_ms", budgetMs);
            pending = event;
        }
        final LkUpBackgroundPlugin target = plugin;
        final JSObject data = event;
        plugin.mainThread.post(() -> target.post(data));
        return created;
    }

    /**
     * Called by {@link SyncWorker} after the wait. Clears the run when nobody completed it and
     * returns the outcome the web app reported.
     */
    static boolean endRun(CountDownLatch mine, boolean completed) {
        synchronized (LOCK) {
            if (latch == mine) {
                latch = null;
                pending = null;
            }
            return completed && lastOk;
        }
    }

    /** {@code complete({ ok })} from the web app: releases the waiting worker, if any. */
    private static void finish(boolean ok) {
        CountDownLatch waiting;
        synchronized (LOCK) {
            pending = null;
            waiting = latch;
            latch = null;
            lastOk = ok;
        }
        if (waiting == null) {
            Log.d(TAG, "complete(" + ok + ") with no worker waiting");
            return;
        }
        Log.i(TAG, "web app completed the round: ok=" + ok);
        waiting.countDown();
    }

    /** Delivers the event when a web listener exists; otherwise it waits for {@code getPending()}. */
    private void post(JSObject event) {
        if (hasListeners("backgroundSync")) {
            notifyListeners("backgroundSync", event, false);
        } else {
            Log.i(TAG, "backgroundSync kept for getPending (no web listener yet)");
        }
    }
}
