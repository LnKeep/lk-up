package net.linekeeper.up.notify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CollapseTest {
    private fun frame(id: String, kind: String) = Frame(id, kind, "", "t", null, 1L, null)

    @Test
    fun `only the daily job's kinds collapse`() {
        assertTrue(Collapse.isCollapsed("wo_overdue"))
        assertTrue(Collapse.isCollapsed("daily_digest"))
        assertFalse(Collapse.isCollapsed("wo_assigned"))
        assertFalse(Collapse.isCollapsed("request_new"))
    }

    @Test
    fun `every overdue frame shares one id, the web's key hashed`() {
        val a = Collapse.notificationId(frame("01A", "wo_overdue"))
        val b = Collapse.notificationId(frame("01B", "wo_overdue"))
        assertEquals(a, b)
        assertEquals(Frames.notificationId("kind:wo_overdue"), a)
        assertNotEquals(a, Collapse.notificationId(frame("01C", "daily_digest")))
    }

    @Test
    fun `an assignment keeps the id of its own row`() {
        assertEquals(Frames.notificationId("01X"), Collapse.notificationId(frame("01X", "wo_assigned")))
    }

    @Test
    fun `the count grows while the notification is on screen and restarts after it is gone`() {
        assertEquals(1, Collapse.countAfter(shown = false, before = null))
        assertEquals(2, Collapse.countAfter(shown = true, before = 1))
        assertEquals(26, Collapse.countAfter(shown = true, before = 25))
        assertEquals(1, Collapse.countAfter(shown = false, before = 25))
        assertEquals(1, Collapse.countAfter(shown = true, before = null))
    }
}
