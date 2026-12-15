package net.linekeeper.up.notify

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The phone token, sealed with an AES-GCM key that lives in the Android Keystore (contracts
 * §178.1 (d)): the preference file holds only `iv:ciphertext`, and a backup restored on another
 * phone cannot open it. [open] answers null for anything it cannot read, and [seal] throws when the
 * Keystore refuses (the plugin then rejects `start`, nothing is half-stored).
 */
internal object TokenVault {
    private const val ALIAS = "lkup_notify_token"
    private const val PROVIDER = "AndroidKeyStore"
    private const val TRANSFORM = "AES/GCM/NoPadding"

    fun seal(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val bytes = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return b64(cipher.iv) + ":" + b64(bytes)
    }

    fun open(sealed: String): String? =
        try {
            val parts = sealed.split(":")
            if (parts.size != 2) {
                null
            } else {
                val cipher = Cipher.getInstance(TRANSFORM)
                cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)))
                String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), Charsets.UTF_8)
            }
        } catch (e: Exception) {
            Log.w(NotifyLog.TAG, "the stored token cannot be opened: ${e.javaClass.simpleName}")
            null
        }

    private fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(PROVIDER)
        store.load(null)
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }
}

internal object NotifyLog {
    const val TAG = "LkUpNotify"
}

/** What the service connects with. */
data class NotifyConfig(val url: String, val plant: String, val token: String, val person: String)

/**
 * The service's private state (contracts §178.1 (d), (h), (i)): where to connect, the sealed token,
 * the plant's name, whose it is, the cursor and the reason it stopped, in one small preference file.
 * The plant's pin is not here: it is read from the
 * `@capacitor/preferences` file the WebView hook uses ([pinned]), so a re-pin applies at the next connect.
 */
class NotifyStore(context: Context) : Cursor {
    private val appContext = context.applicationContext
    private val prefs: SharedPreferences = appContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    val url: String? get() = prefs.getString(URL, null)
    val plant: String get() = prefs.getString(PLANT, "") ?: ""
    val person: String? get() = prefs.getString(PERSON, null)
    val hasToken: Boolean get() = prefs.getString(TOKEN, null) != null

    var stopReason: StopReason?
        get() = StopReason.of(prefs.getString(STOP, null))
        set(value) {
            prefs.edit().apply { if (value == null) remove(STOP) else putString(STOP, value.wire) }.apply()
        }

    override var lastId: String?
        get() = prefs.getString(CURSOR, null)
        set(value) {
            prefs.edit().apply { if (value == null) remove(CURSOR) else putString(CURSOR, value) }.apply()
        }

    /** Whether a boot or a package update should start the service: it has something to connect with and was not stopped. */
    fun shouldRun(): Boolean = url != null && hasToken && stopReason == null

    /** The whole configuration, or null when the token cannot be read (then it is dropped). */
    fun config(): NotifyConfig? {
        val url = url ?: return null
        val sealed = prefs.getString(TOKEN, null) ?: return null
        val token = TokenVault.open(sealed)
        if (token == null) {
            dropToken()
            return null
        }
        return NotifyConfig(url, plant, token, person ?: "")
    }

    /**
     * Keeps where to connect and for whom. A new [token] replaces the old and starts a new cursor (another
     * person's frame id would only make the server send the newest unread); no token keeps the stored one.
     * Throws when the Keystore refuses to seal it.
     */
    fun save(url: String, plant: String, person: String, token: String?) {
        val edit = prefs.edit()
        if (token != null) {
            edit.putString(TOKEN, TokenVault.seal(token))
            edit.remove(CURSOR)
        } else if (this.url != url) {
            edit.remove(CURSOR)
        }
        edit.putString(URL, url).putString(PLANT, plant).putString(PERSON, person).remove(STOP).apply()
    }

    fun dropToken() {
        prefs.edit().remove(TOKEN).remove(CURSOR).apply()
    }

    /** `stop()` from the app: everything goes, the next sign-in starts clean. */
    fun clear() {
        prefs.edit().clear().apply()
    }

    /** The plant's pin, `sha256:<base64>`, as the WebView hook reads it (contracts §4). */
    fun pinned(): String? =
        appContext.getSharedPreferences(PIN_FILE, Context.MODE_PRIVATE).getString(PIN_KEY, null)

    companion object {
        private const val FILE = "lkup_notify"
        private const val URL = "url"
        private const val PLANT = "plant"
        private const val PERSON = "person"
        private const val TOKEN = "token"
        private const val CURSOR = "cursor"
        private const val STOP = "stop"

        /** `LkUpTrustPlugin.PREFERENCES_GROUP` and `PINNED_SPKI_KEY`. */
        private const val PIN_FILE = "CapacitorStorage"
        private const val PIN_KEY = "lkup.pinned_spki"
    }
}
