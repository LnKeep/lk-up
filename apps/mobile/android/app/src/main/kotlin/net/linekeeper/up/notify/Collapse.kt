package net.linekeeper.up.notify

/**
 * The daily job's batch kinds (contracts §194): one notification per kind, never one per row.
 * Android stops showing an app's notifications at about fifty, so dozens of `wo_overdue` rows at
 * 07:00 would silently swallow the `wo_assigned` that follows them. Each batch kind keeps one
 * notification under a fixed id that the next row of the kind replaces; the web's
 * `collapse-notes.ts` uses the same key, so a background round's note and a frame replace each other.
 */
object Collapse {
    /** The same set as `COLLAPSED_KINDS` in `apps/web/src/lib/collapse-notes.ts`. */
    val KINDS: Set<String> = setOf("wo_overdue", "daily_digest")

    fun isCollapsed(kind: String): Boolean = kind in KINDS

    /** `collapsedKey` of the web. */
    fun key(kind: String): String = "kind:$kind"

    /** The notification id of a frame: the kind's fixed one for a batch kind, the frame's own otherwise. */
    fun notificationId(frame: Frame): Int =
        Frames.notificationId(if (isCollapsed(frame.kind)) key(frame.kind) else frame.id)

    /**
     * How many rows the kind's notification stands for after this one: one more than before while
     * it is still on screen ([shown]), a fresh one after the person dismissed or opened it.
     */
    fun countAfter(shown: Boolean, before: Int?): Int = if (shown && before != null) before + 1 else 1
}
