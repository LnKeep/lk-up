package net.linekeeper.up.notify

import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * [OkHttpConnector] and [OkHttpAck] against a local HTTP server (the pin is `Pin.kt`'s and has its own
 * test): the request the server sees, and how each answer of contracts §174.2 ends the attempt.
 */
class ConnectorTest {
    private lateinit var server: MockWebServer
    private val frames = ArrayList<String>()
    private var readies = 0

    private val handler = object : StreamHandler {
        override fun onReady() {
            readies += 1
        }

        override fun onFrame(frame: Frame) {
            frames.add(frame.id)
        }
    }

    @Before
    fun start() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun stop() {
        server.shutdown()
    }

    private fun connector(readTimeoutMs: Long = 5_000): OkHttpConnector {
        val client = OkHttpClient.Builder().readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS).build()
        return OkHttpConnector(client, server.url("/"), "lkup_secret", "0.18.2")
    }

    private fun stream(body: String) =
        MockResponse().setHeader("Content-Type", "text/event-stream; charset=utf-8").setBody(body)

    private val frameA = """id: A
event: notification
data: {"id":"A","kind":"wo_assigned","title":"North","text":"WO-1 assigned","link":"/work-orders/A","created_at":1,"site_id":null}

"""

    @Test
    fun `the request carries the token in the header only, the cursor and the app's version`() {
        server.enqueue(stream("event: ready\ndata: {\"backlog\":0}\n\n"))
        connector().open("01JPREVIOUS", handler)
        val request = server.takeRequest()
        assertEquals("/api/notify/stream", request.path)
        assertEquals("GET", request.method)
        assertEquals("Bearer lkup_secret", request.getHeader("Authorization"))
        assertEquals("text/event-stream", request.getHeader("Accept"))
        assertEquals("01JPREVIOUS", request.getHeader("Last-Event-ID"))
        assertEquals("0.18.2", request.getHeader("X-Lkup-Client"))
    }

    @Test
    fun `no cursor, no Last-Event-ID header`() {
        server.enqueue(stream("event: ready\ndata: {\"backlog\":0}\n\n"))
        connector().open(null, handler)
        assertNull(server.takeRequest().getHeader("Last-Event-ID"))
    }

    @Test
    fun `a stream is read into frames and a ready, and its end is a dropped connection`() {
        server.enqueue(stream("retry: 5000\n\n$frameA" + "event: ready\ndata: {\"backlog\":1}\n\n: keep-alive\n\n"))
        val outcome = connector().open(null, handler)
        assertEquals(listOf("A"), frames)
        assertEquals(1, readies)
        assertTrue(outcome is Outcome.Dropped)
    }

    @Test
    fun `a CRLF stream reads the same`() {
        server.enqueue(stream((frameA + "event: ready\ndata: {}\n\n").replace("\n", "\r\n")))
        connector().open(null, handler)
        assertEquals(listOf("A"), frames)
        assertEquals(1, readies)
    }

    @Test
    fun `the refusals of the server come back as their status`() {
        for (status in listOf(401, 403, 404, 410, 426, 503)) {
            server.enqueue(MockResponse().setResponseCode(status).setBody("""{"error":"x"}"""))
            assertEquals(Outcome.Refused(status), connector().open(null, handler))
        }
    }

    @Test
    fun `too many requests carry Retry-After in milliseconds`() {
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "12"))
        assertEquals(Outcome.Refused(429, retryAfterMs = 12_000), connector().open(null, handler))
    }

    @Test
    fun `a 200 that is not an event stream is refused as not a stream`() {
        server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody("<html></html>"))
        assertEquals(Outcome.Refused(200, notStream = true), connector().open(null, handler))
    }

    @Test
    fun `a server that never answers is an unreachable one after the read timeout`() {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        assertEquals(Outcome.Unreachable, connector(readTimeoutMs = 300).open(null, handler))
    }

    @Test
    fun `a dead address is unreachable`() {
        val dead = connector()
        server.shutdown()
        assertEquals(Outcome.Unreachable, dead.open(null, handler))
        server = MockWebServer().also { it.start() }
    }

    @Test
    fun `a handler that throws ends the attempt with the exception, which the loop turns into a failed attempt`() {
        server.enqueue(stream(frameA))
        val boom = object : StreamHandler {
            override fun onReady() = Unit
            override fun onFrame(frame: Frame) = throw IllegalStateException("no")
        }
        val raised = try {
            connector().open(null, boom)
            false
        } catch (e: IllegalStateException) {
            true
        }
        assertTrue(raised)
    }

    @Test
    fun `the ack posts the ids as JSON with the same credential`() {
        server.enqueue(MockResponse().setResponseCode(204))
        val client = OkHttpClient.Builder().build()
        OkHttpAck(client, server.url("/"), "lkup_secret", "0.18.2").send(listOf("A", "B"))
        val request = server.takeRequest()
        assertEquals("/api/notify/ack", request.path)
        assertEquals("POST", request.method)
        assertEquals("Bearer lkup_secret", request.getHeader("Authorization"))
        assertTrue(request.getHeader("Content-Type")!!.startsWith("application/json"))
        val ids = JSONObject(request.body.readUtf8()).getJSONArray("ids")
        assertEquals(listOf("A", "B"), (0 until ids.length()).map { ids.getString(it) })
    }
}
