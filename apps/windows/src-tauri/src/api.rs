//! The server's endpoints the app uses (contracts §129, §18, §16, §31): `POST /api/pair`,
//! `GET /api/session`, `GET /api/admin/server`, the invites, and what the eight setup steps read
//! and write — the plant, people and their passwords, work orders, snapshots. Every call goes
//! through the pinned client (`client.rs`) and carries the bearer token where one exists. The
//! structs mirror the server's JSON field for field, so what the window receives has the same
//! names as the admin API's answers (`src/setup-progress.ts`).

use crate::health::error_chain;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// An error status; `error` is the body's `error`, `reason` its `reason` (contracts §127.4).
    Http {
        status: u16,
        error: Option<String>,
        reason: Option<String>,
    },
    /// Could not connect, timed out, or the TLS handshake failed.
    Transport(String),
    /// A 2xx whose body is not what the contract says.
    Decode(String),
}

impl ApiError {
    pub fn is_unauthorized(&self) -> bool {
        matches!(
            self,
            ApiError::Http {
                status: 401 | 403,
                ..
            }
        )
    }

    /// The refusals after which the server never accepts this node id or key again (the Mac's
    /// `retiresNode`): the app starts a fresh key and node id.
    pub fn retires_node(&self) -> bool {
        matches!(
            self,
            ApiError::Http { error: Some(code), .. }
                if code == "node_revoked" || code == "node_forgotten" || code == "node_key_mismatch"
        )
    }

    /// The error code of an HTTP error, else the kind, for the window.
    pub fn code(&self) -> String {
        match self {
            ApiError::Http {
                status,
                error,
                reason,
            } => {
                let mut text = error.clone().unwrap_or_else(|| format!("http_{status}"));
                if let Some(reason) = reason {
                    text.push_str(": ");
                    text.push_str(reason);
                }
                text
            }
            ApiError::Transport(detail) => format!("transport: {detail}"),
            ApiError::Decode(detail) => format!("bad response: {detail}"),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ErrorBody {
    error: Option<String>,
    reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PairNode<'a> {
    pub node_id: &'a str,
    pub public_key: &'a str,
    pub kind: &'a str,
    pub label: &'a str,
}

#[derive(Debug, Serialize)]
pub struct NodeProof<'a> {
    pub at: u64,
    pub sig: &'a str,
}

#[derive(Debug, Serialize)]
pub struct PairRequest<'a> {
    pub code: &'a str,
    pub node: PairNode<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_proof: Option<NodeProof<'a>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PairResponse {
    pub token: String,
    pub person_id: String,
    pub role: String,
    pub node_id: String,
    pub instance_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub person_id: String,
    pub role: String,
    pub node_id: String,
    /// Whether the person has a password (plan 5.5): step 3 reads it.
    #[serde(default)]
    pub has_password: bool,
}

#[derive(Debug, Serialize)]
struct CreateInviteRequest<'a> {
    person_id: &'a str,
    /// Omitted: the server's own lifetime (24 hours).
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_in_s: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InviteResponse {
    pub code: String,
    pub expires_at: u64,
}

/// `backups` of `GET /api/admin/server` (contracts §31).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Backups {
    #[serde(default)]
    pub last_snapshot_at: Option<u64>,
    #[serde(default)]
    pub next_snapshot_at: Option<u64>,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub last_copy_at: Option<u64>,
    #[serde(default)]
    pub last_copy_error: Option<String>,
}

/// The part of `GET /api/admin/server` the app uses: the addresses the links hand out use, the
/// identity the plant QR carries, and the backups line of step 8.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerReadout {
    pub addresses: Vec<String>,
    pub instance_id: String,
    pub fingerprint: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub snapshot_dir: Option<String>,
    #[serde(default)]
    pub backups: Option<Backups>,
    /// Where the server keeps its data, as the server names it (shown, never read by the app).
    #[serde(default)]
    pub data_dir: Option<String>,
}

// ---- the setup assistant's reads and writes (contracts §18) ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminNode {
    pub node_id: String,
    pub kind: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub last_seen_at: Option<u64>,
    #[serde(default)]
    pub revoked_at: Option<u64>,
    #[serde(default)]
    pub forgotten_at: Option<u64>,
}

/// One row of `GET /api/admin/people`; the flags are all the server says about secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminPerson {
    pub person_id: String,
    pub name: String,
    #[serde(default)]
    pub email: Option<String>,
    /// The highest live role; absent for a person without a membership.
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub site_ids: Vec<String>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_pin: bool,
    #[serde(default)]
    pub nodes: Vec<AdminNode>,
}

#[derive(Debug, Deserialize)]
struct PeopleResponse {
    people: Vec<AdminPerson>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlantOrg {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub setup_completed_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlantSite {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub timezone: String,
    #[serde(default)]
    pub locale: String,
    #[serde(default)]
    pub currency: String,
}

/// `GET /api/admin/plant` and the answer of `PATCH`: the live org and the live sites, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plant {
    pub org: PlantOrg,
    pub sites: Vec<PlantSite>,
}

/// `PATCH /api/admin/plant`: only the given fields change.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct PlantPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    /// None: unchanged; `Some(None)`: clear the stamp ("Run the setup again"); `Some(Some(ms))`: Finish.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_completed_at: Option<Option<u64>>,
}

/// `POST /api/admin/people`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NewPerson {
    pub name: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CreatedPerson {
    person_id: String,
}

/// `PATCH /api/admin/people/:id`: only the given fields change.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct PersonPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

#[derive(Debug, Serialize)]
struct SetPassword<'a> {
    new_password: &'a str,
}

/// One row of `GET /api/admin/work-orders`, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkOrder {
    pub work_order_id: String,
    #[serde(default)]
    pub number: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub priority: String,
    #[serde(default, rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub site_id: String,
    #[serde(default)]
    pub assignee_id: Option<String>,
    #[serde(default)]
    pub created_at: Option<u64>,
    #[serde(default)]
    pub updated_at: Option<u64>,
    #[serde(default)]
    pub closed_at: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct WorkOrdersResponse {
    work_orders: Vec<WorkOrder>,
}

/// `POST /api/admin/work-orders`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NewWorkOrder {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreatedWorkOrder {
    pub work_order_id: String,
    /// `WO-{n}` as the authority numbered it.
    #[serde(default)]
    pub number: Option<String>,
}

/// `POST /api/admin/snapshot`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub file: String,
    #[serde(default)]
    pub seq_high: u64,
    #[serde(default)]
    pub epoch: String,
}

/// `PUT /api/admin/backup/target`: `{ "path": "<folder>" }` starts the automatic copies there,
/// `{ "path": null }` stops them. The key is always sent, a null included.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct BackupTargetRequest<'a> {
    pub path: Option<&'a str>,
}

/// What the server answered to a target change, as the window gets it (`src/backup-folder.ts`):
/// the `backups` status after it, or the server's reason for refusing the folder (`400
/// path_not_writable { reason, detail? }`, contracts §31). Anything else is an `ApiError`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TargetOutcome {
    Saved {
        backups: Backups,
    },
    Refused {
        /// `not_absolute`, `inside_data_dir`, `not_found`, `not_a_directory` or `not_writable`.
        reason: String,
        /// The system's word for a `not_writable` (`EACCES`…), when the server gives one.
        detail: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
struct TargetErrorBody {
    error: Option<String>,
    reason: Option<String>,
    detail: Option<String>,
}

/// The request for a target change. The folder is trimmed, as the server trims it, and a folder
/// that is empty after that is refused here (`400 invalid`) rather than sent: nothing to save.
/// `None` stops the copies.
pub fn backup_target_request(path: Option<&str>) -> Result<BackupTargetRequest<'_>, ApiError> {
    match path.map(str::trim) {
        Some("") => Err(ApiError::Http {
            status: 400,
            error: Some("invalid".into()),
            reason: None,
        }),
        trimmed => Ok(BackupTargetRequest { path: trimmed }),
    }
}

/// The server's answer to `PUT /api/admin/backup/target`, told apart: a 2xx is the new `backups`
/// status, a `400 path_not_writable` is the refusal with its reason, the rest is an `ApiError`.
pub fn target_outcome(status: u16, body: &str) -> Result<TargetOutcome, ApiError> {
    if (200..300).contains(&status) {
        return serde_json::from_str::<Backups>(body)
            .map(|backups| TargetOutcome::Saved { backups })
            .map_err(|error| ApiError::Decode(error.to_string()));
    }
    let parsed = serde_json::from_str::<TargetErrorBody>(body).ok();
    match parsed {
        Some(refusal) if status == 400 && refusal.error.as_deref() == Some("path_not_writable") => {
            Ok(TargetOutcome::Refused {
                reason: refusal.reason.unwrap_or_else(|| "not_writable".into()),
                detail: refusal.detail,
            })
        }
        other => Err(ApiError::Http {
            status,
            error: other.as_ref().and_then(|body| body.error.clone()),
            reason: other.and_then(|body| body.reason),
        }),
    }
}

/// `POST /api/admin/nodes/:node_id/revoke`: the device is cut off for good.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revoked {
    pub node_id: String,
    pub revoked_at: u64,
}

/// Seconds the invite behind "Open web app" lives (`WebSignIn.inviteLifetimeS`).
pub const WEB_SIGN_IN_INVITE_S: u32 = 600;

pub struct Api {
    pub http: reqwest::Client,
    pub base_url: String,
    pub token: Option<String>,
}

impl Api {
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base_url.trim_end_matches('/'))
    }

    fn with_auth(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }

    /// The response of a request, or the error it answered with.
    async fn checked(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, ApiError> {
        let response = self
            .with_auth(request)
            .send()
            .await
            .map_err(|error| ApiError::Transport(error_chain(&error)))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.json::<ErrorBody>().await.ok();
            return Err(ApiError::Http {
                status: status.as_u16(),
                error: body.as_ref().and_then(|b| b.error.clone()),
                reason: body.and_then(|b| b.reason),
            });
        }
        Ok(response)
    }

    async fn send<T: for<'de> Deserialize<'de>>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T, ApiError> {
        self.checked(request)
            .await?
            .json::<T>()
            .await
            .map_err(|error| ApiError::Decode(error_chain(&error)))
    }

    /// For the answers without a body (`204`).
    async fn send_unit(&self, request: reqwest::RequestBuilder) -> Result<(), ApiError> {
        self.checked(request).await.map(|_| ())
    }

    /// `POST /api/pair`, no token: the session for this node.
    pub async fn pair(&self, request: &PairRequest<'_>) -> Result<PairResponse, ApiError> {
        self.send(self.http.post(self.url("/api/pair")).json(request))
            .await
    }

    /// `GET /api/session`: who the token is; 401/403 when the server refuses it.
    pub async fn session(&self) -> Result<SessionInfo, ApiError> {
        self.send(self.http.get(self.url("/api/session"))).await
    }

    /// `POST /api/admin/invites { person_id, expires_in_s? }` (admin only); without a lifetime the
    /// server's own applies (24 hours).
    pub async fn create_invite(
        &self,
        person_id: &str,
        expires_in_s: Option<u32>,
    ) -> Result<InviteResponse, ApiError> {
        self.send(
            self.http
                .post(self.url("/api/admin/invites"))
                .json(&CreateInviteRequest {
                    person_id,
                    expires_in_s,
                }),
        )
        .await
    }

    /// `GET /api/admin/server` (admin only).
    pub async fn server(&self) -> Result<ServerReadout, ApiError> {
        self.send(self.http.get(self.url("/api/admin/server")))
            .await
    }

    /// `GET /api/admin/plant`: the org and its sites, oldest first.
    pub async fn plant(&self) -> Result<Plant, ApiError> {
        self.send(self.http.get(self.url("/api/admin/plant"))).await
    }

    /// `PATCH /api/admin/plant`: the plant after the change.
    pub async fn update_plant(&self, patch: &PlantPatch) -> Result<Plant, ApiError> {
        self.send(self.http.patch(self.url("/api/admin/plant")).json(patch))
            .await
    }

    /// `GET /api/admin/people`.
    pub async fn people(&self) -> Result<Vec<AdminPerson>, ApiError> {
        let body: PeopleResponse = self
            .send(self.http.get(self.url("/api/admin/people")))
            .await?;
        Ok(body.people)
    }

    /// `POST /api/admin/people`: the new person's id.
    pub async fn create_person(&self, person: &NewPerson) -> Result<String, ApiError> {
        let body: CreatedPerson = self
            .send(self.http.post(self.url("/api/admin/people")).json(person))
            .await?;
        Ok(body.person_id)
    }

    /// `PATCH /api/admin/people/:id`.
    pub async fn update_person(
        &self,
        person_id: &str,
        patch: &PersonPatch,
    ) -> Result<(), ApiError> {
        self.send_unit(
            self.http
                .patch(self.url(&format!("/api/admin/people/{person_id}")))
                .json(patch),
        )
        .await
    }

    /// `POST /api/admin/people/:id/password`: a first password (the server refuses to replace the
    /// caller's own: `409 own_password`).
    pub async fn set_password(&self, person_id: &str, password: &str) -> Result<(), ApiError> {
        self.send_unit(
            self.http
                .post(self.url(&format!("/api/admin/people/{person_id}/password")))
                .json(&SetPassword {
                    new_password: password,
                }),
        )
        .await
    }

    /// `GET /api/admin/work-orders`, newest first.
    pub async fn work_orders(&self) -> Result<Vec<WorkOrder>, ApiError> {
        let body: WorkOrdersResponse = self
            .send(self.http.get(self.url("/api/admin/work-orders")))
            .await?;
        Ok(body.work_orders)
    }

    /// `POST /api/admin/work-orders`.
    pub async fn create_work_order(
        &self,
        order: &NewWorkOrder,
    ) -> Result<CreatedWorkOrder, ApiError> {
        self.send(
            self.http
                .post(self.url("/api/admin/work-orders"))
                .json(order),
        )
        .await
    }

    /// `POST /api/admin/snapshot`: a copy of the database now.
    pub async fn snapshot(&self) -> Result<Snapshot, ApiError> {
        self.send(self.http.post(self.url("/api/admin/snapshot")))
            .await
    }

    /// `PUT /api/admin/backup/target`: the folder of the automatic copies, or `None` to stop them
    /// (admin only). The server checks the folder itself and says why it refuses one.
    pub async fn set_backup_target(&self, path: Option<&str>) -> Result<TargetOutcome, ApiError> {
        let request = backup_target_request(path)?;
        let response = self
            .with_auth(
                self.http
                    .put(self.url("/api/admin/backup/target"))
                    .json(&request),
            )
            .send()
            .await
            .map_err(|error| ApiError::Transport(error_chain(&error)))?;
        let status = response.status().as_u16();
        let body = response
            .text()
            .await
            .map_err(|error| ApiError::Transport(error_chain(&error)))?;
        target_outcome(status, &body)
    }

    /// `POST /api/admin/nodes/:node_id/revoke`. A node id that is not one is refused here, before
    /// it can become part of a path.
    pub async fn revoke_node(&self, node_id: &str) -> Result<Revoked, ApiError> {
        let path = node_revoke_path(node_id).ok_or_else(|| ApiError::Http {
            status: 400,
            error: Some("invalid".into()),
            reason: None,
        })?;
        self.send(self.http.post(self.url(&path))).await
    }
}

/// `/api/admin/nodes/<id>/revoke`; None unless the id is what the server issues (ULIDs, and the
/// letters, digits, dashes and underscores a client may have chosen), so nothing else reaches the path.
pub fn node_revoke_path(node_id: &str) -> Option<String> {
    let clean = !node_id.is_empty()
        && node_id.len() <= 64
        && node_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    clean.then(|| format!("/api/admin/nodes/{node_id}/revoke"))
}

/// `https://<host>:<port>/sign-in?code=XXXX-XXXX` for the first address the server lists
/// (`WebSignIn.url` in LKUpKit); None when the list is empty.
pub fn web_sign_in_url(addresses: &[String], code: &str) -> Option<String> {
    let base = addresses.first()?.trim().trim_end_matches('/');
    if !(base.starts_with("https://") || base.starts_with("http://")) {
        return None;
    }
    Some(format!("{base}/sign-in?code={code}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refusals_are_told_apart() {
        let revoked = ApiError::Http {
            status: 403,
            error: Some("node_revoked".into()),
            reason: None,
        };
        assert!(revoked.is_unauthorized());
        assert!(revoked.retires_node());
        let unknown = ApiError::Http {
            status: 401,
            error: Some("unauthorized".into()),
            reason: Some("person_removed".into()),
        };
        assert!(unknown.is_unauthorized());
        assert!(!unknown.retires_node());
        assert_eq!(unknown.code(), "unauthorized: person_removed");
        let down = ApiError::Transport("connection refused".into());
        assert!(!down.is_unauthorized());
        assert_eq!(
            ApiError::Http {
                status: 503,
                error: None,
                reason: None
            }
            .code(),
            "http_503"
        );
    }

    #[test]
    fn pair_request_is_the_contract_json() {
        let request = PairRequest {
            code: "ABCD-EFGH",
            node: PairNode {
                node_id: "01M47Q",
                public_key: "pk==",
                kind: "station",
                label: "Windows PC · OMNIBOOK",
            },
            node_proof: Some(NodeProof {
                at: 7,
                sig: "sig==",
            }),
        };
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["code"], "ABCD-EFGH");
        assert_eq!(json["node"]["kind"], "station");
        assert_eq!(json["node"]["label"], "Windows PC · OMNIBOOK");
        assert_eq!(json["node_proof"]["at"], 7);
        let bare = PairRequest {
            node_proof: None,
            ..request
        };
        assert!(serde_json::to_value(&bare)
            .unwrap()
            .get("node_proof")
            .is_none());
    }

    #[test]
    fn responses_read_the_server_json() {
        let pair: PairResponse = serde_json::from_str(
            r#"{"token":"t","person_id":"p","role":"admin","site_ids":["s"],"node_id":"n",
                "instance_id":"i","epoch":"e","fingerprint":"sha256:x","offline_limit_s":259200}"#,
        )
        .unwrap();
        assert_eq!((pair.token.as_str(), pair.role.as_str()), ("t", "admin"));
        let readout: ServerReadout = serde_json::from_str(
            r#"{"version":"0.18.0","instance_id":"i","fingerprint":"sha256:x",
                "addresses":["https://192.168.1.118:8420","https://127.0.0.1:8420"],"san":[]}"#,
        )
        .unwrap();
        assert_eq!(
            web_sign_in_url(&readout.addresses, "ABCD-EFGH").as_deref(),
            Some("https://192.168.1.118:8420/sign-in?code=ABCD-EFGH")
        );
        assert_eq!(web_sign_in_url(&[], "ABCD-EFGH"), None);
        assert_eq!(
            web_sign_in_url(&["https://x:1/".into()], "A").as_deref(),
            Some("https://x:1/sign-in?code=A")
        );
    }

    #[test]
    fn session_and_server_answers_carry_what_the_steps_read() {
        let session: SessionInfo = serde_json::from_str(
            r#"{"person_id":"p","role":"admin","site_ids":[],"site_roles":{},"node_id":"n",
                "epoch":"e","offline_limit_s":1,"has_password":true}"#,
        )
        .unwrap();
        assert!(session.has_password);
        // An older server says nothing about a password: none.
        let old: SessionInfo =
            serde_json::from_str(r#"{"person_id":"p","role":"admin","node_id":"n"}"#).unwrap();
        assert!(!old.has_password);
        let server: ServerReadout = serde_json::from_str(
            r#"{"version":"0.18.0","instance_id":"i","fingerprint":"sha256:x","addresses":[],
                "snapshot_dir":"C:\\ProgramData\\LineKeeper Up\\backups\\snapshots",
                "backups":{"last_snapshot_at":7,"next_snapshot_at":9,"last_snapshot_error":null,
                "target":null,"last_copy_at":null,"last_copy_error":null,"keys_saved_at":null}}"#,
        )
        .unwrap();
        assert_eq!(server.backups.and_then(|b| b.last_snapshot_at), Some(7));
    }

    #[test]
    fn people_plant_and_work_orders_read_the_admin_json() {
        let people: PeopleResponse = serde_json::from_str(
            r#"{"people":[{"person_id":"A","name":"Admin","email":null,"role":"admin",
                "site_ids":["S"],"created_at":1,"has_password":false,"has_pin":false,
                "second_factor":"off","nodes":[{"node_id":"N","person_id":"A","kind":"phone",
                "label":null,"created_at":2,"last_seen_at":null,"last_unsynced":null,
                "revoked_at":null,"forgotten_at":null}]},
                {"person_id":"B","name":"Bo","email":"bo@plant.example","role":null,
                "site_ids":[],"created_at":3,"has_password":true,"has_pin":false,"nodes":[]}]}"#,
        )
        .unwrap();
        assert_eq!(people.people.len(), 2);
        assert_eq!(people.people[0].nodes[0].kind, "phone");
        assert_eq!(people.people[1].role, None);
        let plant: Plant = serde_json::from_str(
            r#"{"org":{"id":"O","name":"LineKeeper Up","currency":null,"setup_completed_at":null},
                "sites":[{"id":"S","name":"Main site","code":null,"timezone":"UTC",
                "locale":"en-US","currency":"USD"}]}"#,
        )
        .unwrap();
        assert_eq!(plant.org.setup_completed_at, None);
        assert_eq!(plant.sites[0].timezone, "UTC");
        let orders: WorkOrdersResponse = serde_json::from_str(
            r#"{"work_orders":[{"work_order_id":"W","number":"WO-1","title":"Check in from your phone",
                "description":null,"status":"open","priority":"medium","type":"corrective",
                "site_id":"S","assignee_id":"T","created_at":1,"updated_at":1,"closed_at":null}]}"#,
        )
        .unwrap();
        assert_eq!(orders.work_orders[0].kind, "corrective");
        // What the window gets has the server's own names again (`type`, not `kind`).
        let json = serde_json::to_value(&orders.work_orders[0]).unwrap();
        assert_eq!(json["type"], "corrective");
        assert_eq!(json["number"], "WO-1");
    }

    #[test]
    fn a_revoke_goes_to_the_node_path_and_only_for_a_real_id() {
        assert_eq!(
            node_revoke_path("01M47QHGCYZ84RQ15ANZSVSH8N").as_deref(),
            Some("/api/admin/nodes/01M47QHGCYZ84RQ15ANZSVSH8N/revoke")
        );
        assert_eq!(
            node_revoke_path("phone-1_a").as_deref(),
            Some("/api/admin/nodes/phone-1_a/revoke")
        );
        for bad in [
            "",
            "../x",
            "a/b",
            "a?b",
            "a b",
            "a#b",
            "%2e%2e",
            &"A".repeat(65),
        ] {
            assert_eq!(node_revoke_path(bad), None, "{bad:?}");
        }
        let answer: Revoked =
            serde_json::from_str(r#"{"node_id":"N","revoked_at":1700000000000}"#).unwrap();
        assert_eq!(
            (answer.node_id.as_str(), answer.revoked_at),
            ("N", 1_700_000_000_000)
        );
    }

    #[test]
    fn a_target_change_sends_the_trimmed_folder_or_null() {
        // A UNC path is a normal case and goes through whole, only the edges are trimmed.
        let unc = backup_target_request(Some("  \\\\nas\\backups\\lkup \n")).unwrap();
        assert_eq!(
            serde_json::to_value(&unc).unwrap(),
            serde_json::json!({"path": "\\\\nas\\backups\\lkup"})
        );
        let drive = backup_target_request(Some("E:\\LineKeeper backups")).unwrap();
        assert_eq!(drive.path, Some("E:\\LineKeeper backups"));
        // "Stop automatic copies" sends the key with a null, not an empty body.
        let stop = backup_target_request(None).unwrap();
        assert_eq!(
            serde_json::to_value(&stop).unwrap(),
            serde_json::json!({"path": null})
        );
        // Nothing to save: refused here as the server's own `400 invalid`.
        for empty in ["", "   ", "\t\n"] {
            let refused = backup_target_request(Some(empty)).unwrap_err();
            assert_eq!(refused.code(), "invalid", "{empty:?}");
        }
    }

    #[test]
    fn the_status_after_a_target_change_reaches_the_window() {
        let answer = r#"{"last_snapshot_at":7,"next_snapshot_at":9,"last_snapshot_error":null,
            "target":"\\\\nas\\backups","last_copy_at":null,"last_copy_error":null,
            "keys_saved_at":null}"#;
        let saved = target_outcome(200, answer).unwrap();
        let TargetOutcome::Saved { backups } = &saved else {
            panic!("expected Saved, got {saved:?}");
        };
        assert_eq!(backups.target.as_deref(), Some("\\\\nas\\backups"));
        assert_eq!(backups.last_copy_at, None);
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(json["status"], "saved");
        assert_eq!(json["backups"]["target"], "\\\\nas\\backups");
        // Stopped: the status has no folder any more.
        let stopped = target_outcome(
            200,
            r#"{"target":null,"last_copy_at":5,"last_copy_error":"disk full"}"#,
        )
        .unwrap();
        assert_eq!(
            stopped,
            TargetOutcome::Saved {
                backups: Backups {
                    last_copy_at: Some(5),
                    last_copy_error: Some("disk full".into()),
                    ..Backups::default()
                }
            }
        );
        // A 2xx that is not the status object is a decode error, not a silent success.
        assert!(matches!(
            target_outcome(200, "not json"),
            Err(ApiError::Decode(_))
        ));
    }

    #[test]
    fn every_reason_the_server_gives_comes_back_as_a_refusal() {
        for reason in [
            "not_absolute",
            "inside_data_dir",
            "not_found",
            "not_a_directory",
            "not_writable",
        ] {
            let body = format!(r#"{{"error":"path_not_writable","reason":"{reason}"}}"#);
            assert_eq!(
                target_outcome(400, &body).unwrap(),
                TargetOutcome::Refused {
                    reason: reason.into(),
                    detail: None
                }
            );
        }
        // `not_writable` can carry the system's word for the failure.
        let refused = target_outcome(
            400,
            r#"{"error":"path_not_writable","reason":"not_writable","detail":"EACCES"}"#,
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&refused).unwrap(),
            serde_json::json!({"status": "refused", "reason": "not_writable", "detail": "EACCES"})
        );
        // A refusal without a reason is the general one.
        assert_eq!(
            target_outcome(400, r#"{"error":"path_not_writable"}"#).unwrap(),
            TargetOutcome::Refused {
                reason: "not_writable".into(),
                detail: None
            }
        );
    }

    #[test]
    fn other_answers_to_a_target_change_stay_errors() {
        // `400 invalid` (an empty or oversized path) is not a reason about the folder.
        let invalid = target_outcome(400, r#"{"error":"invalid"}"#).unwrap_err();
        assert_eq!(invalid.code(), "invalid");
        // A path_not_writable under another status, or another error under 400, is not a refusal.
        assert!(
            target_outcome(500, r#"{"error":"path_not_writable","reason":"not_found"}"#).is_err()
        );
        let restoring = target_outcome(503, r#"{"error":"restoring"}"#).unwrap_err();
        assert_eq!(restoring.code(), "restoring");
        // A refused session goes the way of every admin call: the invite field comes back.
        let session = target_outcome(401, r#"{"error":"unauthorized","reason":"person_removed"}"#)
            .unwrap_err();
        assert!(session.is_unauthorized());
        let forbidden = target_outcome(403, r#"{"error":"forbidden"}"#).unwrap_err();
        assert!(forbidden.is_unauthorized());
        // A proxy's page instead of JSON: the status is all there is.
        assert_eq!(
            target_outcome(502, "<html>").unwrap_err().code(),
            "http_502"
        );
    }

    #[test]
    fn writes_send_only_the_given_fields() {
        let patch = PlantPatch {
            org_name: Some("Acme".into()),
            site_id: Some("S".into()),
            ..PlantPatch::default()
        };
        assert_eq!(
            serde_json::to_value(&patch).unwrap(),
            serde_json::json!({"org_name": "Acme", "site_id": "S"})
        );
        // Finish writes the stamp, "Run the setup again" writes null, nothing else leaves the key out.
        let finish = PlantPatch {
            setup_completed_at: Some(Some(1_700_000_000_000)),
            ..PlantPatch::default()
        };
        assert_eq!(
            serde_json::to_value(&finish).unwrap(),
            serde_json::json!({"setup_completed_at": 1_700_000_000_000u64})
        );
        let reopen = PlantPatch {
            setup_completed_at: Some(None),
            ..PlantPatch::default()
        };
        assert_eq!(
            serde_json::to_value(&reopen).unwrap(),
            serde_json::json!({"setup_completed_at": null})
        );
        assert_eq!(
            serde_json::to_value(PlantPatch::default()).unwrap(),
            serde_json::json!({})
        );
        let person = NewPerson {
            name: "Max".into(),
            role: "manager".into(),
            site_id: Some("S".into()),
            email: None,
        };
        assert_eq!(
            serde_json::to_value(&person).unwrap(),
            serde_json::json!({"name": "Max", "role": "manager", "site_id": "S"})
        );
        let order = NewWorkOrder {
            title: "Check in from your phone".into(),
            description: None,
            assignee_id: Some("T".into()),
            site_id: Some("S".into()),
            priority: Some("medium".into()),
        };
        assert_eq!(
            serde_json::to_value(&order).unwrap(),
            serde_json::json!({"title": "Check in from your phone", "assignee_id": "T",
                               "site_id": "S", "priority": "medium"})
        );
        assert_eq!(
            serde_json::to_value(CreateInviteRequest {
                person_id: "T",
                expires_in_s: None
            })
            .unwrap(),
            serde_json::json!({"person_id": "T"})
        );
        assert_eq!(
            serde_json::to_value(SetPassword {
                new_password: "correct horse"
            })
            .unwrap(),
            serde_json::json!({"new_password": "correct horse"})
        );
    }
}
