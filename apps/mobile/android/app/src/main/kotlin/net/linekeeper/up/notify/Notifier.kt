package net.linekeeper.up.notify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import net.linekeeper.up.MainActivity
import net.linekeeper.up.R

/**
 * The service's notifications (contracts §178.1 (g)): one per frame on the alerts channel, and the
 * persistent one of the foreground service on its own quiet channel.
 */
class Notifier(context: Context) : FrameSink {
    private val context = context.applicationContext
    private val manager = this.context.getSystemService(NotificationManager::class.java)

    /** Channels exist from Android 8; calling this again is harmless. */
    fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val alerts = NotificationChannel(
            CHANNEL_ALERTS,
            context.getString(R.string.notify_channel_alerts),
            NotificationManager.IMPORTANCE_HIGH,
        )
        alerts.description = context.getString(R.string.notify_channel_alerts_desc)
        val service = NotificationChannel(
            CHANNEL_SERVICE,
            context.getString(R.string.notify_channel_service),
            NotificationManager.IMPORTANCE_LOW,
        )
        service.description = context.getString(R.string.notify_channel_service_desc)
        service.setShowBadge(false)
        manager.createNotificationChannel(alerts)
        manager.createNotificationChannel(service)
    }

    /** The persistent notification: «LK Up connected to <plant>», «… reconnecting …», «… connecting…». */
    fun service(state: ConnState, plant: String): Notification {
        val text = when (state) {
            ConnState.CONNECTED ->
                if (plant.isEmpty()) context.getString(R.string.notify_connected) else context.getString(R.string.notify_connected_to, plant)
            ConnState.RECONNECTING ->
                if (plant.isEmpty()) context.getString(R.string.notify_reconnecting) else context.getString(R.string.notify_reconnecting_to, plant)
            ConnState.CONNECTING -> context.getString(R.string.notify_connecting)
        }
        return NotificationCompat.Builder(context, CHANNEL_SERVICE)
            .setSmallIcon(SMALL_ICON)
            .setContentTitle(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(open(SERVICE_ID, null))
            .build()
    }

    fun updateService(state: ConnState, plant: String) {
        manager.notify(SERVICE_ID, service(state, plant))
    }

    /** Rows each batch kind's notification stands for while it is on screen (§194). */
    private val counts = HashMap<String, Int>()

    /**
     * One frame as a notification; the id is the one §139.5 gives the same record, so they replace
     * each other. A batch kind (§194) replaces its one notification: past one row it opens the
     * notifications list, and an overdue one says how many work orders are overdue.
     */
    override fun post(frame: Frame, alert: Boolean) {
        val id = Collapse.notificationId(frame)
        var text = frame.text
        var link = frame.link ?: "/notifications"
        if (Collapse.isCollapsed(frame.kind)) {
            val shown = manager.activeNotifications.any { it.id == id }
            val count = Collapse.countAfter(shown, counts[frame.kind])
            counts[frame.kind] = count
            if (count > 1) {
                link = "/notifications"
                if (frame.kind == "wo_overdue") {
                    text = context.resources.getQuantityString(R.plurals.notify_overdue_count, count, count)
                }
            }
        }
        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(SMALL_ICON)
            .setContentTitle(frame.title.ifEmpty { context.getString(R.string.app_name) })
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setWhen(frame.createdAt)
            .setShowWhen(true)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOnlyAlertOnce(true)
            .setContentIntent(open(id, link))
        if (!alert) builder.setSilent(true)
        manager.notify(id, builder.build())
    }

    /** A tap opens the app at [link]; the activity is `singleTask`, so a running app gets `onNewIntent`. */
    private fun open(requestCode: Int, link: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .setAction(ACTION_OPEN)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (link != null) intent.putExtra(EXTRA_LINK, link)
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    companion object {
        const val CHANNEL_ALERTS = "lkup_alerts"
        const val CHANNEL_SERVICE = "lkup_service"
        const val SERVICE_ID = 17011

        /** The same mark §139.5's local notifications get from their plugin; a LineKeeper glyph is the owner's to give. */
        const val SMALL_ICON = android.R.drawable.ic_dialog_info

        const val ACTION_OPEN = "net.linekeeper.up.notify.OPEN"
        const val EXTRA_LINK = "lkup_link"
    }
}
