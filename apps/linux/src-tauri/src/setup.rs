//! The setup assistant's commands (contracts §129, W3): one call that gathers what the eight steps
//! read from the server, the writes of steps 3–8, and the tray's "Set up your plant · N of 8". The
//! state of every step is derived in the window (`src/setup-progress.ts`) from this bundle on every
//! refresh; nothing here is a flag the app remembers except the first task's id (`settings.json`,
//! the Mac's `setupTaskId`). Every call carries the paired session; a token the server refuses is
//! handled like everywhere else (`handle_refusal`: the invite field comes back).

use crate::api::{
    AdminPerson, Api, ApiError, CreatedWorkOrder, InviteResponse, NewPerson, NewWorkOrder,
    PersonPatch, Plant, PlantPatch, ServerReadout, SessionInfo, Snapshot, TargetOutcome, WorkOrder,
};
use crate::{handle_refusal, health, lock, settings};
use serde::Serialize;
use std::future::Future;
use tauri::AppHandle;

/// What one refresh reads, as the window gets it. Before a session exists everything but the
/// remembered task is absent and `paired` is false: the window shows its invite field instead.
#[derive(Debug, Clone, Serialize)]
pub struct SetupBundle {
    pub paired: bool,
    pub session: Option<SessionInfo>,
    pub people: Option<Vec<AdminPerson>>,
    pub plant: Option<Plant>,
    pub work_orders: Option<Vec<WorkOrder>>,
    pub server: Option<ServerReadout>,
    /// `setup_task_id` of `settings.json`: the first task the assistant created.
    pub setup_task_id: Option<String>,
    /// Step 2: this PC's system store (the native roots) accepts the server's certificate; None while the
    /// server does not answer. Known without a session.
    pub trusted_in_os: Option<bool>,
}

impl SetupBundle {
    fn unpaired(setup_task_id: Option<String>, trusted_in_os: Option<bool>) -> Self {
        Self {
            paired: false,
            session: None,
            people: None,
            plant: None,
            work_orders: None,
            server: None,
            setup_task_id,
            trusted_in_os,
        }
    }
}

/// "Set up your plant · 3 of 8", the tray's line until step 8 is done.
pub fn tray_label(done: u32, total: u32) -> String {
    format!("Set up your plant · {done} of {total}")
}

fn remembered_task(app: &AppHandle) -> Option<String> {
    let dir = lock(app).app_dir.clone()?;
    settings::load(&dir).setup_task_id
}

fn own_person_id(app: &AppHandle) -> Result<String, String> {
    lock(app)
        .node
        .as_ref()
        .and_then(|node| node.person_id.clone())
        .ok_or_else(|| "not paired".to_string())
}

/// Runs a call with the paired session's client; a refused token resets the session.
pub(crate) async fn admin<T, F, Fut>(app: &AppHandle, call: F) -> Result<T, String>
where
    F: FnOnce(Api) -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    let api = crate::api(app, true)?;
    call(api).await.map_err(|error| {
        if error.is_unauthorized() {
            handle_refusal(app, &error);
        }
        error.code()
    })
}

/// Everything the eight steps read, in one call: the session (has a password?), the people with
/// their nodes, the plant, the work orders, and the server readout (addresses, backups).
#[tauri::command]
pub async fn setup_facts(app: AppHandle) -> Result<SetupBundle, String> {
    let setup_task_id = remembered_task(&app);
    let trusted_in_os = crate::os_trust(&app).await;
    let paired = {
        let shared = lock(&app);
        shared.pinned_client.is_some() && shared.node.as_ref().is_some_and(|n| n.is_paired())
    };
    if !paired {
        return Ok(SetupBundle::unpaired(setup_task_id, trusted_in_os));
    }
    admin(&app, |api| async move {
        let session = api.session().await?;
        let people = api.people().await?;
        let plant = api.plant().await?;
        let work_orders = api.work_orders().await?;
        let server = api.server().await?;
        Ok(SetupBundle {
            paired: true,
            session: Some(session),
            people: Some(people),
            plant: Some(plant),
            work_orders: Some(work_orders),
            server: Some(server),
            setup_task_id,
            trusted_in_os,
        })
    })
    .await
}

/// Step 3: the administrator's login email and first password. The server refuses to replace a
/// password the caller already has (`own_password`), so the window asks for one only when none is set.
#[tauri::command(rename_all = "snake_case")]
pub async fn save_admin(
    app: AppHandle,
    email: Option<String>,
    password: Option<String>,
) -> Result<(), String> {
    let person_id = own_person_id(&app)?;
    admin(&app, |api| async move {
        if let Some(email) = email {
            let patch = PersonPatch {
                name: None,
                email: Some(email),
            };
            api.update_person(&person_id, &patch).await?;
        }
        if let Some(password) = password {
            api.set_password(&person_id, &password).await?;
        }
        Ok(())
    })
    .await
}

/// Step 4: the organization's and the main site's names and the site's time zone.
#[tauri::command(rename_all = "snake_case")]
pub async fn save_plant(
    app: AppHandle,
    org_name: Option<String>,
    site_id: Option<String>,
    site_name: Option<String>,
    timezone: Option<String>,
) -> Result<Plant, String> {
    let patch = PlantPatch {
        org_name,
        site_id,
        site_name,
        timezone,
        setup_completed_at: None,
    };
    admin(&app, |api| async move { api.update_plant(&patch).await }).await
}

/// Step 5: a manager or a technician, with an email when given.
#[tauri::command(rename_all = "snake_case")]
pub async fn create_person(
    app: AppHandle,
    name: String,
    role: String,
    site_id: Option<String>,
    email: Option<String>,
) -> Result<String, String> {
    let person = NewPerson {
        name,
        role,
        site_id,
        email,
    };
    admin(&app, |api| async move { api.create_person(&person).await }).await
}

/// Step 6: an invite for a person, with the server's own lifetime (24 hours).
#[tauri::command(rename_all = "snake_case")]
pub async fn person_invite(app: AppHandle, person_id: String) -> Result<InviteResponse, String> {
    admin(&app, |api| async move {
        api.create_invite(&person_id, None).await
    })
    .await
}

/// Step 7: the first work order, for the technician; its id is kept so that the step follows it.
#[tauri::command(rename_all = "snake_case")]
pub async fn create_first_task(
    app: AppHandle,
    title: String,
    description: Option<String>,
    assignee_id: String,
    site_id: Option<String>,
) -> Result<CreatedWorkOrder, String> {
    let order = NewWorkOrder {
        title,
        description,
        assignee_id: Some(assignee_id),
        site_id,
        priority: Some("medium".into()),
    };
    let created = admin(
        &app,
        |api| async move { api.create_work_order(&order).await },
    )
    .await?;
    let dir = lock(&app).app_dir.clone();
    if let Some(dir) = dir {
        if let Err(error) = settings::remember_setup_task(&dir, &created.work_order_id) {
            eprintln!(
                "could not save the first task to {}: {error}",
                dir.display()
            );
        }
    }
    Ok(created)
}

/// Step 8: a snapshot of the database now.
#[tauri::command]
pub async fn backup_now(app: AppHandle) -> Result<Snapshot, String> {
    admin(&app, |api| async move { api.snapshot().await }).await
}

/// Step 8 and the Overview: the folder the server copies its backups into, or `None` to stop the
/// copies (`PUT /api/admin/backup/target`). The server checks the folder as the service account and
/// says why it refuses one; the window gets that as `Refused { reason }` and puts it in words.
#[tauri::command]
pub async fn set_backup_target(
    app: AppHandle,
    path: Option<String>,
) -> Result<TargetOutcome, String> {
    admin(&app, |api| async move {
        api.set_backup_target(path.as_deref()).await
    })
    .await
}

/// Step 8, Finish: `org.setup_completed_at = now` (the web's checklist reads the same field).
#[tauri::command]
pub async fn finish_setup(app: AppHandle) -> Result<Plant, String> {
    let patch = PlantPatch {
        setup_completed_at: Some(Some(health::now_ms())),
        ..PlantPatch::default()
    };
    admin(&app, |api| async move { api.update_plant(&patch).await }).await
}

/// "Run the setup again": clears the stamp.
#[tauri::command]
pub async fn reopen_setup(app: AppHandle) -> Result<Plant, String> {
    let patch = PlantPatch {
        setup_completed_at: Some(None),
        ..PlantPatch::default()
    };
    admin(&app, |api| async move { api.update_plant(&patch).await }).await
}

/// The window reports the progress it derived; the tray shows "Set up your plant · N of 8" until
/// step 8 is done and drops the line after it.
#[tauri::command(rename_all = "snake_case")]
pub fn setup_progress(app: AppHandle, done: u32, total: u32, finished: bool) {
    let label = (!finished).then(|| tray_label(done, total));
    let changed = {
        let mut shared = lock(&app);
        if shared.setup_label == label {
            false
        } else {
            shared.setup_label = label.clone();
            true
        }
    };
    if changed {
        crate::refresh_tray_menu(&app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tray_line_counts_the_steps_done() {
        assert_eq!(tray_label(0, 8), "Set up your plant · 0 of 8");
        assert_eq!(tray_label(3, 8), "Set up your plant · 3 of 8");
    }

    #[test]
    fn the_bundle_before_a_session_holds_only_the_remembered_task() {
        let bundle = SetupBundle::unpaired(Some("01WO".into()), Some(false));
        let json = serde_json::to_value(&bundle).unwrap();
        assert_eq!(json["paired"], false);
        assert_eq!(json["setup_task_id"], "01WO");
        // Step 2 needs no session: the OS store's answer is in the unpaired bundle too.
        assert_eq!(json["trusted_in_os"], false);
        let unknown = serde_json::to_value(SetupBundle::unpaired(None, None)).unwrap();
        assert!(unknown["trusted_in_os"].is_null());
        for key in ["session", "people", "plant", "work_orders", "server"] {
            assert!(json[key].is_null(), "{key} should be null");
        }
    }
}
