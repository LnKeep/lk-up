package net.linekeeper.up.notify

import org.json.JSONException
import org.json.JSONObject

/**
 * One notification frame of `GET /api/notify/stream` (contracts §174.3): the in-app line and
 * nothing more. [link] is a path the client joins to its server, or null when the frame carried none.
 */
data class Frame(
    val id: String,
    val kind: String,
    val title: String,
    val text: String,
    val link: String?,
    val createdAt: Long,
    val siteId: String?,
)

object Frames {

    /** A link is kept only as a path on the server: «/x…», never «//host» (as `notify-live.ts`). */
    private val PATH = Regex("^/[^/]")

    /**
     * The frame in an `event: notification` body, or null when it is not one: a string `id`, `kind`
     * and `text` and a number `created_at` are required (as the web's stream client requires them);
     * a `title` that is not a string reads as empty, a `site_id` that is not a string as null.
     */
    fun parse(json: String): Frame? {
        val o = try {
            JSONObject(json)
        } catch (e: JSONException) {
            return null
        }
        val id = o.opt("id") as? String
        val kind = o.opt("kind") as? String
        val text = o.opt("text") as? String
        val at = o.opt("created_at") as? Number
        if (id.isNullOrEmpty() || kind == null || text == null || at == null) return null
        val link = (o.opt("link") as? String)?.takeIf { PATH.containsMatchIn(it) }
        return Frame(
            id = id,
            kind = kind,
            title = o.opt("title") as? String ?: "",
            text = text,
            link = link,
            createdAt = at.toLong(),
            siteId = o.opt("site_id") as? String,
        )
    }

    /** The `backlog` count of an `event: ready` body, or null. */
    fun backlogOf(json: String): Int? =
        try {
            (JSONObject(json).opt("backlog") as? Number)?.toInt()
        } catch (e: JSONException) {
            null
        }

    /**
     * The Android notification id for a frame: `localNotificationId` of the web (contracts §139.5,
     * `apps/mobile/src/local-notifications.ts`) — FNV-1a over the UTF-16 units, the sign bit cleared —
     * so a background round's local notification and a frame replace each other (§174.4).
     */
    fun notificationId(id: String): Int {
        var hash = 0x811c9dc5L.toInt()
        for (ch in id) {
            hash = hash xor ch.code
            hash *= 0x01000193
        }
        return hash and 0x7fffffff
    }
}
