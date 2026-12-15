package net.linekeeper.up.notify

import java.security.KeyStore
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import okhttp3.OkHttpClient
import okio.ByteString.Companion.toByteString

/**
 * The plant's pin, applied as `LkUpWebViewClient` applies it (contracts §4, §178.1 (d)): the pin is
 * `sha256:<base64>` over a certificate's SubjectPublicKeyInfo (the plant's CA, or the server itself
 * when it is self-signed); a chain passes when one of its certificates carries the pin and signed
 * the leaf. No Android type: plain JUnit.
 */
object Pin {
    private const val PREFIX = "sha256:"

    fun spki(certificate: X509Certificate): String =
        PREFIX + certificate.publicKey.encoded.toByteString().sha256().base64()

    fun accepts(chain: List<X509Certificate>, pinned: String?): Boolean {
        if (pinned.isNullOrEmpty() || chain.isEmpty()) return false
        val leaf = chain[0]
        val anchor = chain.firstOrNull { spki(it) == pinned } ?: return false
        return try {
            leaf.verify(anchor.publicKey)
            true
        } catch (e: Exception) {
            false
        }
    }
}

/** The system's trust first, then the pin: a chain the system does not know passes only with the pin. */
class PinnedTrustManager(
    private val system: X509TrustManager,
    private val pinned: () -> String?,
) : X509TrustManager {

    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
        system.checkClientTrusted(chain, authType)

    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        try {
            system.checkServerTrusted(chain, authType)
        } catch (e: CertificateException) {
            if (!Pin.accepts(chain.toList(), pinned())) throw e
        }
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = system.acceptedIssuers
}

/** The OkHttp client of the service and its acks. */
object NotifyHttp {

    /** 60 s without a byte (the keep-alive is 25 s) means a dead connection: contracts §178.1 (i). */
    const val SILENCE_S = 60L

    fun client(pinned: () -> String?): OkHttpClient {
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(null as KeyStore?)
        val system = factory.trustManagers.filterIsInstance<X509TrustManager>().first()
        val trust = PinnedTrustManager(system, pinned)
        val context = SSLContext.getInstance("TLS")
        context.init(null, arrayOf(trust), null)
        val names = HttpsURLConnection.getDefaultHostnameVerifier()
        return OkHttpClient.Builder()
            .sslSocketFactory(context.socketFactory, trust)
            // A chain the pin vouches for is let through whatever the name, as the WebView hook does.
            .hostnameVerifier { host, session -> names.verify(host, session) || pinnedSession(session, pinned()) }
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(SILENCE_S, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .followRedirects(false)
            .build()
    }

    private fun pinnedSession(session: SSLSession, pinned: String?): Boolean =
        try {
            Pin.accepts(session.peerCertificates.filterIsInstance<X509Certificate>(), pinned)
        } catch (e: Exception) {
            false
        }
}
