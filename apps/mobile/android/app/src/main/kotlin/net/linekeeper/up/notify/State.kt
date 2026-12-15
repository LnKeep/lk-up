package net.linekeeper.up.notify

/**
 * What the service and the plugin share inside one process (contracts §178.1 (f)). A process that
 * died took it along: the defaults are the safe ones (the app is not in front, nothing runs).
 */
object NotifyState {
    /** The app's page is in front and shows its own banners: the service posts nothing. The app raises it, the activity lowers it. */
    @Volatile
    var appForeground = false

    @Volatile
    var running = false

    @Volatile
    var conn: ConnState? = null

    /** The wire name `status()` reports. */
    fun stateName(): String =
        when {
            !running -> "off"
            conn == ConnState.CONNECTED -> "connected"
            conn == ConnState.RECONNECTING -> "reconnecting"
            else -> "connecting"
        }
}
