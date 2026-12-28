//! The People tab's commands (contracts §129, the Mac app's PeopleView): the list of people with
//! their devices, and cutting a device off. Adding a person and issuing an invite are the setup
//! assistant's own commands (`create_person`, `person_invite`, `setup.rs`) and are reused as they
//! are. Every call carries the paired session; a token the server refuses is handled like
//! everywhere else (`setup::admin`: the invite field comes back).

use crate::api::{AdminPerson, Revoked};
use crate::lock;
use crate::setup::admin;
use tauri::AppHandle;

/// Whether `target` is the node this assistant itself runs as: revoking it would cut the
/// assistant off from the server.
pub fn is_own_node(own: Option<&str>, target: &str) -> bool {
    own == Some(target)
}

/// `GET /api/admin/people`: everyone with a live role, each with the devices bound to them.
#[tauri::command]
pub async fn list_people(app: AppHandle) -> Result<Vec<AdminPerson>, String> {
    admin(&app, |api| async move { api.people().await }).await
}

/// "Revoke" on a device: the server never accepts that node again. Refused for this PC's own
/// node (the window does not offer it either).
#[tauri::command(rename_all = "snake_case")]
pub async fn revoke_node(app: AppHandle, node_id: String) -> Result<Revoked, String> {
    let own = lock(&app).node.as_ref().map(|node| node.node_id.clone());
    if is_own_node(own.as_deref(), &node_id) {
        return Err("own_node".into());
    }
    admin(&app, |api| async move { api.revoke_node(&node_id).await }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_pcs_own_node_is_never_revoked() {
        assert!(is_own_node(Some("01OWN"), "01OWN"));
        assert!(!is_own_node(Some("01OWN"), "01OTHER"));
        assert!(!is_own_node(None, "01OTHER"));
    }
}
