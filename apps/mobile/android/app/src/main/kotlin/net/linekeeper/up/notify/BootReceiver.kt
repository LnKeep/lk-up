package net.linekeeper.up.notify

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Starts the service again after a reboot and after the app is updated (contracts §178.1 (j)), when a
 * token and a server are stored and the service did not stop for a reason. A start Android refuses is
 * logged by [NotifyService.start] and not retried.
 */
class NotifyBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, "android.intent.action.QUICKBOOT_POWERON" -> Unit
            else -> return
        }
        if (NotifyStore(context).shouldRun()) NotifyService.start(context)
    }
}
