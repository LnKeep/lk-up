import CryptoKit
import Foundation
import Security

/// SPKI fingerprints in the format the LineKeeper Up server publishes in `GET /api/health`:
/// `"sha256:<base64>"` of SHA-256 over the DER SubjectPublicKeyInfo of the **CA** certificate
/// (plan 5.3). The phone stores that exact string under the Preferences key `lkup.pinned_spki`
/// and compares it against every certificate in the chain a server presents.
enum SpkiPinning {
    static let fingerprintPrefix = "sha256:"

    /// `"sha256:<base64>"` of the certificate's SubjectPublicKeyInfo, or nil when Security.framework
    /// cannot export the public key (unsupported key type, e.g. Ed25519).
    static func fingerprint(of certificate: SecCertificate) -> String? {
        guard let spki = subjectPublicKeyInfo(of: certificate) else {
            return nil
        }
        let digest = SHA256.hash(data: spki)
        return fingerprintPrefix + Data(digest).base64EncodedString()
    }

    /// Fingerprints of every certificate in the presented chain, leaf first. The LineKeeper Up server sends
    /// leaf + CA, so the CA fingerprint (the pinned one) is normally the last element.
    static func fingerprints(of trust: SecTrust) -> [String] {
        return certificates(of: trust).compactMap(fingerprint(of:))
    }

    static func certificates(of trust: SecTrust) -> [SecCertificate] {
        // iOS 15+; the deployment target is 15.5 (required by GoogleMLKit 7).
        return (SecTrustCopyCertificateChain(trust) as? [SecCertificate]) ?? []
    }

    /// DER SubjectPublicKeyInfo of the certificate's public key.
    ///
    /// Security.framework only exports the *raw* key via `SecKeyCopyExternalRepresentation`:
    /// X9.63 `04 || X || Y` for EC keys and PKCS#1 `RSAPublicKey` for RSA keys. The SPKI wrapper
    /// is rebuilt here from the key attributes:
    ///
    ///     SubjectPublicKeyInfo ::= SEQUENCE {
    ///       algorithm        AlgorithmIdentifier,
    ///       subjectPublicKey BIT STRING }
    ///
    /// For cross-checking against other implementations, the fixed prefixes this produces are:
    ///   P-256    `3059 3013 0607 2a8648ce3d0201 0608 2a8648ce3d030107 0342 00` (26 bytes) + 65 raw bytes
    ///   P-384    `3076 3010 0607 2a8648ce3d0201 0605 2b81040022 0362 00`       (23 bytes) + 97 raw bytes
    ///   RSA-2048 `30820122 300d 0609 2a864886f70d010101 0500 0382010f 00`      (24 bytes) + 270 raw bytes
    ///            (270 = PKCS#1 RSAPublicKey with a 2048-bit modulus and e = 65537)
    ///   RSA-4096 `30820222 300d 0609 2a864886f70d010101 0500 0382020f 00`      (24 bytes) + 526 raw bytes
    /// Lengths are computed, so odd exponents or curves other than those above still encode correctly.
    static func subjectPublicKeyInfo(of certificate: SecCertificate) -> Data? {
        guard let key = SecCertificateCopyKey(certificate),
              let attributes = SecKeyCopyAttributes(key) as? [CFString: Any],
              let keyType = attributes[kSecAttrKeyType] as? String,
              let raw = SecKeyCopyExternalRepresentation(key, nil) as Data? else {
            return nil
        }
        let bits = attributes[kSecAttrKeySizeInBits] as? Int ?? 0
        guard let algorithm = algorithmIdentifier(keyType: keyType, bits: bits) else {
            return nil
        }
        return DER.sequence([algorithm, DER.bitString(raw)])
    }

    private static let rsaKeyType = kSecAttrKeyTypeRSA as String
    private static let ecKeyType = kSecAttrKeyTypeECSECPrimeRandom as String

    private static func algorithmIdentifier(keyType: String, bits: Int) -> Data? {
        switch keyType {
        case rsaKeyType:
            // rsaEncryption 1.2.840.113549.1.1.1 with NULL parameters
            return DER.sequence([OID.rsaEncryption, DER.null])
        case ecKeyType:
            // id-ecPublicKey 1.2.840.10045.2.1 with the named curve as parameters
            let curve: Data
            switch bits {
            case 256: curve = OID.prime256v1
            case 384: curve = OID.secp384r1
            case 521: curve = OID.secp521r1
            default: return nil
            }
            return DER.sequence([OID.ecPublicKey, curve])
        default:
            return nil
        }
    }

    private enum OID {
        static let rsaEncryption = Data([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01])
        static let ecPublicKey = Data([0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01])
        static let prime256v1 = Data([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])
        static let secp384r1 = Data([0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22])
        static let secp521r1 = Data([0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x23])
    }

    /// Minimal DER encoder: only what SubjectPublicKeyInfo needs.
    enum DER {
        static let null = Data([0x05, 0x00])

        static func sequence(_ parts: [Data]) -> Data {
            return tlv(tag: 0x30, content: parts.reduce(Data(), +))
        }

        static func bitString(_ bytes: Data) -> Data {
            // Leading octet = number of unused bits in the final byte (always 0 for keys).
            return tlv(tag: 0x03, content: Data([0x00]) + bytes)
        }

        static func tlv(tag: UInt8, content: Data) -> Data {
            return Data([tag]) + length(content.count) + content
        }

        static func length(_ count: Int) -> Data {
            if count < 0x80 {
                return Data([UInt8(count)])
            }
            var bytes: [UInt8] = []
            var remaining = count
            while remaining > 0 {
                bytes.insert(UInt8(remaining & 0xff), at: 0)
                remaining >>= 8
            }
            return Data([0x80 | UInt8(bytes.count)]) + bytes
        }
    }
}
