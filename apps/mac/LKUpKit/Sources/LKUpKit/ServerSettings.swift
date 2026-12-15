import Foundation

/// `<group container>/server.json` — what the sandboxed server helper reads when launchd starts it
/// (`LKUP_APP_GROUP`, contracts §111). The helper's plist is static and cannot carry the person's port,
/// so the app writes the values here before it registers or restarts the background item.
public struct ServerSettingsFile: Codable, Equatable, Sendable {
    public var port: Int?
    public var host: String?
    /// Fill an empty plant with the demo plant at the first start (contracts §33).
    public var demo: Bool?

    public init(port: Int? = nil, host: String? = nil, demo: Bool? = nil) {
        self.port = port
        self.host = host
        self.demo = demo
    }

    public init(config: ServerConfig, demo: Bool = false) {
        self.init(port: config.port, host: config.host, demo: demo ? true : nil)
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .prettyPrinted]
        return encoder
    }()

    public func write(to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Self.encoder.encode(self).write(to: url, options: [.atomic])
    }

    public static func read(from url: URL) -> ServerSettingsFile? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ServerSettingsFile.self, from: data)
    }
}
