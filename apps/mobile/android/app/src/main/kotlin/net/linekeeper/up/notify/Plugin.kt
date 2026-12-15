package net.linekeeper.up.notify

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

/**
 * `LkUpNotifyService` — the bridge between the web app and the foreground service that holds the
 * notification stream (contracts §178). The TypeScript side is `src/notify-service.ts`; the
 * service is [NotifyService]. Mirrors nothing on iOS yet (J.5).
 *
 * Methods: `start({ url, plantName, person, token? })`, `stop()`, `status()`,
 * `setForeground({ foreground })`, `requestBatteryExemption()`. Event `notifyOpened { link }`: a tap on
 * a notification of the service opened the app (kept until a listener exists).
 *
 * Registered from `MainActivity.onCreate` with `registerPlugin(...)` before `super.onCreate`.
 */
@CapacitorPlugin(name = LkUpNotifyServicePlugin.NAME)
class LkUpNotifyServicePlugin : Plugin() {

    private val store: NotifyStore by lazy { NotifyStore(context) }

    override fun load() {
        deliverOpen(activity?.intent)
    }

    override fun handleOnNewIntent(intent: Intent?) {
        deliverOpen(intent)
    }

    /** The activity left the screen: whatever the page reported, the service must post again (§178.1 (f)). */
    override fun handleOnStop() {
        NotifyState.appForeground = false
    }

    override fun handleOnDestroy() {
        NotifyState.appForeground = false
    }

    @PluginMethod
    fun start(call: PluginCall) {
        val url = call.getString("url")
        if (url == null || !url.startsWith("https://") || url.toHttpUrlOrNull() == null) {
            call.reject("url must be the server's https address")
            return
        }
        val token = call.getString("token")
        if (token != null && !token.startsWith("lkup_")) {
            call.reject("token must be a phone token (lkup_…)")
            return
        }
        if (token == null && !store.hasToken) {
            call.reject("token_required")
            return
        }
        val plant = (call.getString("plantName") ?: "").trim().take(PLANT_MAX)
        val person = call.getString("person") ?: ""
        try {
            store.save(url.trimEnd('/'), plant, person, token)
        } catch (e: Exception) {
            call.reject("the token could not be stored: ${e.javaClass.simpleName}")
            return
        }
        if (!NotifyService.start(context)) {
            call.reject("the service could not be started")
            return
        }
        call.resolve(statusObject())
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        NotifyService.stop(context)
        store.clear()
        NotifyState.running = false
        NotifyState.conn = null
        call.resolve()
    }

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(statusObject())
    }

    @PluginMethod
    fun setForeground(call: PluginCall) {
        NotifyState.appForeground = call.getBoolean("foreground", false) == true
        call.resolve()
    }

    @PluginMethod
    fun requestBatteryExemption(call: PluginCall) {
        val manager = context.getSystemService(PowerManager::class.java)
        if (manager != null && !manager.isIgnoringBatteryOptimizations(context.packageName)) {
            val request = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                .setData(Uri.parse("package:" + context.packageName))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                context.startActivity(request)
            } catch (e: ActivityNotFoundException) {
                // No direct request on this phone: the list of apps, where the person picks it.
                try {
                    context.startActivity(
                        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                } catch (inner: ActivityNotFoundException) {
                    call.reject("no settings screen for battery optimisation")
                    return
                }
            }
        }
        call.resolve()
    }

    private fun statusObject(): JSObject {
        val reason = store.stopReason
        val state = when {
            NotifyState.running -> NotifyState.stateName()
            reason != null -> "stopped"
            else -> "off"
        }
        val manager = context.getSystemService(PowerManager::class.java)
        val result = JSObject()
        result.put("state", state)
        result.put("stopReason", reason?.wire ?: JSONObject.NULL)
        result.put("hasToken", store.hasToken)
        result.put("url", store.url ?: JSONObject.NULL)
        result.put("person", store.person ?: JSONObject.NULL)
        result.put("batteryExempt", manager?.isIgnoringBatteryOptimizations(context.packageName) == true)
        result.put("notificationsAllowed", NotificationManagerCompat.from(context).areNotificationsEnabled())
        return result
    }

    /** A tap on one of the service's notifications: tell the web app which record to open. */
    private fun deliverOpen(intent: Intent?) {
        if (intent?.action != Notifier.ACTION_OPEN) return
        val link = intent.getStringExtra(Notifier.EXTRA_LINK)
        intent.action = null
        if (link == null) return
        val data = JSObject()
        data.put("link", link)
        notifyListeners("notifyOpened", data, true)
    }

    companion object {
        const val NAME = "LkUpNotifyService"
        private const val PLANT_MAX = 80
    }
}
