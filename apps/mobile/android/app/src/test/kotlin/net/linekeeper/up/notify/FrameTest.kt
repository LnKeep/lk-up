package net.linekeeper.up.notify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FrameTest {
    private val full = """{"id":"01JBX6","kind":"wo_assigned","title":"North plant","text":"WO-1042 assigned to you: Replace belt","link":"/work-orders/01JBW2","created_at":1761134400000,"site_id":"01J8"}"""

    @Test
    fun `every field of a frame`() {
        assertEquals(
            Frame("01JBX6", "wo_assigned", "North plant", "WO-1042 assigned to you: Replace belt", "/work-orders/01JBW2", 1761134400000L, "01J8"),
            Frames.parse(full),
        )
    }

    @Test
    fun `an org-wide record has a null site and a missing title reads empty`() {
        val frame = Frames.parse("""{"id":"a","kind":"k","text":"t","created_at":5,"site_id":null,"title":7}""")!!
        assertNull(frame.siteId)
        assertEquals("", frame.title)
    }

    @Test
    fun `a link is kept only as a path on the server`() {
        fun link(value: String) = Frames.parse("""{"id":"a","kind":"k","text":"t","created_at":5,"link":"$value"}""")!!.link
        assertEquals("/notifications", link("/notifications"))
        assertNull(link("//evil.example/x"))
        assertNull(link("https://evil.example/x"))
        assertNull(link("work-orders/1"))
        assertNull(link("/"))
    }

    @Test
    fun `a frame without an id, kind, text or a numeric time is not one`() {
        assertNull(Frames.parse("""{"kind":"k","text":"t","created_at":5}"""))
        assertNull(Frames.parse("""{"id":"","kind":"k","text":"t","created_at":5}"""))
        assertNull(Frames.parse("""{"id":"a","text":"t","created_at":5}"""))
        assertNull(Frames.parse("""{"id":"a","kind":"k","created_at":5}"""))
        assertNull(Frames.parse("""{"id":"a","kind":"k","text":"t","created_at":"5"}"""))
        assertNull(Frames.parse("""{"id":"a","kind":"k","text":"t"}"""))
        assertNull(Frames.parse("not json"))
        assertNull(Frames.parse("[]"))
    }

    @Test
    fun `the backlog count of ready`() {
        assertEquals(1, Frames.backlogOf("""{"backlog":1}"""))
        assertNull(Frames.backlogOf("{}"))
        assertNull(Frames.backlogOf("nope"))
    }

    // Values computed with `localNotificationId` of apps/mobile/src/local-notifications.ts (§139.5).
    @Test
    fun `the notification id is the web's, so a background note and a frame replace each other`() {
        assertEquals(681681926, Frames.notificationId("01JBX6K2M3N4P5Q6R7S8T9V0W1"))
        assertEquals(1678518572, Frames.notificationId("a"))
        assertEquals(613243219, Frames.notificationId("01JBW2ZZZZZZZZZZZZZZZZZZZZ"))
        assertEquals(235619491, Frames.notificationId("wo:W1:day"))
        assertEquals(1825020405, Frames.notificationId("é✓"))
    }
}
