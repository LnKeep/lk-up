import Foundation
import Security

public enum ServerClientError: Error, Equatable, Sendable, CustomStringConvertible {
    /// The server answered with an error status; `error` is the body's `error`/`code`, `reason` on `409 rejected`.
    case http(status: Int, error: String?, reason: String?)
    case transport(String)
    case decoding(String)
    /// The certificate chain was not signed by the CA we anchor on.
    case untrusted

    public var description: String {
        switch self {
        case .http(let status, let error, let reason):
            return "HTTP \(status)" + (error.map { " \($0)" } ?? "") + (reason.map { " (\($0))" } ?? "")
        case .transport(let message): return message
        case .decoding(let message): return "bad response: \(message)"
        case .untrusted: return "certificate not signed by the expected CA"
        }
    }

    /// The `error` code of an HTTP error, when there is one.
    public var code: String? {
        if case .http(_, let error, _) = self { return error }
        return nil
    }

    public var isUnauthorized: Bool {
        if case .http(let status, _, _) = self { return status == 401 || status == 403 }
        return false
    }
}

/// Accepts exactly the chains that the local CA (`ca.crt` of the data dir) signed. Hostname checks stay
/// on: the leaf carries `127.0.0.1` in its SAN, which is where the app connects.
final class TrustDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let anchorsDER: [Data]

    init(anchorsDER: [Data]) {
        self.anchorsDER = anchorsDER
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
            let trust = challenge.protectionSpace.serverTrust
        else { return (.performDefaultHandling, nil) }
        let anchors = anchorsDER.compactMap { SecCertificateCreateWithData(nil, $0 as CFData) }
        guard !anchors.isEmpty else { return (.cancelAuthenticationChallenge, nil) }
        SecTrustSetAnchorCertificates(trust, anchors as CFArray)
        SecTrustSetAnchorCertificatesOnly(trust, true)
        var error: CFError?
        if SecTrustEvaluateWithError(trust, &error) {
            return (.useCredential, URLCredential(trust: trust))
        }
        return (.cancelAuthenticationChallenge, nil)
    }
}

/// HTTP client for the local server: health, pairing, session and `/api/admin/*`.
public struct ServerClient: Sendable {
    public var baseURL: URL
    public var token: String?
    /// Sent as `X-Lkup-Client` (the server's client version gate, README "Client version"); the app's version.
    public var clientVersion: String
    private let session: URLSession

    public static let clientVersionHeader = "X-Lkup-Client"

    /// - Parameters:
    ///   - anchorsDER: the CA certificate(s) to trust; nothing else is accepted.
    ///   - timeout: per-request timeout (snapshots of a large database take a while).
    public init(
        baseURL: URL,
        anchorsDER: [Data],
        token: String? = nil,
        timeout: TimeInterval = 30,
        clientVersion: String = ServerClient.defaultClientVersion
    ) {
        self.baseURL = baseURL
        self.token = token
        self.clientVersion = clientVersion
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.session = URLSession(configuration: config, delegate: TrustDelegate(anchorsDER: anchorsDER), delegateQueue: nil)
    }

    /// `CFBundleShortVersionString` of the running app, else the version the server implies for headerless clients.
    public static var defaultClientVersion: String {
        semVer(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.2.0"
    }

    /// The server gate wants `x.y.z`; an app version such as the store's `1.0` is padded to `1.0.0`.
    /// Nil for anything that is not dotted numbers.
    public static func semVer(_ version: String?) -> String? {
        guard let version, !version.isEmpty else { return nil }
        let parts = version.split(separator: ".", omittingEmptySubsequences: false)
        guard (1...3).contains(parts.count), parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }) else {
            return parts.count > 3 && parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }) ? version : nil
        }
        return (parts.map(String.init) + ["0", "0"]).prefix(3).joined(separator: ".")
    }

    public static func localURL(port: Int) -> URL {
        URL(string: "https://127.0.0.1:\(port)")!
    }

    public func withToken(_ token: String?) -> ServerClient {
        var copy = self
        copy.token = token
        return copy
    }

    // MARK: - endpoints

    public func health() async throws -> HealthResponse {
        try await get("/api/health", as: HealthResponse.self, authenticated: false)
    }

    public func pair(_ request: PairRequest) async throws -> PairResponse {
        try await post("/api/pair", body: request, as: PairResponse.self, authenticated: false)
    }

    public func session() async throws -> SessionInfo {
        try await get("/api/session", as: SessionInfo.self)
    }

    public func people() async throws -> [AdminPerson] {
        try await get("/api/admin/people", as: PeopleResponse.self).people
    }

    public func createPerson(name: String, role: Role, siteId: String? = nil, email: String? = nil) async throws -> String {
        try await post(
            "/api/admin/people",
            body: CreatePersonRequest(name: name, role: role, siteId: siteId, email: email),
            as: CreatePersonResponse.self
        ).personId
    }

    public func createInvite(personId: String, expiresInS: Int? = nil) async throws -> InviteResponse {
        try await post(
            "/api/admin/invites",
            body: CreateInviteRequest(personId: personId, expiresInS: expiresInS),
            as: InviteResponse.self
        )
    }

    public func revokeNode(_ nodeId: String) async throws -> RevokeResponse {
        try await post("/api/admin/nodes/\(nodeId)/revoke", body: nil as Empty?, as: RevokeResponse.self)
    }

    public func journal() async throws -> JournalStatus {
        try await get("/api/admin/journal", as: JournalStatus.self)
    }

    public func snapshot() async throws -> SnapshotResponse {
        try await post("/api/admin/snapshot", body: nil as Empty?, as: SnapshotResponse.self)
    }

    /// `GET /api/admin/snapshots`: the backups directory and every snapshot in it, newest first.
    public func snapshots() async throws -> SnapshotsResponse {
        try await get("/api/admin/snapshots", as: SnapshotsResponse.self)
    }

    // MARK: - setup assistant (contracts §18)

    /// `PATCH /api/admin/people/:id`: name and email of a person (the admin's own in the assistant).
    public func updatePerson(_ personId: String, _ patch: UpdatePersonRequest) async throws {
        try await sendNoContent(request("/api/admin/people/\(personId)", method: "PATCH"), body: patch)
    }

    /// `POST /api/admin/people/:id/password`: sets or replaces the person's password (technician and up).
    public func setPassword(personId: String, password: String) async throws {
        try await sendNoContent(request("/api/admin/people/\(personId)/password", method: "POST"), body: SetPasswordRequest(newPassword: password))
    }

    public func plant() async throws -> PlantInfo {
        try await get("/api/admin/plant", as: PlantInfo.self)
    }

    /// `PATCH /api/admin/plant`: org name, site name, time zone, the setup completion stamp.
    public func updatePlant(_ patch: PlantPatch) async throws -> PlantInfo {
        var req = request("/api/admin/plant", method: "PATCH")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try Api.encoder.encode(patch)
        return try await send(req, as: PlantInfo.self)
    }

    public func createWorkOrder(_ input: CreateWorkOrderRequest) async throws -> CreateWorkOrderResponse {
        try await post("/api/admin/work-orders", body: input, as: CreateWorkOrderResponse.self)
    }

    /// `GET /api/admin/work-orders[?assignee_id=]`: live work orders, newest first.
    public func workOrders(assigneeId: String? = nil) async throws -> [WorkOrderSummary] {
        let query = assigneeId.map { [URLQueryItem(name: "assignee_id", value: $0)] } ?? []
        return try await send(request("/api/admin/work-orders", method: "GET", query: query), as: WorkOrdersResponse.self).workOrders
    }

    /// The configuration profile that carries the CA (`/api/trust/lkup-ca.mobileconfig`, contracts §51):
    /// installing it in System Settings makes this Mac's browsers trust the server. Needs no token.
    public func trustProfile() async throws -> Data {
        var req = request("/api/trust/lkup-ca.mobileconfig", method: "GET", authenticated: false)
        req.setValue("application/x-apple-aspen-config", forHTTPHeaderField: "Accept")
        return try await raw(req)
    }

    // MARK: - plumbing

    private struct Empty: Encodable {}

    private func get<T: Decodable>(_ path: String, as type: T.Type, authenticated: Bool = true) async throws -> T {
        try await send(request(path, method: "GET", authenticated: authenticated), as: type)
    }

    private func post<B: Encodable, T: Decodable>(
        _ path: String,
        body: B?,
        as type: T.Type,
        authenticated: Bool = true
    ) async throws -> T {
        var req = request(path, method: "POST", authenticated: authenticated)
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try Api.encoder.encode(body)
        }
        return try await send(req, as: type)
    }

    /// A request that expects `204` (or any 2xx) and no body.
    private func sendNoContent<B: Encodable>(_ request: URLRequest, body: B) async throws {
        var req = request
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try Api.encoder.encode(body)
        _ = try await raw(req)
    }

    private func request(_ path: String, method: String, authenticated: Bool = true, query: [URLQueryItem] = []) -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.path = path
        components.queryItems = query.isEmpty ? nil : query
        var req = URLRequest(url: components.url ?? baseURL.appendingPathComponent(path))
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(clientVersion, forHTTPHeaderField: Self.clientVersionHeader)
        if authenticated, let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return req
    }

    private func send<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        let data = try await raw(request)
        do {
            return try Api.decoder.decode(type, from: data)
        } catch {
            throw ServerClientError.decoding(String(describing: error))
        }
    }

    /// The body of a 2xx answer; every other outcome is a `ServerClientError`.
    private func raw(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError where error.code == .serverCertificateUntrusted || error.code == .cancelled {
            throw ServerClientError.untrusted
        } catch {
            throw ServerClientError.transport(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw ServerClientError.transport("not an HTTP response") }
        guard (200..<300).contains(http.statusCode) else {
            let body = try? Api.decoder.decode(ApiErrorBody.self, from: data)
            throw ServerClientError.http(status: http.statusCode, error: body?.message, reason: body?.reason)
        }
        return data
    }
}

/// Accepts any server certificate. Used only to read `/api/health` of whatever owns our port when our
/// CA rejected it, so the menu can name the other instance; nothing else goes through it.
final class PermissiveTrustDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
            let trust = challenge.protectionSpace.serverTrust
        else { return (.performDefaultHandling, nil) }
        return (.useCredential, URLCredential(trust: trust))
    }
}

extension ServerClient {
    /// One health probe classified for `ServerState.classify`.
    public func probe() async -> ProbeResult {
        do {
            return .health(try await health())
        } catch let error as ServerClientError {
            switch error {
            case .http, .decoding: return .otherService
            case .untrusted:
                if let foreign = await Self.foreignHealth(baseURL: baseURL) { return .foreignHealth(foreign) }
                return .otherService
            case .transport: return .unreachable
            }
        } catch {
            return .unreachable
        }
    }

    static func foreignHealth(baseURL: URL) async -> HealthResponse? {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: config, delegate: PermissiveTrustDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: baseURL.appendingPathComponent("/api/health"))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await session.data(for: request),
            (response as? HTTPURLResponse)?.statusCode == 200
        else { return nil }
        return try? HealthResponse.parse(data)
    }
}
