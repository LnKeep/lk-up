package net.linekeeper.up.notify

import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/** What an open stream reports while the connector reads it. */
interface StreamHandler {
    /** `event: ready` — everything before it was the backlog. */
    fun onReady()

    fun onFrame(frame: Frame)
}

/** One attempt: opens the stream, calls the handler as it reads, returns how it ended. Blocks. */
fun interface StreamConnector {
    fun open(lastEventId: String?, handler: StreamHandler): Outcome
}

/** Turns the lines of an `text/event-stream` body into handler calls (contracts §174.2, §175.2). */
class StreamReader(private val handler: StreamHandler) {
    private val parser = SseParser { event ->
        when (event.event) {
            "notification" -> Frames.parse(event.data)?.let(handler::onFrame)
            "ready" -> handler.onReady()
            else -> Unit
        }
    }

    fun line(line: String) = parser.line(line)
}

/** The wait between attempts; [kick] ends it early (the network changed), [stop] ends the loop. */
interface Pause {
    val stopped: Boolean

    /** Waits up to [ms]; false when the loop is to end. */
    fun await(ms: Long): Boolean

    fun kick()

    fun stop()
}

class SemaphorePause : Pause {
    private val permits = Semaphore(0)

    @Volatile
    override var stopped = false
        private set

    override fun await(ms: Long): Boolean {
        if (stopped) return false
        permits.tryAcquire(ms, TimeUnit.MILLISECONDS)
        permits.drainPermits()
        return !stopped
    }

    override fun kick() = permits.release()

    override fun stop() {
        stopped = true
        permits.release()
    }
}

/** The cursor: the id of the last frame kept, sent as `Last-Event-ID` (contracts §178.1 (h)). */
interface Cursor {
    var lastId: String?
}

/** Where a frame becomes a notification. [alert] false: post it silently (the backlog but its newest). */
fun interface FrameSink {
    fun post(frame: Frame, alert: Boolean)
}

fun interface Acker {
    fun ack(id: String)
}

enum class ConnState { CONNECTING, CONNECTED, RECONNECTING }

/**
 * The loop of the service (contracts §178.1 (f)–(i)): connect, read, and on the end of a stream ask
 * [policy] what next. It owns the rules about frames:
 *  - the backlog (everything before `ready`) is held and delivered at `ready`, oldest first, only
 *    its newest alerting; a stream that breaks before `ready` loses it and the cursor is not moved,
 *    so the next connect asks again;
 *  - a frame is delivered once per process (the last [SEEN_MAX] ids), advances the cursor and is acked
 *    — also while the app is in front ([foreground]), when it is not posted at all (§175: the open
 *    app shows it);
 *  - a refusal that is final ends the loop with its reason.
 * Plain Kotlin: the Android pieces are the interfaces above.
 */
class NotifyEngine(
    private val connector: StreamConnector,
    private val policy: ReconnectPolicy,
    private val pause: Pause,
    private val cursor: Cursor,
    private val sink: FrameSink,
    private val acker: Acker,
    private val foreground: () -> Boolean,
    private val onState: (ConnState) -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val seen = LinkedHashSet<String>()

    /** Runs until [stop] (null) or a final refusal (its reason). */
    fun run(): StopReason? {
        onState(ConnState.CONNECTING)
        while (!pause.stopped) {
            var readyAt: Long? = null
            val backlog = ArrayList<Frame>()
            val handler = object : StreamHandler {
                override fun onReady() {
                    if (readyAt != null) return
                    readyAt = clock()
                    onState(ConnState.CONNECTED)
                    for ((i, frame) in backlog.withIndex()) deliver(frame, alert = i == backlog.lastIndex)
                    backlog.clear()
                }

                override fun onFrame(frame: Frame) {
                    if (frame.id in seen) return
                    if (readyAt == null) backlog.add(frame) else deliver(frame, alert = true)
                }
            }
            var outcome = try {
                connector.open(cursor.lastId, handler)
            } catch (e: RuntimeException) {
                // A connector or a handler that throws is a failed attempt, not the end of the service.
                Outcome.Unreachable
            }
            if (pause.stopped) return null
            val up = readyAt?.let { clock() - it }
            if (outcome is Outcome.Dropped) outcome = Outcome.Dropped(up)
            when (val decision = policy.next(outcome)) {
                is Decision.Stop -> return decision.reason
                is Decision.Retry -> {
                    onState(ConnState.RECONNECTING)
                    if (!pause.await(decision.delayMs)) return null
                }
            }
        }
        return null
    }

    fun stop() = pause.stop()

    /** The network changed: do not sit out the wait. */
    fun kick() = pause.kick()

    private fun deliver(frame: Frame, alert: Boolean) {
        if (!seen.add(frame.id)) return
        if (seen.size > SEEN_MAX) seen.remove(seen.first())
        if (!foreground()) {
            try {
                sink.post(frame, alert)
            } catch (e: RuntimeException) {
                // The notification could not be posted: the frame is lost, the loop is not.
            }
        }
        cursor.lastId = frame.id
        acker.ack(frame.id)
    }

    companion object {
        /** How many delivered ids are remembered, so a replay after a reconnect posts nothing twice. */
        const val SEEN_MAX = 500
    }
}
