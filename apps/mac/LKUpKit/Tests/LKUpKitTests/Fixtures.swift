import Foundation

/// Captured from a real first run of `lkup-server-bun-darwin-arm64` (LKUP_PORT=8431): the CA, the leaf
/// with its SAN, `/api/health`, `config.json`. Public material only.
enum Fixtures {
    static let caPEM = """
        -----BEGIN CERTIFICATE-----
        MIIBuDCCAV6gAwIBAgIQA5mrzTi2nSc63NifzRTClzAKBggqhkjOPQQDAjA8MTow
        OAYDVQQDEzFMaW5lS2VlcGVyIFVwIExvY2FsIENBIDAxTTNERTFIVE03V1hTSENY
        N05QRFo2VjNUMB4XDTI2MDkyNTIzMTczOVoXDTQ2MDkyMDIzMjIzOVowPDE6MDgG
        A1UEAxMxTGluZUtlZXBlciBVcCBMb2NhbCBDQSAwMU0zREUxSFRNN1dYU0hDWDdO
        UERaNlYzVDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABLPD5p5aVpfRmzqxFf2F
        OP9YY3f+3QouLERkVUdkuQtKqU3otQQdyWZadWsGxr2xKwhKhy6UuspadwmdqjnR
        TF+jQjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQW
        BBSuiMn0y6gFvIsRtINuzueTVTuFGjAKBggqhkjOPQQDAgNIADBFAiEArhivPfSd
        xyx6oNyA8flvk9JWW2OGfx+msSzaDfF9uyACIEcfRrpg8Ctq/zzcbq+JYQx6jMzG
        y1PmQCxC0Rz1MPXn
        -----END CERTIFICATE-----
        """

    static let leafPEM = """
        -----BEGIN CERTIFICATE-----
        MIICEzCCAbmgAwIBAgIQOddFmClRKSVtGAYhxjW8WzAKBggqhkjOPQQDAjA8MTow
        OAYDVQQDEzFMaW5lS2VlcGVyIFVwIExvY2FsIENBIDAxTTNERTFIVE03V1hTSENY
        N05QRFo2VjNUMB4XDTI2MDkyNTIzMTczOVoXDTI3MTAyNzIzMjIzOVowGTEXMBUG
        A1UEAxMOTWFjQm9va0Fpci5sYW4wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQq
        35eBnjwbYk/CXtAdPn1QtomtGWRU5nxQFe1hsPeXR0mPFgCaDC8KWCX8DZfo3zC9
        VpWrMKJZd4t7fd2vxcDSo4G/MIG8MAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQD
        AgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMEcGA1UdEQRAMD6CDk1hY0Jvb2tBaXIu
        bGFugiAwMU0zREUxSFRNN1dYU0hDWDdOUERaNlYzVC5sb2NhbIcEfwAAAYcEwKgB
        RDAfBgNVHSMEGDAWgBSuiMn0y6gFvIsRtINuzueTVTuFGjAdBgNVHQ4EFgQUY/uZ
        915rAsCqe2ahuH2iHIsiLkkwCgYIKoZIzj0EAwIDSAAwRQIgBVdfG+Doz9ivOGc1
        Hel6U6m7T0fmEns6Hn79IjOnTHACIQCp2lDVrMd0KrSVnOvdsEk637geDMZ/oVcW
        uqPwPCRkAw==
        -----END CERTIFICATE-----
        """

    static let fingerprint = "sha256:HGPXKVM/wh3ktBgnBOOmmH/o21jTMpMgaUUcNCqjYcQ="
    static let instanceId = "01M3DE1HTM7WXSHCX7NPDZ6V3T"

    static let healthJSON = Data(
        """
        {"version":"0.1.0","schema_v":1,"instance_id":"01M3DE1HTM7WXSHCX7NPDZ6V3T","epoch":"01M3DE1HWMY2TDZCMY1T6YTKA8","fingerprint":"sha256:HGPXKVM/wh3ktBgnBOOmmH/o21jTMpMgaUUcNCqjYcQ=","mode":"authority","seq_high":4,"journal_exported_seq":0,"journal_exported_at":null}
        """.utf8)

    static let configJSON = """
        {
          "v": 1,
          "instance_id": "01M3DE1HTM7WXSHCX7NPDZ6V3T",
          "created_at": "2026-09-25T23:22:39.316Z"
        }
        """

    static func tempDir() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("lkupkit-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
}
