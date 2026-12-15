import Foundation

/// Roles of `@lkup/schema` (`ROLES`), the values `POST /api/admin/people` accepts.
public enum Role: String, Codable, CaseIterable, Sendable, Identifiable {
    case `operator`
    case technician
    case manager
    case admin

    public var id: String { rawValue }
}

/// Node kinds `POST /api/pair` accepts (`PAIR_NODE_KINDS`); the app is a `station`.
public enum PairNodeKind: String, Codable, Sendable {
    case phone
    case browser
    case station
}

public struct PairNode: Codable, Equatable, Sendable {
    public var nodeId: String
    /// Raw Ed25519 public key, 32 bytes, standard base64.
    public var publicKey: String
    public var kind: PairNodeKind
    public var label: String?

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case publicKey = "public_key"
        case kind
        case label
    }

    public init(nodeId: String, publicKey: String, kind: PairNodeKind, label: String?) {
        self.nodeId = nodeId
        self.publicKey = publicKey
        self.kind = kind
        self.label = label
    }
}

/// The proof that the caller holds the node's key (contracts §128.3): the server wants it when a
/// pairing re-binds a node it already knows to another person. `sig` is the Ed25519 signature of
/// `NodeIdentity.nodeProofMessage(instanceId:nodeId:at:)`, standard base64; `at` is epoch milliseconds.
public struct NodeProof: Codable, Equatable, Sendable {
    public var at: Int64
    public var sig: String

    public init(at: Int64, sig: String) {
        self.at = at
        self.sig = sig
    }
}

public struct PairRequest: Codable, Equatable, Sendable {
    public var code: String
    public var node: PairNode
    public var nodeProof: NodeProof?

    enum CodingKeys: String, CodingKey {
        case code
        case node
        case nodeProof = "node_proof"
    }

    public init(code: String, node: PairNode, nodeProof: NodeProof? = nil) {
        self.code = code
        self.node = node
        self.nodeProof = nodeProof
    }
}

public struct PairResponse: Decodable, Equatable, Sendable {
    public var token: String
    public var personId: String
    public var role: String
    public var siteIds: [String]
    public var nodeId: String
    public var instanceId: String
    public var epoch: String
    public var fingerprint: String?

    enum CodingKeys: String, CodingKey {
        case token
        case personId = "person_id"
        case role
        case siteIds = "site_ids"
        case nodeId = "node_id"
        case instanceId = "instance_id"
        case epoch
        case fingerprint
    }
}

/// `GET /api/session`: role and sites are live (from memberships).
public struct SessionInfo: Decodable, Equatable, Sendable {
    public var personId: String
    public var role: String
    public var siteIds: [String]
    public var nodeId: String
    public var epoch: String

    enum CodingKeys: String, CodingKey {
        case personId = "person_id"
        case role
        case siteIds = "site_ids"
        case nodeId = "node_id"
        case epoch
    }

    public var isAdmin: Bool { role == Role.admin.rawValue }
}

public struct AdminNode: Decodable, Equatable, Sendable, Identifiable {
    public var nodeId: String
    public var kind: String
    public var label: String?
    public var createdAt: Int64
    public var lastSeenAt: Int64?
    public var revokedAt: Int64?
    /// "Forget device" (plan 5.5): the node may never pair again with this key.
    public var forgottenAt: Int64?

    public var id: String { nodeId }
    public var isRevoked: Bool { revokedAt != nil || forgottenAt != nil }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case kind
        case label
        case createdAt = "created_at"
        case lastSeenAt = "last_seen_at"
        case revokedAt = "revoked_at"
        case forgottenAt = "forgotten_at"
    }

    public init(nodeId: String, kind: String, label: String?, createdAt: Int64, lastSeenAt: Int64?, revokedAt: Int64?, forgottenAt: Int64? = nil) {
        self.nodeId = nodeId
        self.kind = kind
        self.label = label
        self.createdAt = createdAt
        self.lastSeenAt = lastSeenAt
        self.revokedAt = revokedAt
        self.forgottenAt = forgottenAt
    }
}

/// One row of `GET /api/admin/people` (contracts §16: `email`, `has_password`, `has_pin` are flags only).
public struct AdminPerson: Decodable, Equatable, Sendable, Identifiable {
    public var personId: String
    public var name: String
    /// The login of `POST /api/sign-in`; nil until set.
    public var email: String?
    /// Highest live role; nil when the person has no membership or the server sent an unknown role.
    public var role: Role?
    public var siteIds: [String]
    public var createdAt: Int64
    public var hasPassword: Bool
    public var hasPin: Bool
    public var nodes: [AdminNode]

    public var id: String { personId }

    enum CodingKeys: String, CodingKey {
        case personId = "person_id"
        case name
        case email
        case role
        case siteIds = "site_ids"
        case createdAt = "created_at"
        case hasPassword = "has_password"
        case hasPin = "has_pin"
        case nodes
    }

    public init(
        personId: String,
        name: String,
        email: String? = nil,
        role: Role?,
        siteIds: [String],
        createdAt: Int64,
        hasPassword: Bool = false,
        hasPin: Bool = false,
        nodes: [AdminNode]
    ) {
        self.personId = personId
        self.name = name
        self.email = email
        self.role = role
        self.siteIds = siteIds
        self.createdAt = createdAt
        self.hasPassword = hasPassword
        self.hasPin = hasPin
        self.nodes = nodes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        personId = try c.decode(String.self, forKey: .personId)
        name = try c.decode(String.self, forKey: .name)
        email = try c.decodeIfPresent(String.self, forKey: .email)
        role = (try c.decodeIfPresent(String.self, forKey: .role)).flatMap(Role.init(rawValue:))
        siteIds = try c.decodeIfPresent([String].self, forKey: .siteIds) ?? []
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        hasPassword = try c.decodeIfPresent(Bool.self, forKey: .hasPassword) ?? false
        hasPin = try c.decodeIfPresent(Bool.self, forKey: .hasPin) ?? false
        nodes = try c.decodeIfPresent([AdminNode].self, forKey: .nodes) ?? []
    }

    /// A live (not revoked, not forgotten) phone bound to this person.
    public var hasPhone: Bool { nodes.contains { $0.kind == "phone" && !$0.isRevoked } }
}

public struct PeopleResponse: Decodable, Sendable {
    public var people: [AdminPerson]
}

public struct CreatePersonRequest: Encodable, Equatable, Sendable {
    public var name: String
    public var role: Role
    public var siteId: String?
    /// The login of `POST /api/sign-in` (contracts §18); omitted when nil.
    public var email: String?

    enum CodingKeys: String, CodingKey {
        case name
        case role
        case siteId = "site_id"
        case email
    }

    public init(name: String, role: Role, siteId: String? = nil, email: String? = nil) {
        self.name = name
        self.role = role
        self.siteId = siteId
        self.email = email
    }
}

/// `PATCH /api/admin/people/:id` (contracts §18): only the given fields change; `clearEmail` sends `email: null`.
public struct UpdatePersonRequest: Encodable, Equatable, Sendable {
    public var name: String?
    public var email: String?
    public var clearEmail: Bool

    enum CodingKeys: String, CodingKey {
        case name
        case email
    }

    public init(name: String? = nil, email: String? = nil, clearEmail: Bool = false) {
        self.name = name
        self.email = email
        self.clearEmail = clearEmail
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(name, forKey: .name)
        if clearEmail {
            try c.encodeNil(forKey: .email)
        } else {
            try c.encodeIfPresent(email, forKey: .email)
        }
    }
}

/// `POST /api/admin/people/:id/password` (contracts §16).
public struct SetPasswordRequest: Encodable, Equatable, Sendable {
    public var newPassword: String

    enum CodingKeys: String, CodingKey {
        case newPassword = "new_password"
    }

    public init(newPassword: String) {
        self.newPassword = newPassword
    }
}

public struct CreatePersonResponse: Decodable, Sendable {
    public var personId: String

    enum CodingKeys: String, CodingKey {
        case personId = "person_id"
    }
}

public struct CreateInviteRequest: Encodable, Equatable, Sendable {
    public var personId: String
    public var expiresInS: Int?

    enum CodingKeys: String, CodingKey {
        case personId = "person_id"
        case expiresInS = "expires_in_s"
    }

    public init(personId: String, expiresInS: Int? = nil) {
        self.personId = personId
        self.expiresInS = expiresInS
    }
}

public struct InviteResponse: Decodable, Equatable, Sendable {
    /// `XXXX-XXXX`, base32 `A-Z2-7`.
    public var code: String
    /// Unix milliseconds.
    public var expiresAt: Int64

    enum CodingKeys: String, CodingKey {
        case code
        case expiresAt = "expires_at"
    }

    public init(code: String, expiresAt: Int64) {
        self.code = code
        self.expiresAt = expiresAt
    }

    public var expiresAtDate: Date { Date(timeIntervalSince1970: Double(expiresAt) / 1000) }
}

public struct RevokeResponse: Decodable, Equatable, Sendable {
    public var nodeId: String
    public var revokedAt: Int64

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case revokedAt = "revoked_at"
    }
}

/// `GET /api/admin/journal`.
public struct JournalStatus: Decodable, Equatable, Sendable {
    public var exportedSeq: Int
    public var exportedAt: Int64?
    public var seqHigh: Int
    public var lagOps: Int

    enum CodingKeys: String, CodingKey {
        case exportedSeq = "exported_seq"
        case exportedAt = "exported_at"
        case seqHigh = "seq_high"
        case lagOps = "lag_ops"
    }
}

/// `POST /api/admin/snapshot`.
public struct SnapshotResponse: Decodable, Equatable, Sendable {
    /// Absolute path of the `VACUUM INTO` file under `backups/snapshots`.
    public var file: String
    public var seqHigh: Int
    public var epoch: String

    enum CodingKeys: String, CodingKey {
        case file
        case seqHigh = "seq_high"
        case epoch
    }
}

// MARK: - plant (contracts §18)

/// `GET /api/admin/plant` → `org`: the organization, with the setup wizard's completion stamp.
public struct PlantOrg: Decodable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var currency: String?
    /// Unix milliseconds when the first-run setup was finished (either wizard); nil until then.
    public var setupCompletedAt: Int64?

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case currency
        case setupCompletedAt = "setup_completed_at"
    }

    public init(id: String, name: String, currency: String? = nil, setupCompletedAt: Int64? = nil) {
        self.id = id
        self.name = name
        self.currency = currency
        self.setupCompletedAt = setupCompletedAt
    }
}

public struct PlantSite: Decodable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var code: String?
    public var timezone: String
    public var locale: String
    public var currency: String

    public init(id: String, name: String, code: String? = nil, timezone: String, locale: String, currency: String) {
        self.id = id
        self.name = name
        self.code = code
        self.timezone = timezone
        self.locale = locale
        self.currency = currency
    }
}

/// `GET /api/admin/plant` and the answer of `PATCH`: the live org and the live sites, oldest first.
public struct PlantInfo: Decodable, Equatable, Sendable {
    public var org: PlantOrg
    public var sites: [PlantSite]

    public init(org: PlantOrg, sites: [PlantSite]) {
        self.org = org
        self.sites = sites
    }

    /// The oldest site: where the assistant's people and the first task go.
    public var mainSite: PlantSite? { sites.first }
}

/// `PATCH /api/admin/plant`: only the given fields change; `clearSetupCompleted` sends `setup_completed_at: null`.
public struct PlantPatch: Encodable, Equatable, Sendable {
    public var orgName: String?
    public var siteId: String?
    public var siteName: String?
    public var timezone: String?
    public var setupCompletedAt: Int64?
    public var clearSetupCompleted: Bool

    enum CodingKeys: String, CodingKey {
        case orgName = "org_name"
        case siteId = "site_id"
        case siteName = "site_name"
        case timezone
        case setupCompletedAt = "setup_completed_at"
    }

    public init(
        orgName: String? = nil,
        siteId: String? = nil,
        siteName: String? = nil,
        timezone: String? = nil,
        setupCompletedAt: Int64? = nil,
        clearSetupCompleted: Bool = false
    ) {
        self.orgName = orgName
        self.siteId = siteId
        self.siteName = siteName
        self.timezone = timezone
        self.setupCompletedAt = setupCompletedAt
        self.clearSetupCompleted = clearSetupCompleted
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(orgName, forKey: .orgName)
        try c.encodeIfPresent(siteId, forKey: .siteId)
        try c.encodeIfPresent(siteName, forKey: .siteName)
        try c.encodeIfPresent(timezone, forKey: .timezone)
        if clearSetupCompleted {
            try c.encodeNil(forKey: .setupCompletedAt)
        } else {
            try c.encodeIfPresent(setupCompletedAt, forKey: .setupCompletedAt)
        }
    }
}

// MARK: - work orders (contracts §18)

/// `WO_STATUSES` of `@lkup/schema`; the phone moves the first task `open → in_progress → done`.
public enum WorkOrderStatus: String, Codable, Sendable, CaseIterable {
    case open
    case inProgress = "in_progress"
    case onHold = "on_hold"
    case done
    case closed

    /// `done` or `closed`: the technician finished it.
    public var isFinished: Bool { self == .done || self == .closed }
}

public enum WorkOrderPriority: String, Codable, Sendable, CaseIterable {
    case low
    case medium
    case high
    case critical
}

/// `POST /api/admin/work-orders`.
public struct CreateWorkOrderRequest: Encodable, Equatable, Sendable {
    public var title: String
    public var description: String?
    public var assigneeId: String?
    public var siteId: String?
    public var priority: WorkOrderPriority?

    enum CodingKeys: String, CodingKey {
        case title
        case description
        case assigneeId = "assignee_id"
        case siteId = "site_id"
        case priority
    }

    public init(title: String, description: String? = nil, assigneeId: String? = nil, siteId: String? = nil, priority: WorkOrderPriority? = nil) {
        self.title = title
        self.description = description
        self.assigneeId = assigneeId
        self.siteId = siteId
        self.priority = priority
    }
}

public struct CreateWorkOrderResponse: Decodable, Equatable, Sendable {
    public var workOrderId: String
    /// `WO-{n}` as the authority numbered it.
    public var number: String?

    enum CodingKeys: String, CodingKey {
        case workOrderId = "work_order_id"
        case number
    }

    public init(workOrderId: String, number: String?) {
        self.workOrderId = workOrderId
        self.number = number
    }
}

/// One row of `GET /api/admin/work-orders`.
public struct WorkOrderSummary: Decodable, Equatable, Sendable, Identifiable {
    public var workOrderId: String
    public var number: String?
    public var title: String
    public var description: String?
    /// The server's word; `status` is nil for a value this app does not know.
    public var statusRaw: String
    public var priority: String
    public var type: String
    public var siteId: String
    public var assigneeId: String?
    public var createdAt: Int64
    public var updatedAt: Int64
    public var closedAt: Int64?

    public var id: String { workOrderId }
    public var status: WorkOrderStatus? { WorkOrderStatus(rawValue: statusRaw) }

    enum CodingKeys: String, CodingKey {
        case workOrderId = "work_order_id"
        case number
        case title
        case description
        case statusRaw = "status"
        case priority
        case type
        case siteId = "site_id"
        case assigneeId = "assignee_id"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case closedAt = "closed_at"
    }

    public init(
        workOrderId: String,
        number: String?,
        title: String,
        description: String? = nil,
        status: WorkOrderStatus,
        priority: String = "medium",
        type: String = "corrective",
        siteId: String,
        assigneeId: String?,
        createdAt: Int64,
        updatedAt: Int64,
        closedAt: Int64? = nil
    ) {
        self.workOrderId = workOrderId
        self.number = number
        self.title = title
        self.description = description
        self.statusRaw = status.rawValue
        self.priority = priority
        self.type = type
        self.siteId = siteId
        self.assigneeId = assigneeId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.closedAt = closedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workOrderId = try c.decode(String.self, forKey: .workOrderId)
        number = try c.decodeIfPresent(String.self, forKey: .number)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description)
        statusRaw = try c.decodeIfPresent(String.self, forKey: .statusRaw) ?? "open"
        priority = try c.decodeIfPresent(String.self, forKey: .priority) ?? "medium"
        type = try c.decodeIfPresent(String.self, forKey: .type) ?? "corrective"
        siteId = try c.decodeIfPresent(String.self, forKey: .siteId) ?? ""
        assigneeId = try c.decodeIfPresent(String.self, forKey: .assigneeId)
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
        closedAt = try c.decodeIfPresent(Int64.self, forKey: .closedAt)
    }
}

public struct WorkOrdersResponse: Decodable, Sendable {
    public var workOrders: [WorkOrderSummary]

    enum CodingKeys: String, CodingKey {
        case workOrders = "work_orders"
    }
}

// MARK: - snapshots (contracts §16)

/// One file of `GET /api/admin/snapshots`, newest first.
public struct SnapshotInfo: Decodable, Equatable, Sendable, Identifiable {
    public var name: String
    public var file: String
    public var size: Int64
    public var createdAt: Int64

    public var id: String { file }

    enum CodingKeys: String, CodingKey {
        case name
        case file
        case size
        case createdAt = "created_at"
    }
}

public struct SnapshotsResponse: Decodable, Equatable, Sendable {
    public var dir: String
    public var snapshots: [SnapshotInfo]
}

/// Error bodies: `{ error }` from most routes, `{ code }` from `/sync/*` conflicts, `reason` on `409 rejected`.
public struct ApiErrorBody: Decodable, Equatable, Sendable {
    public var error: String?
    public var code: String?
    public var reason: String?

    public var message: String? { error ?? code }
}

public enum Api {
    public static let decoder = JSONDecoder()
    public static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys]
        return e
    }()
}
