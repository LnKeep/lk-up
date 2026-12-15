package net.linekeeper.up.notify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The loop of the service with a scripted connector, a fake clock and a pause that records its waits. */
class EngineTest {

    private class Memory(override var lastId: String? = null) : Cursor

    /** Records the waits and, like the real one, ends the loop when told to. */
    private class FakePause(private val stopAfterWaits: Int = Int.MAX_VALUE) : Pause {
        val waits = ArrayList<Long>()
        override var stopped = false
        override fun await(ms: Long): Boolean {
            waits.add(ms)
            if (waits.size >= stopAfterWaits) stopped = true
            return !stopped
        }
        override fun kick() = Unit
        override fun stop() {
            stopped = true
        }
    }

    private fun frame(id: String, at: Long = 1_000) = Frame(id, "wo_assigned", "North plant", "text $id", "/work-orders/$id", at, "S1")

    /** A connector that plays [script] attempt after attempt; each step gets the handler and the cursor it was given. */
    private class Scripted(private val steps: List<(StreamHandler) -> Outcome>) : StreamConnector {
        val cursors = ArrayList<String?>()
        override fun open(lastEventId: String?, handler: StreamHandler): Outcome {
            cursors.add(lastEventId)
            val step = steps.getOrNull(cursors.size - 1) ?: return Outcome.Refused(404)
            return step(handler)
        }
    }

    private class Rig(
        val connector: Scripted,
        val pause: FakePause = FakePause(),
        val cursor: Memory = Memory(),
        var foreground: Boolean = false,
    ) {
        val posted = ArrayList<Pair<String, Boolean>>()
        val acked = ArrayList<String>()
        val states = ArrayList<ConnState>()
        var now = 0L
        val engine = NotifyEngine(
            connector = connector,
            policy = ReconnectPolicy(),
            pause = pause,
            cursor = cursor,
            sink = { f, alert -> posted.add(f.id to alert) },
            acker = { acked.add(it) },
            foreground = { foreground },
            onState = { states.add(it) },
            clock = { now },
        )
    }

    @Test
    fun `a live frame is posted loud, acked, and moves the cursor`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        h.onFrame(frame("A"))
                        Outcome.Refused(401)
                    },
                ),
            ),
        )
        assertEquals(StopReason.TOKEN_GONE, rig.engine.run())
        assertEquals(listOf("A" to true), rig.posted)
        assertEquals(listOf("A"), rig.acked)
        assertEquals("A", rig.cursor.lastId)
        assertEquals(listOf(ConnState.CONNECTING, ConnState.CONNECTED), rig.states)
    }

    @Test
    fun `a second ready changes nothing`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        h.onReady()
                        Outcome.Refused(401)
                    },
                ),
            ),
        )
        rig.engine.run()
        assertEquals(listOf(ConnState.CONNECTING, ConnState.CONNECTED), rig.states)
    }

    @Test
    fun `the backlog is held until ready and posted oldest first with only the newest loud`() {
        lateinit var rig: Rig
        rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onFrame(frame("A"))
                        h.onFrame(frame("B"))
                        h.onFrame(frame("C"))
                        assertTrue("nothing is posted before ready", rig.posted.isEmpty())
                        assertNull("nor is the cursor moved", rig.cursor.lastId)
                        h.onReady()
                        Outcome.Refused(410)
                    },
                ),
            ),
        )
        assertEquals(StopReason.TOKEN_GONE, rig.engine.run())
        assertEquals(listOf("A" to false, "B" to false, "C" to true), rig.posted)
        assertEquals(listOf("A", "B", "C"), rig.acked)
        assertEquals("C", rig.cursor.lastId)
    }

    @Test
    fun `a stream that breaks before ready loses its backlog and does not move the cursor`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onFrame(frame("A"))
                        Outcome.Unreachable
                    },
                    { h ->
                        h.onFrame(frame("A"))
                        h.onReady()
                        Outcome.Refused(401)
                    },
                ),
            ),
        )
        rig.engine.run()
        assertEquals(listOf(null, null), rig.connector.cursors)
        assertEquals(listOf("A" to true), rig.posted)
    }

    @Test
    fun `the cursor goes with the next connect`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        h.onFrame(frame("A"))
                        h.onFrame(frame("B"))
                        Outcome.Dropped(null)
                    },
                    { Outcome.Refused(404) },
                ),
            ),
        )
        assertEquals(StopReason.UNSUPPORTED, rig.engine.run())
        assertEquals(listOf(null, "B"), rig.connector.cursors)
    }

    @Test
    fun `a frame seen again after a reconnect is not posted twice`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        h.onFrame(frame("A"))
                        Outcome.Dropped(null)
                    },
                    { h ->
                        // The newest of this backlog is one already delivered: the new one before it is the loud one.
                        h.onFrame(frame("B"))
                        h.onFrame(frame("A"))
                        h.onReady()
                        Outcome.Refused(404)
                    },
                ),
            ),
        )
        rig.engine.run()
        assertEquals(listOf("A" to true, "B" to true), rig.posted)
        assertEquals(listOf("A", "B"), rig.acked)
    }

    @Test
    fun `while the app is in front nothing is posted but the frame is acked and the cursor moves`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        h.onFrame(frame("A"))
                        Outcome.Refused(401)
                    },
                ),
            ),
            foreground = true,
        )
        rig.engine.run()
        assertEquals(emptyList<Pair<String, Boolean>>(), rig.posted)
        assertEquals(listOf("A"), rig.acked)
        assertEquals("A", rig.cursor.lastId)
    }

    @Test
    fun `the app leaving the front mid-stream turns posting back on`() {
        lateinit var rig: Rig
        rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        h.onFrame(frame("A"))
                        rig.foreground = false
                        h.onFrame(frame("B"))
                        Outcome.Refused(401)
                    },
                ),
            ),
            foreground = true,
        )
        rig.engine.run()
        assertEquals(listOf("B" to true), rig.posted)
    }

    @Test
    fun `failures wait one, two, four seconds, and a stream that closes at once does not reset the wait`() {
        val rig = Rig(
            Scripted(
                listOf(
                    { Outcome.Unreachable },
                    { Outcome.Refused(503) },
                    { Outcome.Unreachable },
                    { h ->
                        h.onReady()
                        Outcome.Dropped(null)
                    },
                    { Outcome.Unreachable },
                ),
            ),
            pause = FakePause(stopAfterWaits = 5),
        )
        assertNull(rig.engine.run())
        assertEquals(5, rig.connector.cursors.size)
        // The fourth stream was ready for 0 ms on the fake clock: not healthy, the wait goes on doubling.
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L), rig.pause.waits)
    }

    @Test
    fun `a stream that held ready long enough resets the wait`() {
        lateinit var rig: Rig
        rig = Rig(
            Scripted(
                listOf(
                    { Outcome.Unreachable },
                    { Outcome.Unreachable },
                    { h ->
                        h.onReady()
                        rig.now += 20_000
                        Outcome.Dropped(null)
                    },
                    { Outcome.Unreachable },
                ),
            ),
            pause = FakePause(stopAfterWaits = 4),
        )
        assertNull(rig.engine.run())
        assertEquals(listOf(1_000L, 2_000L, 1_000L, 2_000L), rig.pause.waits)
    }

    @Test
    fun `stop during a wait ends the loop quietly`() {
        val rig = Rig(Scripted(listOf({ Outcome.Unreachable })), pause = FakePause(stopAfterWaits = 1))
        assertNull(rig.engine.run())
        assertEquals(1, rig.connector.cursors.size)
    }

    @Test
    fun `stop while a stream is open ends the loop without a reason`() {
        lateinit var rig: Rig
        rig = Rig(
            Scripted(
                listOf(
                    { h ->
                        h.onReady()
                        rig.engine.stop()
                        Outcome.Unreachable
                    },
                ),
            ),
        )
        assertNull(rig.engine.run())
        assertTrue(rig.pause.waits.isEmpty())
    }

    @Test
    fun `a connector that throws is a failed attempt and the loop goes on`() {
        var calls = 0
        val connector = StreamConnector { _, _ ->
            calls += 1
            if (calls == 1) throw IllegalStateException("boom") else Outcome.Refused(410)
        }
        val engine = NotifyEngine(
            connector, ReconnectPolicy(), FakePause(), Memory(), { _, _ -> }, { }, { false }, { },
        )
        assertEquals(StopReason.TOKEN_GONE, engine.run())
        assertEquals(2, calls)
    }

    @Test
    fun `a sink that throws does not stop the stream, and the frame still counts as delivered`() {
        val acked = ArrayList<String>()
        val cursor = Memory()
        val connector = StreamConnector { _, h ->
            h.onReady()
            h.onFrame(frame("A"))
            Outcome.Refused(401)
        }
        val engine = NotifyEngine(
            connector, ReconnectPolicy(), FakePause(), cursor, { _, _ -> throw IllegalStateException("no") }, { acked.add(it) }, { false }, { },
        )
        assertEquals(StopReason.TOKEN_GONE, engine.run())
        assertEquals(listOf("A"), acked)
        assertEquals("A", cursor.lastId)
    }

    @Test
    fun `an event stream is read into frames and a ready`() {
        val got = ArrayList<String>()
        val reader = StreamReader(object : StreamHandler {
            override fun onReady() {
                got.add("ready")
            }
            override fun onFrame(frame: Frame) {
                got.add(frame.id)
            }
        })
        listOf(
            "retry: 5000", "",
            "id: A", "event: notification", """data: {"id":"A","kind":"k","text":"t","created_at":1}""", "",
            "event: ready", """data: {"backlog":1}""", "",
            ": keep-alive",
            "event: notification", "data: not json", "",
            "event: other", "data: {}", "",
        ).forEach(reader::line)
        assertEquals(listOf("A", "ready"), got)
    }

    @Test
    fun `the semaphore pause ends a wait on kick and refuses to wait once stopped`() {
        val pause = SemaphorePause()
        pause.kick()
        assertTrue(pause.await(60_000))
        pause.stop()
        assertFalse(pause.await(60_000))
        assertTrue(pause.stopped)
    }
}
