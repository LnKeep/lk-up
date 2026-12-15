package net.linekeeper.up.notify

import org.junit.Assert.assertEquals
import org.junit.Test

class AckBatcherTest {
    private val sent = ArrayList<List<String>>()
    private val planned = ArrayList<Pair<Long, Runnable>>()
    private val batcher = AckBatcher({ sent.add(it) }, { delay, task -> planned.add(delay to task) })

    @Test
    fun `ids within the window go out together after 300 ms`() {
        batcher.ack("A")
        batcher.ack("B")
        assertEquals(1, planned.size)
        assertEquals(300L, planned[0].first)
        planned[0].second.run()
        assertEquals(listOf(listOf("A", "B")), sent)
    }

    @Test
    fun `a flush opens a new window`() {
        batcher.ack("A")
        planned[0].second.run()
        batcher.ack("B")
        assertEquals(2, planned.size)
        planned[1].second.run()
        assertEquals(listOf(listOf("A"), listOf("B")), sent)
    }

    @Test
    fun `more than fifty ids go in batches of fifty`() {
        repeat(120) { batcher.ack("id$it") }
        planned[0].second.run()
        assertEquals(listOf(50, 50, 20), sent.map { it.size })
        assertEquals("id0", sent[0][0])
        assertEquals("id119", sent[2][19])
    }

    @Test
    fun `a failed send is dropped and the next batch still goes`() {
        val out = ArrayList<List<String>>()
        var first = true
        val flaky = AckBatcher(
            { ids ->
                if (first) {
                    first = false
                    throw java.io.IOException("offline")
                }
                out.add(ids)
            },
            { _, task -> task.run() },
        )
        repeat(60) { flaky.ack("id$it") }
        // The first ack ran its flush at once (the scheduler here is immediate): 1 id, dropped.
        assertEquals(59, out.sumOf { it.size })
    }

    @Test
    fun `Retry-After is read in whole seconds`() {
        assertEquals(30_000L, OkHttpConnector.retryAfterMs("30"))
        assertEquals(null, OkHttpConnector.retryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT"))
        assertEquals(null, OkHttpConnector.retryAfterMs(null))
        assertEquals(null, OkHttpConnector.retryAfterMs("-5"))
    }
}
