import Foundation
import Security

/// Whether this Mac's trust settings accept the server's certificate, answered inside the app. The
/// disk-image build asks `security verify-cert`; the Mac App Store build cannot rely on spawning it, and
/// evaluating the leaf the way a browser would is the more honest answer anyway: the chain, the host
/// name and the person's trust settings.
public enum TrustCheck {
    /// `leafDER`: the server certificate (`server.crt`), checked as a TLS server certificate for `host`.
    public static func isTrusted(leafDER: Data, host: String = "127.0.0.1") -> Bool {
        guard let certificate = SecCertificateCreateWithData(nil, leafDER as CFData) else { return false }
        var trust: SecTrust?
        let policy = SecPolicyCreateSSL(true, host as CFString)
        guard SecTrustCreateWithCertificates(certificate, policy, &trust) == errSecSuccess, let trust else { return false }
        return SecTrustEvaluateWithError(trust, nil)
    }
}
