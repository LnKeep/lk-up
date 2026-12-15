package net.linekeeper.up;

import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.PluginHandle;
import java.io.ByteArrayInputStream;
import java.net.InetSocketAddress;
import java.net.URL;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Capacitor's {@link BridgeWebViewClient} plus the TOFU server-trust hook (plan 5.3, phase 1
 * contracts §4). Installed by {@link MainActivity#onCreate} through {@code bridge.setWebViewClient(...)}.
 *
 * <p>Android's WebView reports certificate problems for the main frame, sub-resources, iframes and
 * {@code fetch}/XHR through {@link #onReceivedSslError}. The plant CA is unknown to the system store,
 * so every request to the LineKeeper Up server arrives here. {@link SslError#getCertificate()} exposes
 * only the <b>leaf</b>, while the phone pins the <b>CA</b> SPKI, so the decision needs the chain:
 *
 * <ol>
 *   <li>a background thread opens one TLS handshake to the same host:port with a trust manager
 *       that records the chain the server presents and enforces the pin itself
 *       ({@link PinningTrustManager}: a certificate in the chain must carry the pinned SPKI and the
 *       leaf must be signed by it);</li>
 *   <li>the recorded leaf must be byte-for-byte the leaf the WebView complained about, so the
 *       handshake we verified is the handshake the WebView saw;</li>
 *   <li>the decision is cached per host:port + leaf DER for the life of this client and the
 *       queued {@link SslErrorHandler}s are answered on the main thread: {@code proceed()} only after
 *       a successful pin check (the Google Play rule), {@code cancel()} otherwise.</li>
 * </ol>
 *
 * <p>No pin yet → the chain is still captured (the person must see the CA fingerprint), a
 * {@code trustPrompt} event goes out through {@link LkUpTrustPlugin} and the request is cancelled;
 * a pin that matches nothing → {@code certificateChanged} + cancel. WebView remembers a
 * {@code proceed()} for the same host and certificate, so later requests (including WebSocket
 * handshakes, which have no callback of their own) reuse it — the phone probe verifies that.
 */
public class LkUpWebViewClient extends BridgeWebViewClient {

    private static final String TAG = "LkUpTrust";

    private static final String FINGERPRINT_PREFIX = "sha256:";

    /** Connect + handshake budget for the chain capture; the plant server is on the LAN. */
    private static final int CAPTURE_TIMEOUT_MS = 5000;

    private final Bridge bridge;

    /** host:port|leaf-hash → trusted. Only filled while a pin exists. */
    private final Map<String, Boolean> decisions = new HashMap<>();

    /** host:port|leaf-hash → handlers waiting for the check in flight. */
    private final Map<String, List<SslErrorHandler>> waiting = new HashMap<>();

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private final Handler mainThread = new Handler(Looper.getMainLooper());

    public LkUpWebViewClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
    }

    @Override
    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
        final String pinned = LkUpTrustPlugin.readPinnedFingerprint(bridge.getContext());
        final X509Certificate leaf = leafCertificate(error);
        final Target target = Target.from(error.getUrl());
        Log.d(
            TAG,
            "ssl error " + error.getPrimaryError() + " for " + error.getUrl() + " pinned=" + pinned + " leaf=" +
            (leaf != null ? spkiFingerprint(leaf) : "none")
        );
        if (leaf == null || target == null) {
            handler.cancel();
            return;
        }
        final String key = target + "|" + sha256Base64(derOf(leaf));

        if (pinned != null) {
            Boolean cached = decisions.get(key);
            if (cached != null) {
                Log.d(TAG, "cached decision for " + key + ": " + cached);
                if (cached) {
                    handler.proceed();
                } else {
                    handler.cancel();
                }
                return;
            }
        }

        synchronized (waiting) {
            List<SslErrorHandler> queue = waiting.get(key);
            if (queue != null) {
                queue.add(handler);
                return;
            }
            queue = new ArrayList<>();
            queue.add(handler);
            waiting.put(key, queue);
        }

        executor.execute(() -> {
            final ChainCheck check = checkChain(target, leaf, pinned);
            mainThread.post(() -> settle(key, target, pinned, check));
        });
    }

    /** Main thread: record, notify the web app, answer every queued handler. */
    private void settle(String key, Target target, String pinned, ChainCheck check) {
        LkUpTrustPlugin plugin = trustPlugin();
        if (pinned == null) {
            Log.i(TAG, "no pin yet for " + target + ": prompting with " + check.fingerprints);
            if (plugin != null) {
                plugin.postTrustPrompt(target.host, target.port, check.fingerprints);
            } else {
                Log.e(TAG, "trustPrompt with no LkUpTrust plugin loaded");
            }
        } else {
            decisions.put(key, check.trusted);
            if (check.trusted) {
                Log.i(TAG, "pin matched for " + target);
            } else {
                Log.e(TAG, "certificate changed for " + target + ": pinned=" + pinned + " observed=" + check.fingerprints + " (" + check.reason + ")");
                if (plugin != null) {
                    plugin.postCertificateChanged(target.host, target.port, check.fingerprints, pinned);
                }
            }
        }
        List<SslErrorHandler> queue;
        synchronized (waiting) {
            queue = waiting.remove(key);
        }
        if (queue == null) {
            return;
        }
        boolean proceed = pinned != null && check.trusted;
        for (SslErrorHandler handler : queue) {
            if (proceed) {
                handler.proceed();
            } else {
                handler.cancel();
            }
        }
    }

    private LkUpTrustPlugin trustPlugin() {
        PluginHandle handle = bridge.getPlugin(LkUpTrustPlugin.NAME);
        if (handle == null) {
            return null;
        }
        return (LkUpTrustPlugin) handle.getInstance();
    }

    /*
     * shouldInterceptRequest(WebView, WebResourceRequest) is inherited from BridgeWebViewClient and
     * serves the app bundle from https://localhost. It stays untouched: intercepting here would mean
     * performing the request with our own TLS stack and returning a WebResourceResponse, which is the
     * documented fallback if the phone probe shows traffic that bypasses onReceivedSslError, not the
     * plan (plan 5.3).
     */
    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        return super.shouldInterceptRequest(view, request);
    }

    // --- Chain capture and verification (background thread) -------------------------------------

    static final class ChainCheck {
        final boolean trusted;
        /** SPKI fingerprints of the captured chain, leaf first, CA last (empty when nothing came back). */
        final List<String> fingerprints;
        final String reason;

        ChainCheck(boolean trusted, List<String> fingerprints, String reason) {
            this.trusted = trusted;
            this.fingerprints = fingerprints;
            this.reason = reason;
        }
    }

    /**
     * One TLS handshake to {@code target} through {@link PinningTrustManager}. Never throws: the
     * outcome (and the captured chain, whatever the outcome) is reported in the result.
     */
    static ChainCheck checkChain(Target target, X509Certificate webViewLeaf, String pinned) {
        PinningTrustManager manager = new PinningTrustManager(pinned, webViewLeaf);
        String reason;
        try {
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[] { manager }, null);
            try (SSLSocket socket = (SSLSocket) context.getSocketFactory().createSocket()) {
                socket.connect(new InetSocketAddress(target.host, target.port), CAPTURE_TIMEOUT_MS);
                socket.setSoTimeout(CAPTURE_TIMEOUT_MS);
                socket.startHandshake();
            }
            reason = manager.verified ? "pin matched" : "handshake completed without a pin check";
        } catch (Exception e) {
            reason = e.getClass().getSimpleName() + ": " + e.getMessage();
        }
        return new ChainCheck(manager.verified, manager.fingerprints(), reason);
    }

    /**
     * Records the chain the server presents and accepts it only when it satisfies the pin: a
     * certificate in the chain carries the pinned SPKI, the leaf is signed by that certificate, and
     * the leaf is the one the WebView reported. Without a pin every chain is rejected (capture only).
     */
    static final class PinningTrustManager implements X509TrustManager {

        private final String pinned;
        private final byte[] expectedLeaf;
        private X509Certificate[] captured = new X509Certificate[0];
        volatile boolean verified;

        PinningTrustManager(String pinned, X509Certificate expectedLeaf) {
            this.pinned = pinned;
            this.expectedLeaf = derOf(expectedLeaf);
        }

        @Override
        public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            throw new CertificateException("client certificates are not used");
        }

        @Override
        public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            captured = chain != null ? chain : new X509Certificate[0];
            if (captured.length == 0) {
                throw new CertificateException("empty chain");
            }
            if (pinned == null) {
                throw new CertificateException("no pinned fingerprint yet (TOFU)");
            }
            X509Certificate leaf = captured[0];
            if (!Arrays.equals(derOf(leaf), expectedLeaf)) {
                throw new CertificateException("captured leaf differs from the WebView's leaf");
            }
            X509Certificate anchor = null;
            for (X509Certificate certificate : captured) {
                if (pinned.equals(spkiFingerprint(certificate))) {
                    anchor = certificate;
                    break;
                }
            }
            if (anchor == null) {
                throw new CertificateException("no certificate in the chain carries the pinned SPKI");
            }
            try {
                // A self-signed server is its own anchor; otherwise the leaf must be issued by the CA.
                leaf.verify(anchor.getPublicKey());
            } catch (Exception e) {
                throw new CertificateException("leaf is not signed by the pinned certificate: " + e.getMessage());
            }
            verified = true;
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
        }

        List<String> fingerprints() {
            List<String> result = new ArrayList<>();
            for (X509Certificate certificate : captured) {
                String fp = spkiFingerprint(certificate);
                if (fp != null) {
                    result.add(fp);
                }
            }
            return result;
        }
    }

    /** host + port of the failing request; {@code java.net.URL} keeps IPv6 brackets in the host. */
    static final class Target {
        final String host;
        final int port;

        private Target(String host, int port) {
            this.host = host;
            this.port = port;
        }

        static Target from(String url) {
            try {
                URL parsed = new URL(url);
                if (parsed.getHost() == null || parsed.getHost().isEmpty()) {
                    return null;
                }
                int port = parsed.getPort() != -1 ? parsed.getPort() : parsed.getDefaultPort();
                return new Target(parsed.getHost(), port);
            } catch (Exception e) {
                Log.w(TAG, "cannot parse " + url, e);
                return null;
            }
        }

        @Override
        public String toString() {
            return host + ":" + port;
        }
    }

    // --- Certificate helpers -------------------------------------------------------------------

    /**
     * {@code "sha256:<base64>"} over the DER SubjectPublicKeyInfo. Unlike iOS, Java hands out the
     * SPKI directly: {@link java.security.PublicKey#getEncoded()} is the X.509 (SPKI) encoding.
     */
    static String spkiFingerprint(X509Certificate certificate) {
        try {
            return FINGERPRINT_PREFIX + sha256Base64(certificate.getPublicKey().getEncoded());
        } catch (Exception e) {
            Log.w(TAG, "cannot hash SPKI", e);
            return null;
        }
    }

    static String sha256Base64(byte[] bytes) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            return Base64.encodeToString(digest, Base64.NO_WRAP);
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    static byte[] derOf(X509Certificate certificate) {
        try {
            return certificate.getEncoded();
        } catch (Exception e) {
            return new byte[0];
        }
    }

    static X509Certificate leafCertificate(SslError error) {
        SslCertificate sslCertificate = error.getCertificate();
        if (sslCertificate == null) {
            return null;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return sslCertificate.getX509Certificate();
        }
        // API 24-28: the X509Certificate is only reachable through the saved state bundle.
        try {
            Bundle state = SslCertificate.saveState(sslCertificate);
            byte[] der = state.getByteArray("x509-certificate");
            if (der == null) {
                return null;
            }
            CertificateFactory factory = CertificateFactory.getInstance("X.509");
            return (X509Certificate) factory.generateCertificate(new ByteArrayInputStream(der));
        } catch (Exception e) {
            Log.w(TAG, "cannot decode leaf certificate", e);
            return null;
        }
    }
}
