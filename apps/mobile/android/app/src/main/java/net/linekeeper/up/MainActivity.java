package net.linekeeper.up;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import net.linekeeper.up.notify.LkUpNotifyServicePlugin;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // In-app plugins must be registered before BridgeActivity.onCreate() builds the Bridge;
        // npm plugins are picked up from the generated plugin list automatically (plan 5.3).
        registerPlugin(LkUpTrustPlugin.class);
        registerPlugin(LkUpBackgroundPlugin.class);
        registerPlugin(LkUpNotifyServicePlugin.class);
        super.onCreate(savedInstanceState);
        // Contracts §196.3: edge to edge on every Android, as 15+ draws it anyway. Dark bars = light icons:
        // the window background behind them is the shell's board colour (styles.xml). After super.onCreate,
        // which swaps the splash theme for NoActionBar: the call builds the window's decor, and before the
        // swap that decor has the splash theme's action bar.
        SystemBarStyle bars = SystemBarStyle.dark(Color.TRANSPARENT);
        EdgeToEdge.enable(this, bars, bars);
        if (bridge == null) {
            return; // no WebView on this device: BridgeActivity shows its own message
        }
        // BridgeActivity.onCreate() has now built the Bridge with its default BridgeWebViewClient;
        // swap in the client that adds the TOFU server-trust hook (plan 5.3).
        bridge.setWebViewClient(new LkUpWebViewClient(bridge));
        keepBetweenBars(bridge.getWebView());
    }

    /**
     * Keeps the WebView between the system bars and above the keyboard (contracts §196.3). Capacitor's own
     * handler (capacitor.config.ts {@code adjustMarginsForEdgeToEdge}) is off: it only runs on Android 15+
     * and leaves the keyboard out. The page sees the layout shrink under the keyboard, which is what
     * {@code apps/web/src/shell/keyboard.ts} measures (contracts §136.1).
     */
    private static void keepBetweenBars(View webView) {
        ViewCompat.setOnApplyWindowInsetsListener(webView, (view, windowInsets) -> {
            Insets bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets keyboard = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            ViewGroup.MarginLayoutParams params = (ViewGroup.MarginLayoutParams) view.getLayoutParams();
            params.setMargins(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
            view.setLayoutParams(params);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(webView);
    }
}
