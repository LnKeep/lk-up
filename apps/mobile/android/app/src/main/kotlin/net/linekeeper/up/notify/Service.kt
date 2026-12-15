package net.linekeeper.up.notify

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * The foreground service that keeps the plant's notification stream open while the app is closed
 * (contracts §178). It builds the pieces — OkHttp with the plant's pin, the loop of [NotifyEngine],
 * the notifications — runs the loop on a thread of its own, mirrors the loop's state in its
 * persistent notification and ends for good on the reasons of [StopReason]. `START_STICKY`: the
 * system brings it back after killing the process, from the same [NotifyStore].
 */
class NotifyService : Service() {
    private lateinit var store: NotifyStore
    private lateinit var notifier: Notifier
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var engine: NotifyEngine? = null
    @Volatile private var connector: OkHttpConnector? = null
    @Volatile private var worker: Thread? = null
    private var acks: ScheduledExecutorService? = null
    private var runKey: String? = null
    @Volatile private var plant = ""
    private var callback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        store = NotifyStore(this)
        notifier = Notifier(this)
        notifier.ensureChannels()
        watchNetwork()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val config = store.config()
        plant = config?.plant ?: ""
        try {
            // The type is whatever the manifest declares (contracts §178.1 (c)).
            ServiceCompat.startForeground(
                this,
                Notifier.SERVICE_ID,
                notifier.service(NotifyState.conn ?: ConnState.CONNECTING, plant),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MANIFEST,
            )
        } catch (e: Exception) {
            // Android refused a foreground start from here (a background start that is not allowed).
            Log.w(NotifyLog.TAG, "foreground start refused: ${e.javaClass.simpleName}")
            stopSelf()
            return START_NOT_STICKY
        }
        if (config == null) {
            end(StopReason.NO_TOKEN)
            return START_NOT_STICKY
        }
        val key = config.url + "|" + config.token
        if (key == runKey && worker?.isAlive == true) {
            notifier.updateService(NotifyState.conn ?: ConnState.CONNECTING, plant)
        } else {
            stopEngine()
            begin(config, key)
        }
        return START_STICKY
    }

    /** Android 15's time limit of a `dataSync` service; with `specialUse` it never comes (contracts §178.1 (c)). */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(NotifyLog.TAG, "the system's time limit for the foreground service type")
        end(StopReason.TIME_LIMIT)
    }

    override fun onDestroy() {
        stopEngine()
        callback?.let {
            try {
                getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it)
            } catch (e: Exception) {
                // already gone
            }
        }
        callback = null
        NotifyState.running = false
        super.onDestroy()
    }

    private fun begin(config: NotifyConfig, key: String) {
        val base = config.url.toHttpUrlOrNull()
        if (base == null) {
            end(StopReason.NO_TOKEN)
            return
        }
        val version = versionName()
        val client = NotifyHttp.client { store.pinned() }
        val connector = OkHttpConnector(client, base, config.token, version)
        val ack = OkHttpAck(client, base, config.token, version)
        val executor = Executors.newSingleThreadScheduledExecutor()
        val batcher = AckBatcher(
            send = { ids -> ack.send(ids) },
            schedule = { delay, task -> executor.schedule(task, delay, TimeUnit.MILLISECONDS) },
        )
        val engine = NotifyEngine(
            connector = connector,
            policy = ReconnectPolicy(jitter = { ms -> (ms * (0.8 + 0.4 * Math.random())).toLong() }),
            pause = SemaphorePause(),
            cursor = store,
            sink = notifier,
            acker = batcher,
            foreground = { NotifyState.appForeground },
            onState = { state -> stateChanged(state) },
        )
        this.connector = connector
        this.engine = engine
        this.acks = executor
        this.runKey = key
        NotifyState.running = true
        NotifyState.conn = ConnState.CONNECTING
        worker = Thread({
            val reason = try {
                engine.run()
            } catch (e: Throwable) {
                Log.e(NotifyLog.TAG, "the loop died: ${e.javaClass.simpleName}")
                null
            }
            if (reason != null) main.post { if (this.engine === engine) end(reason) }
        }, "lkup-notify").also { it.start() }
    }

    private fun stateChanged(state: ConnState) {
        NotifyState.conn = state
        notifier.updateService(state, plant)
    }

    private fun stopEngine() {
        engine?.stop()
        connector?.cancel()
        acks?.shutdown()
        engine = null
        connector = null
        acks = null
        runKey = null
        worker = null
        NotifyState.conn = null
    }

    /** The loop is over for [reason]: remember it, drop a dead token, take the notification away. */
    private fun end(reason: StopReason) {
        store.stopReason = reason
        if (reason == StopReason.TOKEN_GONE) store.dropToken()
        Log.i(NotifyLog.TAG, "stopped: ${reason.wire}")
        stopEngine()
        NotifyState.running = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /**
     * A new default network (Wi‑Fi to mobile, another access point) may leave the open connection
     * half-dead and ends a wait: drop it and connect now (contracts §178.1 (i)).
     */
    private fun watchNetwork() {
        val manager = getSystemService(ConnectivityManager::class.java)
        var seen: Network? = null
        val watcher = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val first = seen == null
                if (network == seen) return
                seen = network
                if (first) return
                connector?.cancel()
                engine?.kick()
            }
        }
        try {
            manager.registerDefaultNetworkCallback(watcher)
            callback = watcher
        } catch (e: Exception) {
            Log.w(NotifyLog.TAG, "no network callback: ${e.javaClass.simpleName}")
        }
    }

    private fun versionName(): String =
        try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
        } catch (e: Exception) {
            "0.0.0"
        }

    companion object {
        /** Starts (or refreshes) the service; false when Android does not allow a start from here. */
        fun start(context: Context): Boolean =
            try {
                ContextCompat.startForegroundService(context, Intent(context, NotifyService::class.java))
                true
            } catch (e: Exception) {
                Log.w(NotifyLog.TAG, "start refused: ${e.javaClass.simpleName}")
                false
            }

        fun stop(context: Context) {
            context.stopService(Intent(context, NotifyService::class.java))
        }
    }
}
