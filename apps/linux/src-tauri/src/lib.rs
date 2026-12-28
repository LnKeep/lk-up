//! LineKeeper Up Assistant for Linux (contracts §197; the Windows one of §129 with Linux seams): a tray lamp from `GET /api/health`, a window
//! with the setup assistant's eight steps, the lamp's words, the trust state and the session. The
//! systemd service is the only thing that runs the server (decision 4); the app never embeds or
//! starts one, it reads the service's state (`service.rs`) and asks polkit, with one prompt, to
//! start or stop it and to read its journal (`elevate.rs`). The app's trust is its own pin of the plant CA (decision 3, `pin.rs`),
//! taken on the first run and verified on every request after it (`client.rs`); whether the
//! browsers on this PC trust the server is a separate question (`trust.rs`, step 2). The app is a
//! node of kind `station`, paired with an invite (`--invite` on the command line, one typed in, or the
//! first invite read from the service's data directory with one polkit prompt),
//! its key and token in a 0600 file of this account (`store.rs`). The steps read and write the admin API through
//! `setup.rs`. The server's port, the autostart switch and the window's language are the window's
//! own settings (`settings.rs`, `autostart.rs`). A server that was reinstalled with fresh data is
//! forgotten only on request ("Forget this server…") or when the app is started with `--invite`
//! (`forget.rs`); the pin never moves by itself.

mod api;
mod args;
mod autostart;
mod client;
mod elevate;
mod forget;
mod health;
mod node;
mod people;
mod pin;
mod service;
mod settings;
mod setup;
mod store;
#[cfg(test)]
mod test_ca;
mod tray;
mod trust;

use api::{Api, ApiError};
use health::{HealthState, Lamp, Probe};
use pin::TrustPin;
use serde::Serialize;
use service::ServiceState;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use store::StationNode;
use tauri::image::Image;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent, Wry};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Notify;

/// The webview's events: every change of the lamp, every change of the session, the service's
/// state, and what the tray menu asked the window to do (`src/App.tsx`).
const HEALTH_EVENT: &str = "health";
const SESSION_EVENT: &str = "session";
const SERVICE_EVENT: &str = "service";
const ACTION_EVENT: &str = "action";
/// The app forgot the old server by itself (launched with `--invite`); the window says so once.
const FORGOT_EVENT: &str = "server_forgotten";
const TRAY_ID: &str = "lamp";
const MENU_SETUP: &str = "setup";
const MENU_OPEN: &str = "open";
const MENU_WEB: &str = "web";
const MENU_QR: &str = "qr";
const MENU_PEOPLE: &str = "people";
const MENU_SETTINGS: &str = "settings";
const MENU_BACKUP: &str = "backup";
const MENU_STOP: &str = "stop";
const MENU_SERVER: &str = "server";
const MENU_QUIT: &str = "quit";

/// How often a paired session is re-checked with `GET /api/session`.
const SESSION_RECHECK: Duration = Duration::from_secs(30);

/// Where new versions are published (the Updates tab): the site's download section. The source repository's
/// releases page is private and answers 404 to a plant.
const RELEASES_URL: &str = "https://lnkeep.tech/up#download";

/// How long step 2's answer from the OS trust store is reused: the window asks every two seconds.
const OS_TRUST_TTL: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    /// No pin or no server yet: nothing to pair with.
    Waiting,
    /// No session: the window shows the invite field.
    NeedsInvite,
    Pairing,
    Paired,
}

/// The session as the window sees it (`src/session.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct SessionState {
    phase: Phase,
    person_id: Option<String>,
    role: Option<String>,
    node_id: Option<String>,
    /// "Linux PC · <hostname>", what the server shows for this node.
    label: String,
    /// Why the last pairing failed, for the window; None otherwise.
    error: Option<String>,
    /// The server's refusal of the stored token (`node_revoked`, `unauthorized`…), None otherwise.
    refused: Option<String>,
}

impl SessionState {
    fn waiting() -> Self {
        Self {
            phase: Phase::Waiting,
            person_id: None,
            role: None,
            node_id: None,
            label: node::label(),
            error: None,
            refused: None,
        }
    }
}

/// What the shell knows, shared between the poll, the tray and the commands.
struct Shared {
    state: Option<HealthState>,
    /// The pinned CA and the instance id it came from (`~/.config/linekeeper-up/trust.json`).
    pin: Option<TrustPin>,
    /// The client built from the pin, None until a pin exists.
    pinned_client: Option<reqwest::Client>,
    /// Where the pin and the station file are kept; None when `$HOME` is unset.
    app_dir: Option<PathBuf>,
    node: Option<StationNode>,
    session: SessionState,
    /// `--invite` from the launch, consumed by the first pairing attempt.
    launch_invite: Option<String>,
    /// The invite may still make the app forget a changed server by itself: true when it arrives,
    /// false after it has done so once, so that a server that stays red cannot make it forget again
    /// and again.
    invite_may_forget: bool,
    session_checked_at: Option<Instant>,
    /// The tray's "Set up your plant · N of 8" line while step 8 is open (`setup::setup_progress`).
    setup_label: Option<String>,
    /// The tray's "Server: …" line, which follows the lamp.
    server_line: &'static str,
    /// The service's port (`settings.json`, 8420 by default); every address is built from it.
    port: u16,
    /// Step 2's last answer from the OS trust store, for `OS_TRUST_TTL`: when, for which address.
    os_trust: Option<(Instant, String, bool)>,
    /// Wakes the poll at once: a new port, a started service, a new invite.
    wake: Arc<Notify>,
    /// An elevated program (one polkit prompt) is running: a second one waits for it.
    elevating: bool,
    /// Counts the times the old server was forgotten: a probe that was out meanwhile is about the
    /// server that is gone, and its answer is dropped (`poll_forever`).
    epoch: u64,
    /// The app forgot the old server by itself and the window has not said so yet.
    new_server_notice: bool,
}

type AppState = Mutex<Shared>;

fn lock(app: &AppHandle) -> std::sync::MutexGuard<'_, Shared> {
    app.state::<AppState>()
        .inner()
        .lock()
        .expect("state poisoned")
}

#[tauri::command]
fn health_state(state: State<'_, AppState>) -> HealthState {
    let shared = state.lock().expect("state poisoned");
    shared.state.clone().unwrap_or_else(HealthState::checking)
}

#[tauri::command]
fn session_state(state: State<'_, AppState>) -> SessionState {
    state.lock().expect("state poisoned").session.clone()
}

/// `https://127.0.0.1:<port>`, the port from the settings.
fn base_url(app: &AppHandle) -> String {
    health::base_url_for(lock(app).port)
}

/// Remembers step 2's answer for `OS_TRUST_TTL`; a "no answer" is not worth remembering.
fn set_os_trust(app: &AppHandle, base: &str, trusted: Option<bool>) {
    lock(app).os_trust = trusted.map(|value| (Instant::now(), base.to_string(), value));
}

/// Step 2: does this PC's system store accept the server? Asked through the native roots, at most every
/// `OS_TRUST_TTL`; None while the server does not answer.
async fn os_trust(app: &AppHandle) -> Option<bool> {
    let base = base_url(app);
    if let Some((at, for_base, value)) = &lock(app).os_trust {
        if for_base == &base && at.elapsed() < OS_TRUST_TTL {
            return Some(*value);
        }
    }
    let trusted = trust::check(&base).await;
    set_os_trust(app, &base, trusted);
    trusted
}

/// The pinned client and the stored token, for a request on behalf of the session.
fn api(app: &AppHandle, with_token: bool) -> Result<Api, String> {
    let shared = lock(app);
    let http = shared
        .pinned_client
        .clone()
        .ok_or_else(|| "the server's CA is not pinned yet".to_string())?;
    let token = if with_token {
        shared.node.as_ref().and_then(|n| n.token.clone())
    } else {
        None
    };
    if with_token && token.is_none() {
        return Err("not paired".into());
    }
    Ok(Api {
        http,
        base_url: health::base_url_for(shared.port),
        token,
    })
}

fn set_session(app: &AppHandle, update: impl FnOnce(&mut SessionState)) {
    let session = {
        let mut shared = lock(app);
        update(&mut shared.session);
        shared.session.clone()
    };
    let _ = app.emit(SESSION_EVENT, &session);
}

fn save_node(app: &AppHandle, node: &StationNode) {
    let mut shared = lock(app);
    if let Some(dir) = &shared.app_dir {
        if let Err(error) = store::save(dir, node) {
            eprintln!(
                "could not save the station node to {}: {error}",
                dir.display()
            );
        }
    }
    shared.node = Some(node.clone());
}

/// The server refused the token: a revoked or forgotten node gets a fresh key and id (the server
/// never accepts the old ones again); an unknown token (a restored or re-created server) keeps
/// the key. Either way the window shows the invite field.
fn handle_refusal(app: &AppHandle, error: &ApiError) {
    let current = lock(app).node.clone().unwrap_or_else(node::generate);
    let next = if error.retires_node() {
        node::generate()
    } else {
        current.unpaired()
    };
    save_node(app, &next);
    let code = error.code();
    set_session(app, |s| {
        s.phase = Phase::NeedsInvite;
        s.person_id = None;
        s.role = None;
        s.node_id = Some(next.node_id.clone());
        s.refused = Some(code);
    });
}

/// `POST /api/pair` as a `station` with the given invite; the node's token and person are stored.
async fn pair_with(app: &AppHandle, code: &str) -> Result<SessionState, String> {
    let api = api(app, false)?;
    let node = lock(app).node.clone().unwrap_or_else(node::generate);
    let public_key = node::public_key_b64(&node).ok_or("the node key is damaged")?;
    let label = node::label();
    let proof = node::proof(&node, health::now_ms());
    set_session(app, |s| {
        s.phase = Phase::Pairing;
        s.error = None;
        s.node_id = Some(node.node_id.clone());
    });
    let request = api::PairRequest {
        code,
        node: api::PairNode {
            node_id: &node.node_id,
            public_key: &public_key,
            kind: node::NODE_KIND,
            label: &label,
        },
        node_proof: proof
            .as_ref()
            .map(|(at, sig)| api::NodeProof { at: *at, sig }),
    };
    match api.pair(&request).await {
        Ok(response) => {
            let paired = StationNode {
                token: Some(response.token),
                person_id: Some(response.person_id.clone()),
                paired_at: Some(health::now_ms()),
                ..node
            };
            save_node(app, &paired);
            {
                lock(app).session_checked_at = Some(Instant::now());
            }
            set_session(app, |s| {
                s.phase = Phase::Paired;
                s.person_id = Some(response.person_id);
                s.role = Some(response.role);
                s.node_id = Some(response.node_id);
                s.error = None;
                s.refused = None;
            });
        }
        Err(error) => {
            let code = error.code();
            set_session(app, |s| {
                s.phase = Phase::NeedsInvite;
                s.error = Some(code);
            });
        }
    }
    Ok(lock(app).session.clone())
}

#[tauri::command]
async fn pair(app: AppHandle, code: String) -> Result<SessionState, String> {
    let code = args::normalize_invite_code(&code).ok_or("invite_malformed")?;
    pair_with(&app, &code).await
}

/// "Open web app" without a session: the plain web app on this PC, no sign-in (what the Mac does
/// when it is not connected as an administrator). Returns the URL.
#[tauri::command]
fn open_web_plain(app: AppHandle) -> Result<String, String> {
    let url = format!("{}/", base_url(&app));
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|error| error.to_string())?;
    Ok(url)
}

/// Step 2 and the Overview's trust warning: does the system store accept the server? None while
/// the server does not answer; reused for a few seconds (`os_trust`).
#[tauri::command]
async fn os_trust_state(app: AppHandle) -> Option<bool> {
    os_trust(&app).await
}

/// The admin readout of the server (addresses, backups, data folder), for the Overview.
#[tauri::command]
async fn server_info(app: AppHandle) -> Result<api::ServerReadout, String> {
    setup::admin(&app, |api| async move { api.server().await }).await
}

/// "Open web app (signed in)": a ten-minute invite for the paired admin, opened as `/sign-in?code=`
/// on the first address the server lists; the page pairs the browser by itself. Returns the URL.
#[tauri::command]
async fn open_web_app(app: AppHandle) -> Result<String, String> {
    let api = api(&app, true)?;
    let person_id = lock(&app)
        .node
        .as_ref()
        .and_then(|n| n.person_id.clone())
        .ok_or("not paired")?;
    let invite = match api
        .create_invite(&person_id, Some(api::WEB_SIGN_IN_INVITE_S))
        .await
    {
        Ok(invite) => invite,
        Err(error) => {
            if error.is_unauthorized() {
                handle_refusal(&app, &error);
            }
            return Err(error.code());
        }
    };
    let readout = api.server().await.map_err(|e| e.code())?;
    let url = api::web_sign_in_url(&readout.addresses, &invite.code)
        .ok_or("the server lists no address")?;
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|error| error.to_string())?;
    Ok(url)
}

/// What the plant QR encodes (`src/plant-qr.ts` writes the `lkup://connect?…` text).
#[derive(Debug, Clone, Serialize)]
struct PlantQr {
    url: String,
    fingerprint: String,
    instance_id: String,
}

#[tauri::command]
async fn plant_qr(app: AppHandle) -> Result<PlantQr, String> {
    let api = api(&app, true)?;
    let readout = match api.server().await {
        Ok(readout) => readout,
        Err(error) => {
            if error.is_unauthorized() {
                handle_refusal(&app, &error);
            }
            return Err(error.code());
        }
    };
    let url = readout
        .addresses
        .first()
        .cloned()
        .ok_or("the server lists no address")?;
    Ok(PlantQr {
        url: url.trim_end_matches('/').to_string(),
        fingerprint: readout.fingerprint,
        instance_id: readout.instance_id,
    })
}

/// Keeps the session in step with the server while the lamp is green: a stored token is checked
/// every `SESSION_RECHECK`; without one, the launch invite is tried once, else the field shows.
async fn ensure_paired(app: &AppHandle) {
    let (node, invite, due) = {
        let mut shared = lock(app);
        if shared.pinned_client.is_none() {
            return;
        }
        let node = match &shared.node {
            Some(node) => node.clone(),
            None => {
                let fresh = node::generate();
                shared.node = Some(fresh.clone());
                fresh
            }
        };
        let due = shared
            .session_checked_at
            .is_none_or(|at| at.elapsed() >= SESSION_RECHECK);
        (node, shared.launch_invite.take(), due)
    };
    if node.is_paired() {
        if !due {
            return;
        }
        let Ok(api) = api(app, true) else { return };
        match api.session().await {
            Ok(info) => {
                lock(app).session_checked_at = Some(Instant::now());
                set_session(app, |s| {
                    s.phase = Phase::Paired;
                    s.person_id = Some(info.person_id);
                    s.role = Some(info.role);
                    s.node_id = Some(info.node_id);
                    s.refused = None;
                });
            }
            Err(error) if error.is_unauthorized() => handle_refusal(app, &error),
            Err(_) => {}
        }
        return;
    }
    if let Some(code) = invite {
        let _ = pair_with(app, &code).await;
        return;
    }
    let node_id = node.node_id.clone();
    set_session(app, |s| {
        if s.phase != Phase::Pairing {
            s.phase = Phase::NeedsInvite;
            s.node_id = Some(node_id);
        }
    });
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        // Muffin and other window managers with focus-stealing prevention ignore `set_focus` when
        // another application is focused, and the window would stay behind it. Toggling
        // always-on-top raises it regardless; the focus request then goes in as before.
        let _ = window.set_always_on_top(true);
        let _ = window.set_always_on_top(false);
        let _ = window.set_focus();
    }
}

fn tooltip(state: &HealthState) -> String {
    let server = match state.reason {
        health::Reason::Checking => "checking the server".to_string(),
        health::Reason::Ok => format!(
            "server running ({})",
            state.version.as_deref().unwrap_or("?")
        ),
        health::Reason::Unreachable => "server not answering".to_string(),
        health::Reason::Tls => "server certificate not signed by the pinned CA".to_string(),
        health::Reason::InstanceChanged => "a different server instance".to_string(),
        health::Reason::BadResponse => "unexpected answer from the server".to_string(),
        health::Reason::PinMismatch => "the server's CA does not match its fingerprint".to_string(),
        health::Reason::FingerprintChanged => "the server's CA fingerprint changed".to_string(),
    };
    format!("LineKeeper Up · {server}")
}

/// Applies a new lamp state: the tray icon and tooltip, the shared state, the webview event.
fn apply(app: &AppHandle, next: HealthState) {
    let changed = {
        let mut shared = lock(app);
        let changed = match &shared.state {
            Some(current) => current.lamp != next.lamp || current.reason != next.reason,
            None => true,
        };
        shared.state = Some(next.clone());
        changed
    };
    if changed {
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let image = Image::new_owned(tray::lamp_rgba(next.lamp), tray::SIZE, tray::SIZE);
            let _ = tray.set_icon(Some(image));
            let _ = tray.set_tooltip(Some(tooltip(&next)));
        }
    }
    // The menu's "Server: …" line follows the lamp; the menu is rebuilt only when the words change.
    let line = tray::server_line(&next);
    let line_changed = std::mem::replace(&mut lock(app).server_line, line) != line;
    if line_changed {
        refresh_tray_menu(app);
    }
    let _ = app.emit(HEALTH_EVENT, &next);
}

fn failure(reason: health::Reason, lamp: Lamp, detail: String) -> HealthState {
    let mut state = HealthState::checking();
    state.checked_at = Some(health::now_ms());
    state.lamp = lamp;
    state.reason = reason;
    state.detail = Some(detail);
    state
}

/// The first run (no pin yet): `/api/health` and `/api/trust/ca.crt` through the unverified client;
/// the CA is pinned when its fingerprint is the one the health answer names (`pin::decide`), and
/// the pinned client is built from it and kept in the shared state.
async fn first_run(unverified: &reqwest::Client, app: &AppHandle, base: &str) -> HealthState {
    let now = health::now_ms();
    let probe = health::probe(unverified, base).await;
    let Probe::Answered(body) = probe else {
        return health::lamp_for(&probe, None, None, now);
    };
    let ca = health::fetch_ca(unverified, base).await;
    let fingerprint = ca.clone().and_then(|pem| pin::spki_fingerprint(&pem));
    let mut state = health::lamp_for_first_run(&body, fingerprint, now);
    if state.lamp != Lamp::Green {
        return state;
    }
    let Ok(ca_pem) = ca else {
        return state;
    };
    let pinned = match client::pinned(&ca_pem) {
        Ok(client) => client,
        Err(error) => {
            return failure(
                health::Reason::BadResponse,
                Lamp::Grey,
                format!("pinned CA rejected: {error}"),
            )
        }
    };
    let pin = TrustPin {
        fingerprint: body.fingerprint.clone(),
        ca_pem,
        instance_id: body.instance_id.clone(),
        pinned_at: now,
    };
    {
        let mut shared = lock(app);
        if let Some(dir) = &shared.app_dir {
            if let Err(error) = pin::save(dir, &pin) {
                eprintln!("could not save the CA pin to {}: {error}", dir.display());
            }
        }
        shared.pin = Some(pin);
        shared.pinned_client = Some(pinned);
    }
    state.pinned = Some(body.fingerprint);
    state
}

async fn poll_forever(app: AppHandle) {
    let unverified = match client::unverified() {
        Ok(client) => client,
        Err(error) => {
            apply(
                &app,
                failure(
                    health::Reason::BadResponse,
                    Lamp::Grey,
                    format!("HTTP client: {}", health::error_chain(&error)),
                ),
            );
            return;
        }
    };
    let wake = lock(&app).wake.clone();
    loop {
        let (pin, pinned_client, base, epoch) = {
            let shared = lock(&app);
            (
                shared.pin.clone(),
                shared.pinned_client.clone(),
                health::base_url_for(shared.port),
                shared.epoch,
            )
        };
        let next = match (&pin, &pinned_client) {
            (Some(pin), Some(client)) => {
                let probe = health::probe(client, &base).await;
                health::lamp_for(
                    &probe,
                    Some(&pin.instance_id),
                    Some(&pin.fingerprint),
                    health::now_ms(),
                )
            }
            (Some(pin), None) => {
                let mut state = failure(
                    health::Reason::BadResponse,
                    Lamp::Red,
                    "the pinned CA in trust.json cannot be read; delete the file to pin again"
                        .into(),
                );
                state.pinned = Some(pin.fingerprint.clone());
                state
            }
            (None, _) => first_run(&unverified, &app, &base).await,
        };
        // The old server was forgotten while the probe was out: the answer is about the server
        // that is gone, so it is dropped and the next probe pins afresh.
        if lock(&app).epoch != epoch {
            continue;
        }
        // The launch (or a second launch) brought an invite and the server is not the one this app
        // was set up with: the person who has just run the installer is the trust anchor, the same
        // trust as a first run. Without an invite, and without a pin to replace, this never happens.
        let has_invite = {
            let shared = lock(&app);
            shared.launch_invite.is_some() && shared.invite_may_forget
        };
        if pin.is_some() && forget::should_forget_for_invite(has_invite, next.reason) {
            match forget_now(&app) {
                Ok(_) => {
                    {
                        let mut shared = lock(&app);
                        shared.invite_may_forget = false;
                        shared.new_server_notice = true;
                    }
                    let _ = app.emit(FORGOT_EVENT, ());
                    continue;
                }
                Err(error) => {
                    // Not forgotten: the person sees the red lamp and its button. The invite is
                    // dropped so that the next probe does not try again every few seconds.
                    eprintln!("could not forget the old server: {error}");
                    lock(&app).launch_invite = None;
                }
            }
        }
        let green = next.lamp == Lamp::Green;
        apply(&app, next);
        let service = current_service().await;
        let _ = app.emit(SERVICE_EVENT, service);
        if green {
            ensure_paired(&app).await;
        }
        // A new port, a started service or a new invite cuts the wait short.
        let _ = tokio::time::timeout(health::POLL_INTERVAL, wake.notified()).await;
    }
}

/// What `forget_server` hands back: the state the window shows right after the old server is gone.
#[derive(Debug, Clone, Serialize)]
struct ForgetReport {
    session: SessionState,
    health: HealthState,
}

/// Forgets the server this app was set up with (contracts §134, §199): the pin and the pairing are
/// deleted from the app's folder (`forget::forget_files`; the port and the autostart switch stay),
/// the pin, the pinned client, the node, the session and the lamp are reset in memory, and the poll
/// is woken so that the next check pins afresh, exactly as on a first run. The caller has decided
/// that this is wanted; nothing is changed when the files cannot be deleted.
fn forget_now(app: &AppHandle) -> Result<ForgetReport, String> {
    let dir = lock(app).app_dir.clone();
    if let Some(dir) = &dir {
        forget::forget_files(dir).map_err(|error| format!("forget_failed: {error}"))?;
    }
    {
        let mut shared = lock(app);
        shared.pin = None;
        shared.pinned_client = None;
        shared.node = None;
        shared.session = SessionState::waiting();
        shared.session_checked_at = None;
        shared.os_trust = None;
        shared.setup_label = None;
        shared.state = None;
        shared.epoch += 1;
    }
    let health = HealthState::checking();
    // The "Set up your plant" line belonged to the old pairing.
    refresh_tray_menu(app);
    apply(app, health.clone());
    let session = lock(app).session.clone();
    let _ = app.emit(SESSION_EVENT, &session);
    lock(app).wake.notify_one();
    Ok(ForgetReport { session, health })
}

/// "Forget this server…" (the window asked after its own confirmation): only while the lamp says the
/// server is not the one this app was set up with.
#[tauri::command]
fn forget_server(app: AppHandle) -> Result<ForgetReport, String> {
    let reason = lock(&app).state.as_ref().map(|state| state.reason);
    if !reason.is_some_and(forget::server_changed) {
        return Err("not_applicable".into());
    }
    forget_now(&app)
}

/// The window asks once at start-up, and again when `server_forgotten` arrives: whether the app
/// forgot the old server by itself and the window has still to say so. True only once.
#[tauri::command]
fn take_new_server_notice(state: State<'_, AppState>) -> bool {
    std::mem::take(&mut state.lock().expect("state poisoned").new_server_notice)
}

/// The service's state from the control manager (a blocking call, so off the async threads).
async fn current_service() -> ServiceState {
    tauri::async_runtime::spawn_blocking(service::query)
        .await
        .unwrap_or(ServiceState::Unknown)
}

#[tauri::command]
async fn service_state() -> ServiceState {
    current_service().await
}

/// Seconds since the computer started, asked once by the window at start-up: a stopped service in
/// the first minutes after boot is explained differently (`src/os-trust.ts`, contracts §134, §199).
#[tauri::command]
fn uptime_seconds() -> u64 {
    service::uptime_seconds()
}

/// Runs one elevated program at a time: a second request while the first's polkit prompt is open is
/// refused rather than queued behind it.
fn begin_elevation(app: &AppHandle) -> Result<(), String> {
    let mut shared = lock(app);
    if shared.elevating {
        return Err("busy".into());
    }
    shared.elevating = true;
    Ok(())
}

fn end_elevation(app: &AppHandle) {
    lock(app).elevating = false;
}

/// "Start the service": `systemctl start lkup` through pkexec, one prompt. The state after it is read back
/// and the poll woken, so the lamp follows without waiting for its next turn.
#[tauri::command]
async fn start_service(app: AppHandle) -> Result<service::StartReport, String> {
    begin_elevation(&app)?;
    let started = tauri::async_runtime::spawn_blocking(service::start).await;
    end_elevation(&app);
    let (outcome, exit_code) = started.map_err(|error| error.to_string())?;
    let state = current_service().await;
    let _ = app.emit(SERVICE_EVENT, state);
    lock(&app).wake.notify_one();
    Ok(service::StartReport {
        outcome,
        exit_code,
        service: state,
    })
}

/// "Stop the service" (the Mac's "Stop server"): `systemctl stop lkup` through pkexec, one prompt. The
/// state after it is read back and the poll woken, so the lamp turns grey without waiting.
#[tauri::command]
async fn stop_service(app: AppHandle) -> Result<service::StopReport, String> {
    begin_elevation(&app)?;
    let stopped = tauri::async_runtime::spawn_blocking(service::stop).await;
    end_elevation(&app);
    let (outcome, exit_code) = stopped.map_err(|error| error.to_string())?;
    let state = current_service().await;
    let _ = app.emit(SERVICE_EVENT, state);
    lock(&app).wake.notify_one();
    Ok(service::StopReport {
        outcome,
        exit_code,
        service: state,
    })
}

/// The service's log (the Mac's "Logs"): the unit's last lines of the journal, as this account
/// (`elevated: false`, no prompt; empty when the account may not read the system journal) or through
/// pkexec (`elevated: true`, one prompt).
#[tauri::command]
async fn service_log(app: AppHandle, elevated: bool) -> Result<service::LogReport, String> {
    if elevated {
        begin_elevation(&app)?;
    }
    let report = tauri::async_runtime::spawn_blocking(move || service::log(elevated)).await;
    if elevated {
        end_elevation(&app);
    }
    report.map_err(|error| error.to_string())
}

/// "Open the download page" on the Updates tab.
#[tauri::command]
fn open_releases(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(RELEASES_URL, None::<&str>)
        .map_err(|error| error.to_string())
}

/// "Trust in this PC's browsers": the pinned CA into the system store, the Firefox policy and Chrome's database (`trust.rs`).
#[tauri::command]
async fn trust_in_os(app: AppHandle) -> Result<trust::TrustReport, String> {
    begin_elevation(&app)?;
    let report = trust::run(&app).await;
    end_elevation(&app);
    Ok(report)
}

/// "Read the first invite": `cat /var/lib/lkup/first-invite.txt` through pkexec (the file is the
/// service user's, nobody else's), then the pairing with it — what the Windows installer's Finish
/// page hands the Assistant with `--invite` (contracts §197). One prompt; `declined`, `no_invite`,
/// `timed_out`, `failed: <code>` or the pairing's own error otherwise.
#[tauri::command]
async fn pair_with_first_invite(app: AppHandle) -> Result<SessionState, String> {
    begin_elevation(&app)?;
    let read = tauri::async_runtime::spawn_blocking(|| {
        elevate::run_for_output(
            &elevate::tool_path("cat"),
            &[trust::FIRST_INVITE_PATH],
            Duration::from_secs(90),
        )
    })
    .await;
    end_elevation(&app);
    let read = read.map_err(|error| error.to_string())?;
    match read.result {
        elevate::Elevated::Exited(0) => {}
        elevate::Elevated::Exited(_) => return Err("no_invite".into()),
        elevate::Elevated::Declined => return Err("declined".into()),
        elevate::Elevated::NotAuthorized => return Err("not_authorized".into()),
        elevate::Elevated::TimedOut => return Err("timed_out".into()),
        elevate::Elevated::LaunchFailed(code) => return Err(format!("failed: {code}")),
    }
    let code = args::normalize_invite_code(&read.stdout).ok_or("no_invite")?;
    pair_with(&app, &code).await
}

fn prefs(app: &AppHandle) -> autostart::AppPrefs {
    let (port, dir) = {
        let shared = lock(app);
        (shared.port, shared.app_dir.clone())
    };
    let language = dir.and_then(|dir| settings::load(&dir).language);
    autostart::prefs(app, port, language)
}

/// The Settings tab's settings: the service's port, the autostart switch and the window's language.
#[tauri::command]
fn app_prefs(app: AppHandle) -> autostart::AppPrefs {
    prefs(&app)
}

/// A new port, applied at once: the pin and the pairing stay, the poll runs again now, and a
/// server with another instance id answers with the red lamp as always.
#[tauri::command]
fn set_port(app: AppHandle, port: u32) -> Result<autostart::AppPrefs, String> {
    let port = settings::valid_port(port).ok_or("port_invalid")?;
    let dir = {
        let mut shared = lock(&app);
        shared.port = port;
        shared.os_trust = None;
        shared.app_dir.clone()
    };
    if let Some(dir) = dir {
        if let Err(error) = settings::remember_port(&dir, port) {
            eprintln!("could not save the port to {}: {error}", dir.display());
        }
    }
    lock(&app).wake.notify_one();
    Ok(prefs(&app))
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<autostart::AppPrefs, String> {
    let dir = lock(&app).app_dir.clone();
    autostart::set(&app, dir.as_deref(), enabled)?;
    Ok(prefs(&app))
}

/// The window's language: `en`, `es`, or None for "same as the desktop" (the Mac's picker). The
/// window switches its catalog at once; the setting is for the next start.
#[tauri::command]
fn set_language(app: AppHandle, language: Option<String>) -> Result<autostart::AppPrefs, String> {
    let language = match language.as_deref() {
        None | Some("") => None,
        Some(code) => Some(settings::valid_language(code).ok_or("language_unknown")?),
    };
    let dir = lock(&app).app_dir.clone().ok_or("no_home")?;
    settings::remember_language(&dir, language).map_err(|error| error.to_string())?;
    Ok(prefs(&app))
}

/// The tray menu (contracts §129, Tray); `setup` is the "Set up your plant · N of 8" line, present
/// until step 8 is done, `server` the inactive "Server: …" line that follows the lamp.
fn tray_menu(app: &AppHandle, setup: Option<&str>, server: &str) -> tauri::Result<Menu<Wry>> {
    let open = MenuItemBuilder::with_id(MENU_OPEN, "Open LineKeeper Up").build(app)?;
    let web = MenuItemBuilder::with_id(MENU_WEB, "Open web app (signed in)").build(app)?;
    let qr = MenuItemBuilder::with_id(MENU_QR, "Plant QR…").build(app)?;
    let people = MenuItemBuilder::with_id(MENU_PEOPLE, "People && invites").build(app)?;
    let backup = MenuItemBuilder::with_id(MENU_BACKUP, "Backup now").build(app)?;
    let stop = MenuItemBuilder::with_id(MENU_STOP, "Stop server…").build(app)?;
    let settings = MenuItemBuilder::with_id(MENU_SETTINGS, "Settings…").build(app)?;
    let status = MenuItemBuilder::with_id(MENU_SERVER, server)
        .enabled(false)
        .build(app)?;
    let quit = MenuItemBuilder::with_id(MENU_QUIT, "Quit").build(app)?;
    let mut menu = MenuBuilder::new(app);
    if let Some(label) = setup {
        let line = MenuItemBuilder::with_id(MENU_SETUP, label).build(app)?;
        menu = menu.item(&line).separator();
    }
    menu.item(&open)
        .item(&web)
        .item(&qr)
        .item(&people)
        .item(&backup)
        .item(&settings)
        .separator()
        .item(&status)
        .item(&stop)
        .separator()
        .item(&quit)
        .build()
}

/// Rebuilds the tray menu from what the shell knows: the setup line the window reported and the
/// server line of the lamp.
fn refresh_tray_menu(app: &AppHandle) {
    let (setup, server) = {
        let shared = lock(app);
        (shared.setup_label.clone(), shared.server_line)
    };
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        match tray_menu(app, setup.as_deref(), server) {
            Ok(menu) => {
                let _ = tray.set_menu(Some(menu));
            }
            Err(error) => eprintln!("could not rebuild the tray menu: {error}"),
        }
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = tray_menu(app, None, tray::server_line(&HealthState::checking()))?;
    let checking = HealthState::checking();
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(Image::new_owned(
            tray::lamp_rgba(checking.lamp),
            tray::SIZE,
            tray::SIZE,
        ))
        .tooltip(tooltip(&checking))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => show_window(app),
            // The window runs the action and shows its outcome or error.
            MENU_WEB | MENU_QR | MENU_SETUP | MENU_BACKUP | MENU_STOP | MENU_PEOPLE
            | MENU_SETTINGS => {
                show_window(app);
                let _ = app.emit(ACTION_EVENT, event.id().as_ref());
            }
            MENU_QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launch = args::parse_args(std::env::args().skip(1));
    let start_in_tray = launch.tray;
    let app_dir = pin::app_dir();
    let invite_may_forget = launch.invite.is_some();
    let pin = app_dir.as_deref().and_then(pin::load);
    let pinned_client = pin.as_ref().and_then(|p| client::pinned(&p.ca_pem).ok());
    let port = app_dir.as_deref().map_or(settings::DEFAULT_PORT, |dir| {
        settings::load(dir).port_or_default()
    });
    let shared = Shared {
        state: None,
        pin,
        pinned_client,
        node: app_dir.as_deref().and_then(store::load),
        app_dir,
        session: SessionState::waiting(),
        launch_invite: launch.invite,
        invite_may_forget,
        session_checked_at: None,
        setup_label: None,
        server_line: tray::server_line(&HealthState::checking()),
        port,
        os_trust: None,
        wake: Arc::new(Notify::new()),
        elevating: false,
        epoch: 0,
        new_server_notice: false,
    };
    tauri::Builder::default()
        // A second launch (the app menu) shows the window of the one that runs
        // and hands it an invite it came with (`--invite`).
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            show_window(app);
            if let Some(code) = args::parse_args(argv.into_iter().skip(1)).invite {
                let wake = {
                    let mut shared = lock(app);
                    shared.launch_invite = Some(code);
                    // The same rule as for the first launch: this invite may make the app forget a changed server.
                    shared.invite_may_forget = true;
                    shared.wake.clone()
                };
                wake.notify_one();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        // The folder chooser of "Choose folder…" (backup copies), opened from the window.
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .arg(args::TRAY_ARG)
                .build(),
        )
        .manage(Mutex::new(shared))
        .invoke_handler(tauri::generate_handler![
            health_state,
            session_state,
            service_state,
            uptime_seconds,
            start_service,
            stop_service,
            service_log,
            open_releases,
            trust_in_os,
            app_prefs,
            set_port,
            set_autostart,
            set_language,
            forget_server,
            take_new_server_notice,
            pair,
            pair_with_first_invite,
            open_web_app,
            open_web_plain,
            os_trust_state,
            server_info,
            plant_qr,
            people::list_people,
            people::revoke_node,
            setup::setup_facts,
            setup::save_admin,
            setup::save_plant,
            setup::create_person,
            setup::person_invite,
            setup::create_first_task,
            setup::backup_now,
            setup::set_backup_target,
            setup::finish_setup,
            setup::reopen_setup,
            setup::setup_progress
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            build_tray(&handle)?;
            let dir = lock(&handle).app_dir.clone();
            autostart::apply_at_startup(&handle, dir.as_deref());
            // The window starts hidden (tauri.conf.json): the autostart entry keeps it so, any
            // other launch shows it.
            if !start_in_tray {
                show_window(&handle);
            }
            tauri::async_runtime::spawn(poll_forever(handle));
            Ok(())
        })
        // Closing the window hides it: the app lives in the tray until "Quit".
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running LineKeeper Up Assistant");
}
