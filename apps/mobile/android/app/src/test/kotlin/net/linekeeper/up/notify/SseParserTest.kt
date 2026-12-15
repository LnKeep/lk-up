package net.linekeeper.up.notify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SseParserTest {
    private val events = ArrayList<SseEvent>()
    private val parser = SseParser { events.add(it) }

    @Test
    fun `a frame as the server writes it`() {
        parser.line("id: 01JBX6")
        parser.line("event: notification")
        parser.line("""data: {"id":"01JBX6"}""")
        parser.line("")
        assertEquals(listOf(SseEvent("01JBX6", "notification", """{"id":"01JBX6"}""")), events)
    }

    @Test
    fun `the retry line and a keep-alive comment dispatch nothing`() {
        parser.line("retry: 5000")
        parser.line("")
        parser.line(": keep-alive")
        parser.line("")
        assertEquals(emptyList<SseEvent>(), events)
        assertEquals(5000L, parser.retryMs)
    }

    @Test
    fun `several data lines join with a newline`() {
        parser.line("data: one")
        parser.line("data: two")
        parser.line("")
        assertEquals("one\ntwo", events.single().data)
        assertEquals("message", events.single().event)
    }

    @Test
    fun `a blank line without data dispatches nothing and forgets the event type`() {
        parser.line("event: ready")
        parser.line("")
        parser.line("data: x")
        parser.line("")
        assertEquals(SseEvent(null, "message", "x"), events.single())
    }

    @Test
    fun `the id stays for the next event and the type does not`() {
        parser.line("id: a")
        parser.line("event: notification")
        parser.line("data: 1")
        parser.line("")
        parser.line("event: ready")
        parser.line("data: 2")
        parser.line("")
        assertEquals(listOf(SseEvent("a", "notification", "1"), SseEvent("a", "ready", "2")), events)
    }

    @Test
    fun `an id with a NUL is ignored, an unknown field too`() {
        parser.line("id: ok")
        parser.line("id: bad\u0000id")
        parser.line("whatever: 1")
        parser.line("data: x")
        parser.line("")
        assertEquals("ok", events.single().id)
    }

    @Test
    fun `a field without a colon is the name alone, one leading space is dropped`() {
        parser.line("data")
        parser.line("data:  two spaces")
        parser.line("")
        assertEquals("\n two spaces", events.single().data)
    }

    @Test
    fun `chunks may end anywhere, including between CR and LF`() {
        parser.feed("id: 7\r")
        parser.feed("\nevent: no")
        parser.feed("tification\r\ndata: {\"a\"")
        parser.feed(":1}\r")
        parser.feed("\n\r")
        parser.feed("\n")
        assertEquals(listOf(SseEvent("7", "notification", "{\"a\":1}")), events)
    }

    @Test
    fun `a lone CR ends a line`() {
        parser.feed("data: a\rdata: b\r\r")
        assertEquals("a\nb", events.single().data)
    }

    @Test
    fun `a byte order mark at the start of the stream is dropped`() {
        parser.line("﻿data: x")
        parser.line("")
        assertEquals("x", events.single().data)
    }

    @Test
    fun `no retry means null`() {
        assertNull(parser.retryMs)
        parser.line("retry: soon")
        assertNull(parser.retryMs)
    }
}
