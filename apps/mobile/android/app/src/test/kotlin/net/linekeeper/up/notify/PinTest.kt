package net.linekeeper.up.notify

import java.io.ByteArrayInputStream
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.X509TrustManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The pin as the WebView hook applies it (contracts §4, §178.1 (d)), with a throwaway CA, a leaf it signed and a stranger. */
class PinTest {
    private fun cert(pem: String): X509Certificate =
        CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(pem.toByteArray())) as X509Certificate

    private val ca = cert(CA)
    private val leaf = cert(LEAF)
    private val other = cert(OTHER)

    // openssl x509 -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | base64
    private val caPin = "sha256:87j3LXyo/AaIoTe1OIkbndXfQHc+koaQ6xbrEZ9Wi0k="
    private val leafPin = "sha256:tAnfeMkJVFytxDcnIL3FKLNK84nuLDA+lzr3CC3kBdw="

    @Test
    fun `the fingerprint is the app's sha256 over the public key, in base64`() {
        assertEquals(caPin, Pin.spki(ca))
        assertEquals(leafPin, Pin.spki(leaf))
    }

    @Test
    fun `a chain with the pinned CA that signed the leaf passes`() {
        assertTrue(Pin.accepts(listOf(leaf, ca), caPin))
    }

    @Test
    fun `a pin on a leaf the pinned key did not sign is refused, a self-signed server pinned on itself passes`() {
        // The leaf carries its own pin, but the CA signed it, not its own key.
        assertFalse(Pin.accepts(listOf(leaf), leafPin))
        // A self-signed certificate is its own anchor.
        assertTrue(Pin.accepts(listOf(ca), caPin))
    }

    @Test
    fun `another pin, no pin, and an empty chain do not pass`() {
        assertFalse(Pin.accepts(listOf(leaf, ca), Pin.spki(other)))
        assertFalse(Pin.accepts(listOf(leaf, ca), null))
        assertFalse(Pin.accepts(listOf(leaf, ca), ""))
        assertFalse(Pin.accepts(emptyList(), caPin))
    }

    @Test
    fun `a leaf the pinned CA did not sign does not pass even with the CA in the chain`() {
        // `other` is a CA of its own; a chain led by it is not vouched for by `ca`.
        assertFalse(Pin.accepts(listOf(other, ca), caPin))
    }

    @Test
    fun `the trust manager lets a chain the system does not know through on the pin, and refuses it without`() {
        val system = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = Unit

            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                throw CertificateException("unknown issuer")
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        PinnedTrustManager(system) { caPin }.checkServerTrusted(arrayOf(leaf, ca), "ECDHE_ECDSA")
        val refused = try {
            PinnedTrustManager(system) { null }.checkServerTrusted(arrayOf(leaf, ca), "ECDHE_ECDSA")
            false
        } catch (e: CertificateException) {
            true
        }
        assertTrue(refused)
    }

    companion object {
        private const val CA = """-----BEGIN CERTIFICATE-----
MIIBhzCCAS2gAwIBAgIUMhtsbvZ/d2kyE0AFaIRTUVS/z8EwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNVGVzdCBQbGFudCBDQTAgFw0yNjEwMjMwNzUxMzFaGA8yMTI2
MDkyOTA3NTEzMVowGDEWMBQGA1UEAwwNVGVzdCBQbGFudCBDQTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABOV/OJOU3EgkI1EpR2/CHXKr4/7+cIogtKF5rQQtVQmi
2K5MLw4SRsCva1npeYTNTNl/QMYkfTRpsmm7NxEg3cKjUzBRMB0GA1UdDgQWBBRY
5V8BkJMgYPKPJKkcUWw+VPVm8zAfBgNVHSMEGDAWgBRY5V8BkJMgYPKPJKkcUWw+
VPVm8zAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQD552N5qx5S
3EZU+ktn/T3y/FskXVDgGrn7ECcdCOLCggIgdhZoym5iALOHcp8x8BiRcCm9yyn/
znu7WSTjnfs2d7Q=
-----END CERTIFICATE-----"""
        private const val LEAF = """-----BEGIN CERTIFICATE-----
MIIBijCCATCgAwIBAgIUKsylBjPauMRHYemBVgIW2bYSRZkwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNVGVzdCBQbGFudCBDQTAgFw0yNjEwMjMwNzUxMzFaGA8yMTI2
MDkyOTA3NTEzMVowFTETMBEGA1UEAwwKcGxhbnQudGVzdDBZMBMGByqGSM49AgEG
CCqGSM49AwEHA0IABG1vZtCft0Z40zd+xySlNIW3RIcJbvZgm/NxkcgC6mXN8dXw
0CWAXx3/BI4Zy0XInUj4Bc8Z2waFhzo1y79xWMajWTBXMBUGA1UdEQQOMAyCCnBs
YW50LnRlc3QwHQYDVR0OBBYEFBk+q4YSzQp0AjrO+xKWuh0GKz5iMB8GA1UdIwQY
MBaAFFjlXwGQkyBg8o8kqRxRbD5U9WbzMAoGCCqGSM49BAMCA0gAMEUCIQCeZ7Jk
srY3kqGqcU1uso2eZnefugB3nLGXnE93Ifjc9QIgIVD2u6Cpi8+q39SaGwk4jcWf
hhDMQwPW7mTjVjdG6iE=
-----END CERTIFICATE-----"""
        private const val OTHER = """-----BEGIN CERTIFICATE-----
MIIBfDCCASOgAwIBAgIURd2JnPd/asVmvLJyjo3A0G9xL5owCgYIKoZIzj0EAwIw
EzERMA8GA1UEAwwIT3RoZXIgQ0EwIBcNMjYxMDIzMDc1MTMxWhgPMjEyNjA5Mjkw
NzUxMzFaMBMxETAPBgNVBAMMCE90aGVyIENBMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEqHms1EcBP9ODPYT8PnG5h71jyoCSfvyQsGOBC5Y2FzJbb26ue0YPyDzE
j+QMSxhc9+E5ZfKsz1VooqzLnqMwiKNTMFEwHQYDVR0OBBYEFMOf0Aqc6aaHD3Sx
FKZWWki3vjF+MB8GA1UdIwQYMBaAFMOf0Aqc6aaHD3SxFKZWWki3vjF+MA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgBG+SmUrVWclXcpH2qFUyEjQy
d8Z5C3jKBbk/StHauWwCIAZSbHNwyxgOfto9i6kYdmmCKAqUSRk+9EoYF1XAgwJY
-----END CERTIFICATE-----"""
    }
}
