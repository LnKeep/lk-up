package net.linekeeper.up.notify

import org.junit.Assert.assertEquals
import org.junit.Test

class ReconnectPolicyTest {
    private fun retry(ms: Long) = Decision.Retry(ms)

    @Test
    fun `failures back off from one second and double to a minute`() {
        val policy = ReconnectPolicy()
        val delays = (1..9).map { (policy.next(Outcome.Unreachable) as Decision.Retry).delayMs }
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 60_000L, 60_000L, 60_000L), delays)
    }

    @Test
    fun `a stream that held ready for ten seconds starts the back-off over`() {
        val policy = ReconnectPolicy()
        repeat(4) { policy.next(Outcome.Unreachable) }
        assertEquals(retry(1_000), policy.next(Outcome.Dropped(10_000)))
        assertEquals(retry(2_000), policy.next(Outcome.Unreachable))
    }

    @Test
    fun `a server that closes at once is not a healthy connection`() {
        val policy = ReconnectPolicy()
        assertEquals(retry(1_000), policy.next(Outcome.Dropped(200)))
        assertEquals(retry(2_000), policy.next(Outcome.Dropped(9_999)))
        assertEquals(retry(4_000), policy.next(Outcome.Dropped(null)))
    }

    @Test
    fun `too many requests wait for Retry-After when it is longer than the back-off`() {
        val policy = ReconnectPolicy()
        assertEquals(retry(30_000), policy.next(Outcome.Refused(429, retryAfterMs = 30_000)))
        assertEquals(retry(2_000), policy.next(Outcome.Refused(429, retryAfterMs = 1_000)))
        assertEquals(retry(4_000), policy.next(Outcome.Refused(429)))
    }

    @Test
    fun `server errors and a restore in progress retry`() {
        val policy = ReconnectPolicy()
        assertEquals(retry(1_000), policy.next(Outcome.Refused(503)))
        assertEquals(retry(2_000), policy.next(Outcome.Refused(500)))
        assertEquals(retry(4_000), policy.next(Outcome.Refused(502)))
    }

    @Test
    fun `a token that no longer works stops the service for good`() {
        for (status in listOf(401, 403, 410)) {
            assertEquals(Decision.Stop(StopReason.TOKEN_GONE), ReconnectPolicy().next(Outcome.Refused(status)))
        }
    }

    @Test
    fun `an older server, an app that is too old, and a page that is not a stream stop it too`() {
        assertEquals(Decision.Stop(StopReason.UNSUPPORTED), ReconnectPolicy().next(Outcome.Refused(404)))
        assertEquals(Decision.Stop(StopReason.UPDATE_REQUIRED), ReconnectPolicy().next(Outcome.Refused(426)))
        assertEquals(Decision.Stop(StopReason.UNSUPPORTED), ReconnectPolicy().next(Outcome.Refused(200, notStream = true)))
    }

    @Test
    fun `the jitter applies to the back-off and not to Retry-After`() {
        val policy = ReconnectPolicy(jitter = { it / 2 })
        assertEquals(retry(500), policy.next(Outcome.Unreachable))
        assertEquals(retry(45_000), policy.next(Outcome.Refused(429, retryAfterMs = 45_000)))
    }

    @Test
    fun `the reasons keep the names the app reads`() {
        assertEquals(
            listOf("token_gone", "unsupported", "update_required", "no_token", "time_limit"),
            StopReason.entries.map { it.wire },
        )
        assertEquals(StopReason.TOKEN_GONE, StopReason.of("token_gone"))
        assertEquals(null, StopReason.of("nope"))
    }
}
