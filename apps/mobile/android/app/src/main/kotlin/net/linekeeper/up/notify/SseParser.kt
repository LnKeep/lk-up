package net.linekeeper.up.notify

/** One dispatched Server-Sent Event. [id] is the stream's last-event-id as it stood at the blank line. */
data class SseEvent(val id: String?, val event: String, val data: String)

/**
 * A line-by-line Server-Sent Events parser (the WHATWG rules the notification stream of contracts
 * §174.2 is written for): `id:`, `event:`, `data:` (several lines join with `\n`), `retry:` and
 * `:` comments are understood, an unknown field is ignored, a blank line dispatches an event that
 * has data. No Android type, so it runs as plain JUnit (contracts §178).
 *
 * Two ways in: [line] takes a finished line (what OkHttp's `readUtf8Line` returns), [feed] takes
 * raw text in chunks that may end anywhere, including between `\r` and `\n`.
 */
class SseParser(private val onEvent: (SseEvent) -> Unit) {

    private var lastId: String? = null
    private var type = ""
    private val data = StringBuilder()
    private var hasData = false

    /** The text of a line that a chunk ended in the middle of. */
    private val partial = StringBuilder()

    /** A chunk ended on `\r`: a `\n` that opens the next chunk belongs to it. */
    private var afterCr = false

    private var first = true

    /** A server-sent `retry:` in milliseconds, or null; informational (the client's back-off is its own). */
    var retryMs: Long? = null
        private set

    /** Raw text, in any chunking. */
    fun feed(chunk: String) {
        for (ch in chunk) {
            when {
                ch == '\n' && afterCr -> afterCr = false
                ch == '\n' -> finishLine()
                ch == '\r' -> {
                    finishLine()
                    afterCr = true
                }
                else -> {
                    afterCr = false
                    partial.append(ch)
                }
            }
        }
    }

    private fun finishLine() {
        val text = partial.toString()
        partial.setLength(0)
        line(text)
    }

    /** One complete line, without its terminator. */
    fun line(raw: String) {
        var text = raw
        if (first) {
            first = false
            if (text.startsWith("﻿")) text = text.substring(1)
        }
        if (text.isEmpty()) {
            dispatch()
            return
        }
        if (text.startsWith(":")) return
        val colon = text.indexOf(':')
        val field: String
        var value: String
        if (colon < 0) {
            field = text
            value = ""
        } else {
            field = text.substring(0, colon)
            value = text.substring(colon + 1)
            if (value.startsWith(" ")) value = value.substring(1)
        }
        when (field) {
            "event" -> type = value
            "data" -> {
                data.append(value).append('\n')
                hasData = true
            }
            "id" -> if (!value.contains('\u0000')) lastId = value
            "retry" -> if (value.isNotEmpty() && value.all { it in '0'..'9' }) retryMs = value.toLongOrNull()
            else -> Unit
        }
    }

    private fun dispatch() {
        val had = hasData
        val body = if (had) data.substring(0, data.length - 1) else ""
        val name = type.ifEmpty { "message" }
        type = ""
        data.setLength(0)
        hasData = false
        if (!had) return
        onEvent(SseEvent(lastId, name, body))
    }
}
