package net.linekeeper.up.notify

import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

/**
 * `GET /api/notify/stream` with the phone token (contracts §174.2): the request, the status and
 * content type of the answer, and the body read line by line into a [StreamReader]. `Authorization`
 * only, never a query string (§174.1 (b)).
 */
class OkHttpConnector(
    private val client: OkHttpClient,
    private val base: HttpUrl,
    private val token: String,
    private val version: String,
) : StreamConnector {

    @Volatile
    private var current: Call? = null

    /** Drops the open connection (the network changed; the read ends with an error and the loop retries). */
    fun cancel() {
        current?.cancel()
    }

    override fun open(lastEventId: String?, handler: StreamHandler): Outcome {
        val request = Request.Builder()
            .url(base.newBuilder().addPathSegments("api/notify/stream").build())
            .header("Authorization", "Bearer $token")
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")
            .header(CLIENT_HEADER, version)
            .apply { if (lastEventId != null) header("Last-Event-ID", lastEventId) }
            .build()
        val call = client.newCall(request)
        current = call
        return try {
            call.execute().use { response ->
                if (!response.isSuccessful) {
                    return@use Outcome.Refused(response.code, retryAfterMs(response.header("Retry-After")))
                }
                val type = response.header("Content-Type")?.substringBefore(';')?.trim()?.lowercase()
                if (type != "text/event-stream") {
                    return@use Outcome.Refused(response.code, notStream = true)
                }
                val source = response.body?.source() ?: return@use Outcome.Dropped(null)
                val reader = StreamReader(handler)
                while (true) {
                    val line = source.readUtf8Line() ?: break
                    reader.line(line)
                }
                Outcome.Dropped(null)
            }
        } catch (e: IOException) {
            // A timeout (60 s of silence), a reset, a refused TLS handshake, a cancel.
            Outcome.Unreachable
        } finally {
            current = null
        }
    }

    companion object {
        const val CLIENT_HEADER = "X-Lkup-Client"

        /** `Retry-After` in seconds (the form the server sends), as milliseconds; null otherwise. */
        fun retryAfterMs(value: String?): Long? {
            val seconds = value?.trim()?.toLongOrNull() ?: return null
            return if (seconds < 0) null else seconds * 1_000
        }
    }
}

/**
 * `POST /api/notify/ack { ids }` (contracts §174.5, §178.1 (h)): ids wait [WINDOW_MS] after the
 * first, then go out in batches of at most [BATCH]. A failed send is dropped (J.7 relays; a
 * duplicate at worst). [schedule] runs the flush later, on a thread of its own.
 */
class AckBatcher(
    private val send: (List<String>) -> Unit,
    private val schedule: (delayMs: Long, task: Runnable) -> Unit,
) : Acker {
    private val waiting = ArrayList<String>()
    private var planned = false

    override fun ack(id: String) {
        synchronized(waiting) {
            waiting.add(id)
            if (planned) return
            planned = true
        }
        schedule(WINDOW_MS, Runnable { flush() })
    }

    private fun flush() {
        val batch: List<String>
        synchronized(waiting) {
            batch = ArrayList(waiting)
            waiting.clear()
            planned = false
        }
        for (part in batch.chunked(BATCH)) {
            try {
                send(part)
            } catch (e: Exception) {
                // dropped on purpose
            }
        }
    }

    companion object {
        const val WINDOW_MS = 300L
        const val BATCH = 50
    }
}

/** The ack over HTTP: the same credential as the stream, a short timeout. */
class OkHttpAck(client: OkHttpClient, private val base: HttpUrl, private val token: String, private val version: String) {
    private val client = client.newBuilder().readTimeout(10, TimeUnit.SECONDS).build()

    fun send(ids: List<String>) {
        val body = JSONObject().put("ids", JSONArray(ids)).toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder()
            .url(base.newBuilder().addPathSegments("api/notify/ack").build())
            .header("Authorization", "Bearer $token")
            .header(OkHttpConnector.CLIENT_HEADER, version)
            .post(body)
            .build()
        client.newCall(request).execute().use { /* 204 whatever the ids; a refusal is dropped */ }
    }
}
