package net.linekeeper.up.notify

/** Why the service ended for good (kept for `status()`; the reason is the app's to read, nothing is shown). */
enum class StopReason(val wire: String) {
    /** `401` / `403` / `410`: the token no longer works; the app mints another at its next opening. */
    TOKEN_GONE("token_gone"),

    /** `404`, or a `200` that is not an event stream: an older server (contracts §174, «old servers»). */
    UNSUPPORTED("unsupported"),

    /** `426`: the server wants a newer app. */
    UPDATE_REQUIRED("update_required"),

    /** Nothing to connect with (no token or no server stored). */
    NO_TOKEN("no_token"),

    /** Android 15's time limit for the foreground service type, if the type is ever `dataSync` (contracts §178.1 (c)). */
    TIME_LIMIT("time_limit"),
    ;

    companion object {
        fun of(wire: String?): StopReason? = entries.firstOrNull { it.wire == wire }
    }
}

/** How one connection attempt ended. */
sealed interface Outcome {
    /** The stream was open and ended or broke; [readyForMs] is how long it held `ready` (null = it never did). */
    data class Dropped(val readyForMs: Long?) : Outcome

    /** No connection: the network, the TLS handshake or the 60 s of silence failed. */
    object Unreachable : Outcome

    /** The server answered and sent no stream. [notStream]: a `200` of another content type. */
    data class Refused(
        val status: Int,
        val retryAfterMs: Long? = null,
        val notStream: Boolean = false,
    ) : Outcome
}

sealed interface Decision {
    data class Retry(val delayMs: Long) : Decision

    data class Stop(val reason: StopReason) : Decision
}

/**
 * What to do after an attempt (contracts §178.1 (i)): retry after 1 s doubling to 60 s with jitter,
 * the delay reset only by a stream that held `ready` for at least [healthyMs] (a server that
 * closes at once is not a healthy connection); `429` waits at least its `Retry-After`; `401`,
 * `403`, `410`, `404`, `426` and a non-stream `200` stop for good. Pure: the clock and the
 * randomness are the caller's.
 */
class ReconnectPolicy(
    private val minMs: Long = 1_000,
    private val maxMs: Long = 60_000,
    private val healthyMs: Long = 10_000,
    /** Applied to the back-off delay (not to a `Retry-After`). Default: none, for tests. */
    private val jitter: (Long) -> Long = { it },
) {
    private var failures = 0

    fun next(outcome: Outcome): Decision {
        var retryAfter = 0L
        when (outcome) {
            is Outcome.Dropped -> {
                val up = outcome.readyForMs
                if (up != null && up >= healthyMs) failures = 0
            }
            Outcome.Unreachable -> Unit
            is Outcome.Refused -> {
                val stop = stopFor(outcome)
                if (stop != null) return Decision.Stop(stop)
                retryAfter = outcome.retryAfterMs ?: 0L
            }
        }
        val base = minOf(maxMs, minMs shl minOf(failures, 20))
        failures += 1
        return Decision.Retry(maxOf(jitter(base), retryAfter))
    }

    private fun stopFor(refused: Outcome.Refused): StopReason? =
        when {
            refused.notStream -> StopReason.UNSUPPORTED
            refused.status == 401 || refused.status == 403 || refused.status == 410 -> StopReason.TOKEN_GONE
            refused.status == 404 -> StopReason.UNSUPPORTED
            refused.status == 426 -> StopReason.UPDATE_REQUIRED
            else -> null
        }
}
