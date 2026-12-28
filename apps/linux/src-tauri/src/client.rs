//! The HTTP clients of the app (contracts §129, §197). Every request carries `X-Lkup-Client: <VERSION>`
//! for the server's client version gate (contracts §7). Three clients exist: the pinned one, which
//! accepts exactly the chains the pinned plant CA signed and no system root; the first-run one,
//! which verifies nothing and is used for `/api/health` and `/api/trust/ca.crt` only, until a pin
//! exists; and the system-store one for step 2, on the native roots (`/etc/ssl/certs`, what
//! `update-ca-certificates` writes), which answers "does this PC trust the server?".

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT};
use std::time::Duration;

/// The repo `VERSION` is the single source of the version (CLAUDE.md); the program carries it.
pub const VERSION: &str = include_str!("../../../../VERSION");

pub const CLIENT_VERSION_HEADER: &str = "X-Lkup-Client";

/// How long one request may take before it counts as no answer.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(4);

/// `VERSION` without the trailing newline, as the header wants it.
pub fn version() -> &'static str {
    VERSION.trim()
}

fn headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        CLIENT_VERSION_HEADER,
        HeaderValue::from_str(version()).expect("VERSION is ASCII"),
    );
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers
}

fn base() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .default_headers(headers())
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
}

fn builder() -> reqwest::ClientBuilder {
    base().use_rustls_tls().tls_built_in_root_certs(false)
}

/// The system trust store's client (rustls with the native roots): it accepts what the system
/// store accepts, as curl and Python on this PC do, and Firefox and Chrome once their stores have
/// the CA too. Only step 2's check goes through it (`trust::check`); the app's own requests never
/// do (decision 3).
pub fn system_trust() -> reqwest::Result<reqwest::Client> {
    base()
        .use_rustls_tls()
        .tls_built_in_root_certs(true)
        .build()
}

/// The first-run client: no verification at all. Only `/api/health` and `/api/trust/ca.crt` go
/// through it, and only until the CA is pinned.
pub fn unverified() -> reqwest::Result<reqwest::Client> {
    builder().danger_accept_invalid_certs(true).build()
}

/// The client of every other request: the pinned CA is the one root, no system roots. A PEM text
/// without a certificate is refused: reqwest would build a client that trusts nothing.
pub fn pinned(ca_pem: &str) -> Result<reqwest::Client, String> {
    let roots = reqwest::Certificate::from_pem_bundle(ca_pem.as_bytes())
        .map_err(|error| error.to_string())?;
    if roots.is_empty() {
        return Err("no certificate in the pinned PEM".into());
    }
    let mut builder = builder();
    for root in roots {
        builder = builder.add_root_certificate(root);
    }
    builder.build().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_semver_from_the_repo_file() {
        let v = version();
        let parts: Vec<&str> = v.split('.').collect();
        assert_eq!(parts.len(), 3, "VERSION is x.y.z: {v:?}");
        assert!(parts.iter().all(|p| p.parse::<u32>().is_ok()));
        assert!(HeaderValue::from_str(v).is_ok());
    }

    #[test]
    fn a_pin_needs_a_certificate() {
        assert!(pinned("not a certificate").is_err());
        assert!(unverified().is_ok());
        assert!(system_trust().is_ok());
    }

    #[test]
    fn a_pinned_client_builds_from_a_real_ca() {
        assert!(pinned(crate::test_ca::CA_PEM).is_ok());
    }
}
