//! Starting with Windows (contracts §129, "Autostart"): `tauri-plugin-autostart` writes the HKCU
//! Run entry; the app drives it from its own commands (no JS package) and keeps the decision in
//! `settings.json` (`autostart`). The first run turns it on. A development build never does: the
//! entry would hold `target\debug\lkup-windows.exe`. The entry starts the app with `--tray`, so
//! signing in to Windows does not open the window.

use crate::args::TRAY_ARG;
use crate::settings;
use auto_launch::{AutoLaunchBuilder, WindowsEnableMode};
use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;

/// What the window reads and writes on the Status tab: the port and the autostart switch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AppPrefs {
    pub port: u16,
    pub default_port: u16,
    /// The HKCU Run entry exists.
    pub autostart: bool,
    /// A development build: the switch is shown, switched off and locked.
    pub autostart_locked: bool,
}

/// A development build (`tauri dev`, `cargo run`) must not register itself.
pub fn locked() -> bool {
    cfg!(debug_assertions)
}

/// What the first run does about autostart: enable it unless a development build, or unless the
/// person switched it off (`Some(false)`). With `Some(true)` it is enabled again, which only
/// rewrites the entry with the exe's current path (a reinstall into another folder).
pub fn startup_wants_enable(locked: bool, saved: Option<bool>) -> bool {
    !locked && saved != Some(false)
}

/// Whether a request to switch autostart is allowed: a locked (development) build may switch it
/// off, never on.
pub fn change_allowed(locked: bool, enable: bool) -> bool {
    !locked || !enable
}

pub fn is_enabled(app: &AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// The program part of the HKCU Run value: the exe's path in quotes, the documented form for a
/// path with spaces. `auto-launch` 0.6 (under `tauri-plugin-autostart` 2.7) writes `<path> <args>`
/// as it is given and the plugin hands it the bare path, so without this the entry read
/// `C:\Program Files\...\LineKeeper Up Assistant.exe --tray`, which Windows has to resolve by trial
/// (the classic unquoted-path hazard). Not shown to be the reason an entry once failed to run at
/// sign-in: that was a test artefact (a process of the Claude desktop app's package writes HKCU into
/// the package's private layer, which Explorer does not read). Only writing the entry is done
/// here; the plugin's manager still answers "is it on" and removes it, both by name.
pub fn quoted_path(exe: &std::path::Path) -> String {
    format!("\"{}\"", exe.display())
}

/// Writes the HKCU Run entry (the person's own key, never HKLM) with a quoted path and `--tray`.
fn enable_entry(app: &AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    AutoLaunchBuilder::new()
        .set_app_name(&app.package_info().name)
        .set_app_path(&quoted_path(&exe))
        .set_args(&[TRAY_ARG])
        .set_windows_enable_mode(WindowsEnableMode::CurrentUser)
        .build()
        .and_then(|entry| entry.enable())
        .map_err(|error| error.to_string())
}

/// Applies the first-run rule once the app is up: turns the entry on and records the decision.
pub fn apply_at_startup(app: &AppHandle, dir: Option<&std::path::Path>) {
    let saved = dir.and_then(|dir| settings::load(dir).autostart);
    if !startup_wants_enable(locked(), saved) {
        return;
    }
    match enable_entry(app) {
        Ok(()) => {
            if let (Some(dir), None) = (dir, saved) {
                if let Err(error) = settings::remember_autostart(dir, true) {
                    eprintln!("could not save autostart to {}: {error}", dir.display());
                }
            }
        }
        Err(error) => eprintln!("could not turn on autostart: {error}"),
    }
}

pub fn prefs(app: &AppHandle, port: u16) -> AppPrefs {
    AppPrefs {
        port,
        default_port: settings::DEFAULT_PORT,
        autostart: is_enabled(app),
        autostart_locked: locked(),
    }
}

/// The window's switch: the entry and the setting change together.
pub fn set(app: &AppHandle, dir: Option<&std::path::Path>, enable: bool) -> Result<(), String> {
    if !change_allowed(locked(), enable) {
        return Err("autostart_locked".into());
    }
    let result = if enable {
        enable_entry(app)
    } else {
        app.autolaunch()
            .disable()
            .map_err(|error| error.to_string())
    };
    result.map_err(|error| format!("autostart_failed: {error}"))?;
    if let Some(dir) = dir {
        if let Err(error) = settings::remember_autostart(dir, enable) {
            eprintln!("could not save autostart to {}: {error}", dir.display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_run_turns_autostart_on_except_in_a_development_build() {
        assert!(startup_wants_enable(false, None));
        assert!(startup_wants_enable(false, Some(true)));
        assert!(!startup_wants_enable(false, Some(false)));
        assert!(!startup_wants_enable(true, None));
        assert!(!startup_wants_enable(true, Some(true)));
        assert!(!startup_wants_enable(true, Some(false)));
    }

    #[test]
    fn a_development_build_may_switch_off_never_on() {
        assert!(change_allowed(false, true));
        assert!(change_allowed(false, false));
        assert!(change_allowed(true, false));
        assert!(!change_allowed(true, true));
    }

    #[test]
    fn the_run_entry_quotes_a_path_with_spaces() {
        // The documented form for a Run value whose path has spaces.
        let exe =
            std::path::Path::new(r"C:\Program Files\LineKeeper Up\LineKeeper Up Assistant.exe");
        assert_eq!(
            quoted_path(exe),
            r#""C:\Program Files\LineKeeper Up\LineKeeper Up Assistant.exe""#
        );
    }

    #[test]
    fn this_test_build_is_a_development_build() {
        // `cargo test` builds with debug assertions: nothing here ever writes HKCU Run.
        assert!(locked());
    }

    #[test]
    fn the_prefs_serialize_as_the_window_reads_them() {
        let prefs = AppPrefs {
            port: 9443,
            default_port: 8420,
            autostart: false,
            autostart_locked: true,
        };
        let json = serde_json::to_value(&prefs).unwrap();
        assert_eq!(json["port"], 9443);
        assert_eq!(json["default_port"], 8420);
        assert_eq!(json["autostart"], false);
        assert_eq!(json["autostart_locked"], true);
    }
}
