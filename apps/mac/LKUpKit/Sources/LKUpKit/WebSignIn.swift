import Foundation

/// The address "Open web app" opens (plan 5.5): the web app's `/sign-in` with a one-time invite code,
/// which the page uses by itself, so the administrator never types a code. The invite is issued for
/// ten minutes; the server marks it used on the first pairing.
public enum WebSignIn {
    /// Seconds the invite behind the link lives.
    public static let inviteLifetimeS = 600

    /// `https://<host>:<port>/sign-in?code=XXXX-XXXX` for a base such as `https://192.168.1.20:8420`
    /// (with or without a trailing slash). Nil when the base is not an absolute http(s) URL.
    public static func url(base: String, code: String) -> URL? {
        guard var components = URLComponents(string: base.trimmingCharacters(in: .whitespacesAndNewlines)),
            let scheme = components.scheme, scheme == "https" || scheme == "http",
            let host = components.host, !host.isEmpty
        else { return nil }
        components.path = "/sign-in"
        components.queryItems = [URLQueryItem(name: "code", value: InviteCode.display(code) ?? code)]
        return components.url
    }

    /// The base "Open web app" uses: this Mac's loopback address. It is always in the server's
    /// certificate and is there whatever the network is, while the first LAN address may belong to a
    /// VPN tunnel or be one the Mac no longer has.
    public static func localBase(port: Int) -> String {
        "https://127.0.0.1:\(port)"
    }

    /// The plain web app address, for a browser that is already signed in.
    public static func appUrl(base: String) -> URL? {
        guard let components = URLComponents(string: base.trimmingCharacters(in: .whitespacesAndNewlines)),
            let scheme = components.scheme, scheme == "https" || scheme == "http",
            components.host?.isEmpty == false
        else { return nil }
        return components.url
    }
}
