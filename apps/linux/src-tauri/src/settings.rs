//! `$XDG_CONFIG_HOME/linekeeper-up/settings.json`: what the app keeps for the signed-in person that
//! is not a secret (contracts §129). W3 stores the first task's id here (`setup_task_id`, the Mac's
//! `setupTaskId`) so that step 7 follows that work order; W4 adds the server's port and whether the
//! app starts at sign-in; §197 adds the window's language (the Mac's "Same as macOS / English /
//! Español"). Keys this version does not know stay as they are when it saves.

use serde::{Deserialize, Deserializer, Serialize};
use std::path::Path;

pub const SETTINGS_FILE: &str = "settings.json";

/// The port the unit gives the service (`installers/linux/lkup.service`).
pub const DEFAULT_PORT: u16 = 8420;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    /// The first task the assistant created; without it the oldest "Check in from your phone" counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_task_id: Option<String>,
    /// The port of a service that does not listen on 8420: the app cannot read the service's
    /// `config.json` (decision 2), so it is told. A value that is not a port is as if absent.
    #[serde(
        default,
        deserialize_with = "lenient_port",
        skip_serializing_if = "Option::is_none"
    )]
    pub port: Option<u16>,
    /// Whether the app starts at sign-in: absent until the first run decided, then what the
    /// switch in the window says.
    #[serde(
        default,
        deserialize_with = "lenient_bool",
        skip_serializing_if = "Option::is_none"
    )]
    pub autostart: Option<bool>,
    /// The window's language, `en` or `es`; absent is "same as the desktop". Anything else is as
    /// if absent.
    #[serde(
        default,
        deserialize_with = "lenient_language",
        skip_serializing_if = "Option::is_none"
    )]
    pub language: Option<String>,
    /// Everything else in the file (a newer version's keys).
    #[serde(flatten)]
    pub other: serde_json::Map<String, serde_json::Value>,
}

impl Settings {
    /// The port to talk to: the setting, else the installer's.
    pub fn port_or_default(&self) -> u16 {
        self.port.unwrap_or(DEFAULT_PORT)
    }
}

/// A port is a whole number from 1 to 65535.
pub fn valid_port(port: u32) -> Option<u16> {
    u16::try_from(port).ok().filter(|port| *port != 0)
}

fn lenient_port<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<u16>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_u64()
        .and_then(|number| u32::try_from(number).ok())
        .and_then(valid_port))
}

fn lenient_bool<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<bool>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?.as_bool())
}

/// The languages the window has catalogs for (`src/locales`).
pub const LANGUAGES: [&str; 2] = ["en", "es"];

/// `en` or `es`, else None.
pub fn valid_language(language: &str) -> Option<&'static str> {
    LANGUAGES.iter().copied().find(|known| *known == language)
}

fn lenient_language<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .and_then(valid_language)
        .map(str::to_string))
}

/// The settings, or the defaults when the file is missing or unreadable.
pub fn load(dir: &Path) -> Settings {
    std::fs::read_to_string(dir.join(SETTINGS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save(dir: &Path, settings: &Settings) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let text = serde_json::to_string_pretty(settings).map_err(std::io::Error::other)?;
    // Write beside, then rename: a crash leaves the old file or none, never half of it.
    let tmp = dir.join(format!("{SETTINGS_FILE}.tmp"));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, dir.join(SETTINGS_FILE))
}

/// Loads, changes and saves, keeping everything else the file holds.
fn update(dir: &Path, change: impl FnOnce(&mut Settings)) -> std::io::Result<()> {
    let mut settings = load(dir);
    change(&mut settings);
    save(dir, &settings)
}

/// Remembers the first task's id.
pub fn remember_setup_task(dir: &Path, work_order_id: &str) -> std::io::Result<()> {
    update(dir, |s| s.setup_task_id = Some(work_order_id.to_string()))
}

/// Forgets the first task's id: it is a work order of the server the app is forgetting (`forget.rs`).
/// A file without one is left as it is, and a missing file is not created.
pub fn forget_setup_task(dir: &Path) -> std::io::Result<()> {
    if load(dir).setup_task_id.is_none() {
        return Ok(());
    }
    update(dir, |s| s.setup_task_id = None)
}

/// Remembers the service's port; the default port is stored as "not set".
pub fn remember_port(dir: &Path, port: u16) -> std::io::Result<()> {
    update(dir, |s| s.port = (port != DEFAULT_PORT).then_some(port))
}

/// Remembers the autostart switch.
pub fn remember_autostart(dir: &Path, enabled: bool) -> std::io::Result<()> {
    update(dir, |s| s.autostart = Some(enabled))
}

/// Remembers the window's language; None ("same as the desktop") removes the key.
pub fn remember_language(dir: &Path, language: Option<&str>) -> std::io::Result<()> {
    update(dir, |s| s.language = language.map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lkup-settings-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_missing_or_broken_file_is_the_defaults() {
        let dir = temp_dir("missing");
        assert_eq!(load(&dir), Settings::default());
        assert_eq!(load(&dir).port_or_default(), 8420);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(SETTINGS_FILE), "{ not json").unwrap();
        assert_eq!(load(&dir), Settings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_task_id_round_trips_and_other_keys_survive() {
        let dir = temp_dir("keep");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(SETTINGS_FILE),
            r#"{"theme": "dark", "window": {"x": 10, "y": 20}}"#,
        )
        .unwrap();
        assert_eq!(load(&dir).setup_task_id, None);
        remember_setup_task(&dir, "01WO").unwrap();
        let again = load(&dir);
        assert_eq!(again.setup_task_id.as_deref(), Some("01WO"));
        assert_eq!(again.other["theme"], "dark");
        assert_eq!(again.other["window"]["y"], 20);
        assert!(!dir.join(format!("{SETTINGS_FILE}.tmp")).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_port_and_the_autostart_switch_are_read_and_kept() {
        let dir = temp_dir("port");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(SETTINGS_FILE),
            r#"{"port": 9000, "autostart": false, "setup_task_id": "01WO", "theme": "dark"}"#,
        )
        .unwrap();
        let settings = load(&dir);
        assert_eq!(settings.port_or_default(), 9000);
        assert_eq!(settings.autostart, Some(false));
        remember_autostart(&dir, true).unwrap();
        remember_port(&dir, 9443).unwrap();
        let again = load(&dir);
        assert_eq!(again.port_or_default(), 9443);
        assert_eq!(again.autostart, Some(true));
        assert_eq!(again.setup_task_id.as_deref(), Some("01WO"));
        assert_eq!(again.other["theme"], "dark");
        // The installer's port is stored as "not set", so a later default change reaches this PC.
        remember_port(&dir, 8420).unwrap();
        let text = std::fs::read_to_string(dir.join(SETTINGS_FILE)).unwrap();
        assert!(!text.contains("\"port\""), "{text}");
        assert_eq!(load(&dir).port_or_default(), 8420);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_language_is_en_or_es_or_the_desktop_s() {
        let dir = temp_dir("language");
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(load(&dir).language, None);
        remember_language(&dir, Some("es")).unwrap();
        assert_eq!(load(&dir).language.as_deref(), Some("es"));
        remember_language(&dir, None).unwrap();
        let text = std::fs::read_to_string(dir.join(SETTINGS_FILE)).unwrap();
        assert!(!text.contains("\"language\""), "{text}");
        for bad in ["\"fr\"", "\"EN\"", "1", "null", "[]"] {
            std::fs::write(
                dir.join(SETTINGS_FILE),
                format!(r#"{{"language": {bad}, "port": 9000}}"#),
            )
            .unwrap();
            let settings = load(&dir);
            assert_eq!(settings.language, None, "language {bad}");
            assert_eq!(settings.port, Some(9000), "port with language {bad}");
        }
        assert_eq!(valid_language("en"), Some("en"));
        assert_eq!(valid_language("es"), Some("es"));
        assert_eq!(valid_language("de"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_value_that_is_not_a_port_is_the_default_and_costs_nothing_else() {
        let dir = temp_dir("badport");
        std::fs::create_dir_all(&dir).unwrap();
        for bad in ["0", "70000", "\"8420\"", "-1", "8420.5", "null", "[]"] {
            std::fs::write(
                dir.join(SETTINGS_FILE),
                format!(r#"{{"port": {bad}, "autostart": "yes", "setup_task_id": "01WO"}}"#),
            )
            .unwrap();
            let settings = load(&dir);
            assert_eq!(settings.port, None, "port {bad}");
            assert_eq!(settings.autostart, None, "autostart for port {bad}");
            assert_eq!(
                settings.setup_task_id.as_deref(),
                Some("01WO"),
                "port {bad}"
            );
        }
        assert_eq!(valid_port(1), Some(1));
        assert_eq!(valid_port(65535), Some(65535));
        assert_eq!(valid_port(0), None);
        assert_eq!(valid_port(65536), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
