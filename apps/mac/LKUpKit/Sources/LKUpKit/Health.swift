import Foundation

/// `GET /api/health` (apps/server/README.md "API"). Key order is the server's contract; decoding ignores it.
public struct HealthResponse: Codable, Equatable, Sendable {
    public var version: String
    public var schemaVersion: Int
    public var instanceId: String
    public var epoch: String
    /// `sha256:<base64>` over the CA certificate's SubjectPublicKeyInfo DER.
    public var fingerprint: String
    public var mode: String
    public var seqHigh: Int
    public var journalExportedSeq: Int
    /// Unix milliseconds of the last confirmed journal export; nil before the first one.
    public var journalExportedAt: Int64?

    enum CodingKeys: String, CodingKey {
        case version
        case schemaVersion = "schema_v"
        case instanceId = "instance_id"
        case epoch
        case fingerprint
        case mode
        case seqHigh = "seq_high"
        case journalExportedSeq = "journal_exported_seq"
        case journalExportedAt = "journal_exported_at"
    }

    public init(
        version: String,
        schemaVersion: Int,
        instanceId: String,
        epoch: String,
        fingerprint: String,
        mode: String,
        seqHigh: Int,
        journalExportedSeq: Int,
        journalExportedAt: Int64?
    ) {
        self.version = version
        self.schemaVersion = schemaVersion
        self.instanceId = instanceId
        self.epoch = epoch
        self.fingerprint = fingerprint
        self.mode = mode
        self.seqHigh = seqHigh
        self.journalExportedSeq = journalExportedSeq
        self.journalExportedAt = journalExportedAt
    }

    public static func parse(_ data: Data) throws -> HealthResponse {
        try JSONDecoder().decode(HealthResponse.self, from: data)
    }

    /// Accepted operations that are not in the journal export yet.
    public var journalLag: Int { max(0, seqHigh - journalExportedSeq) }

    /// Age of the last export at `now`; nil when nothing was exported yet.
    public func journalExportAge(now: Date) -> TimeInterval? {
        guard let at = journalExportedAt else { return nil }
        return max(0, now.timeIntervalSince1970 - Double(at) / 1000)
    }
}
