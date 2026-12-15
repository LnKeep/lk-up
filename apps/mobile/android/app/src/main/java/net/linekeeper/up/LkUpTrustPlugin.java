package net.linekeeper.up;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.List;
import java.util.regex.Pattern;
import org.json.JSONObject;

/**
 * {@code LkUpTrust} — the bridge between the server-trust hook ({@link LkUpWebViewClient}) and the
 * web app (plan 5.3, phase 1 contracts §4). Mirrors {@code ios/App/App/LkUpTrustPlugin.swift}; the
 * TypeScript side is {@code src/trust-plugin.ts}.
 *
 * <p>Methods: {@code getPinned}, {@code setPinned({ fingerprint })}, {@code clearPinned},
 * {@code getPending}. Events: {@code trustPrompt} {@code { host, port, fingerprints }} (no pin yet,
 * leaf first, CA last) and {@code certificateChanged} {@code { host, port, fingerprints, pinned }}
 * (pin exists, nothing matched).
 *
 * <p>The pin lives in the SharedPreferences file {@code @capacitor/preferences} uses
 * ({@code CapacitorStorage} / {@code lkup.pinned_spki}), so the JavaScript
 * {@code getPinnedFingerprint()} and this plugin always agree.
 *
 * <p>Registered from {@link MainActivity#onCreate} with {@code registerPlugin(...)} before
 * {@code super.onCreate}, which is when the bridge is built.
 */
@CapacitorPlugin(name = LkUpTrustPlugin.NAME)
public class LkUpTrustPlugin extends Plugin {

    static final String NAME = "LkUpTrust";

    private static final String TAG = "LkUpTrust";

    /** {@code @capacitor/preferences} default group = SharedPreferences file name. */
    static final String PREFERENCES_GROUP = "CapacitorStorage";

    /** Same key the TypeScript facade ({@code src/trust.ts}) writes. */
    static final String PINNED_SPKI_KEY = "lkup.pinned_spki";

    /** {@code sha256:} + base64 of a 32-byte digest, exactly what {@code src/trust.ts} accepts. */
    private static final Pattern FINGERPRINT = Pattern.compile("^sha256:[A-Za-z0-9+/]{43}=$");

    /** The last prompt nobody answered; cleared by {@code setPinned}, replaced by the next prompt. */
    private JSObject pending;

    static String readPinnedFingerprint(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFERENCES_GROUP, Context.MODE_PRIVATE);
        return prefs.getString(PINNED_SPKI_KEY, null);
    }

    static boolean isValidFingerprint(String value) {
        return value != null && FINGERPRINT.matcher(value).matches();
    }

    // --- Methods -----------------------------------------------------------------------------

    @PluginMethod
    public void getPinned(PluginCall call) {
        String pinned = readPinnedFingerprint(getContext());
        JSObject result = new JSObject();
        result.put("fingerprint", pinned != null ? pinned : JSONObject.NULL);
        call.resolve(result);
    }

    @PluginMethod
    public void setPinned(PluginCall call) {
        String fingerprint = call.getString("fingerprint");
        if (!isValidFingerprint(fingerprint)) {
            call.reject("fingerprint must be \"sha256:<base64>\"");
            return;
        }
        getContext()
            .getSharedPreferences(PREFERENCES_GROUP, Context.MODE_PRIVATE)
            .edit()
            .putString(PINNED_SPKI_KEY, fingerprint)
            .apply();
        pending = null;
        Log.i(TAG, "pinned " + fingerprint);
        call.resolve();
    }

    @PluginMethod
    public void clearPinned(PluginCall call) {
        getContext().getSharedPreferences(PREFERENCES_GROUP, Context.MODE_PRIVATE).edit().remove(PINNED_SPKI_KEY).apply();
        Log.i(TAG, "pin cleared");
        call.resolve();
    }

    @PluginMethod
    public void getPending(PluginCall call) {
        JSObject result = new JSObject();
        result.put("prompt", pending != null ? pending : JSONObject.NULL);
        call.resolve(result);
    }

    // --- Events (called by LkUpWebViewClient on the main thread) -------------------------------

    void postTrustPrompt(String host, int port, List<String> fingerprints) {
        JSObject data = promptData(host, port, fingerprints);
        pending = data;
        // Retained until the web listener exists: the first fetch usually beats the React effect.
        notifyListeners("trustPrompt", data, true);
    }

    void postCertificateChanged(String host, int port, List<String> fingerprints, String pinned) {
        JSObject data = promptData(host, port, fingerprints);
        data.put("pinned", pinned);
        notifyListeners("certificateChanged", data, true);
    }

    private static JSObject promptData(String host, int port, List<String> fingerprints) {
        JSObject data = new JSObject();
        data.put("host", host);
        data.put("port", port);
        data.put("fingerprints", new JSArray(fingerprints));
        return data;
    }
}
