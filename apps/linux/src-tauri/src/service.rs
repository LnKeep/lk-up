//! The systemd service `lkup` (contracts §197, after §129 "Service"): its state, read without root
//! from `systemctl show`; "Start the service" and "Stop the service", which run `systemctl start` /
//! `systemctl stop lkup` through pkexec (the Mac's "Start server" / "Stop server"); and the service's
//! log, the journal (`journalctl -u lkup`), read as this person or, when the journal is not readable
//! by this account, through pkexec. The service stays the only thing that runs the server; the app
//! never starts one itself. The state is what the window shows beside the lamp: a running service
//! with a grey lamp is a server that is "starting…".

use crate::elevate::{self, Elevated};
use serde::Serialize;
use std::process::Command;
use std::time::Duration;

/// The unit's name (`installers/linux/lkup.service`).
pub const SERVICE_NAME: &str = "lkup";

/// How long `systemctl start` may take: it returns once the unit is active (Type=simple: at once).
const START_TIMEOUT: Duration = Duration::from_secs(30);

/// How long `systemctl stop` may take: the unit's `TimeoutStopSec` is 30 s, after which systemd kills it.
const STOP_TIMEOUT: Duration = Duration::from_secs(45);

/// How long `journalctl` may take, with the polkit prompt in front of it when elevated.
const LOG_TIMEOUT: Duration = Duration::from_secs(90);

/// How many lines of the journal the window shows.
pub const LOG_LINES: usize = 200;

/// What `journalctl` prints on stdout when the unit has no entries this account may see.
const JOURNAL_NO_ENTRIES: &str = "-- No entries --";

/// `systemctl start` on a unit that does not exist.
const SYSTEMCTL_NO_UNIT: i32 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Running,
    Starting,
    Stopping,
    Stopped,
    NotInstalled,
    /// systemd would not say (no systemd, no D-Bus).
    Unknown,
}

/// `systemctl show -p LoadState -p ActiveState <unit>` prints `Key=value` lines.
pub fn state_from_show(output: &str) -> ServiceState {
    let mut load = "";
    let mut active = "";
    for line in output.lines() {
        if let Some(value) = line.strip_prefix("LoadState=") {
            load = value.trim();
        } else if let Some(value) = line.strip_prefix("ActiveState=") {
            active = value.trim();
        }
    }
    if load == "not-found" {
        return ServiceState::NotInstalled;
    }
    match active {
        "active" => ServiceState::Running,
        "activating" | "reloading" => ServiceState::Starting,
        "deactivating" => ServiceState::Stopping,
        "inactive" | "failed" => ServiceState::Stopped,
        _ => ServiceState::Unknown,
    }
}

/// The state of `lkup`, read-only: any signed-in person may ask. Blocks briefly; call it from a
/// blocking thread.
pub fn query() -> ServiceState {
    let output = Command::new(elevate::tool_path("systemctl"))
        .args([
            "show",
            "-p",
            "LoadState",
            "-p",
            "ActiveState",
            "--no-pager",
            SERVICE_NAME,
        ])
        .output();
    match output {
        Ok(out) if out.status.success() => state_from_show(&String::from_utf8_lossy(&out.stdout)),
        _ => ServiceState::Unknown,
    }
}

/// Whole seconds since the computer started: the first field of `/proc/uptime`. The window uses it
/// once, at start-up, to tell a stopped service in the first minutes after boot (the server is about
/// to start with the system) from one that stays stopped; it counts on from there itself. When the
/// file cannot be read the answer is `u64::MAX` ("up for ages"): no explanation rather than a wrong one.
pub fn uptime_seconds() -> u64 {
    std::fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|text| uptime_from_proc(&text))
        .unwrap_or(u64::MAX)
}

/// The whole seconds of the first field of a `/proc/uptime` line (`"350735.47 234388.90"`).
fn uptime_from_proc(text: &str) -> Option<u64> {
    let seconds: f64 = text.split_whitespace().next()?.parse().ok()?;
    (seconds.is_finite() && seconds >= 0.0).then_some(seconds as u64)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StartOutcome {
    /// `systemctl start` returned 0: the service is active.
    Started,
    AlreadyRunning,
    NotInstalled,
    /// The polkit prompt was declined: nothing changed.
    Declined,
    /// No authorization could be obtained (no polkit agent for this session, or a refused
    /// password): nothing changed.
    NotAuthorized,
    Failed,
    TimedOut,
}

/// What `systemctl start lkup` came to, and the code to show with a failure. `before` is the state
/// read just before: a start on a running unit is a no-op that systemd answers with 0.
pub fn interpret_start(result: Elevated, before: ServiceState) -> (StartOutcome, Option<i32>) {
    match result {
        Elevated::Exited(0) if before == ServiceState::Running => {
            (StartOutcome::AlreadyRunning, None)
        }
        Elevated::Exited(0) => (StartOutcome::Started, None),
        Elevated::Exited(SYSTEMCTL_NO_UNIT) => (StartOutcome::NotInstalled, None),
        Elevated::Exited(code) | Elevated::LaunchFailed(code) => (StartOutcome::Failed, Some(code)),
        Elevated::Declined => (StartOutcome::Declined, None),
        Elevated::NotAuthorized => (StartOutcome::NotAuthorized, None),
        Elevated::TimedOut => (StartOutcome::TimedOut, None),
    }
}

/// `systemctl start lkup` through pkexec, one prompt. Blocks; call it from a blocking thread.
pub fn start() -> (StartOutcome, Option<i32>) {
    let before = query();
    if before == ServiceState::NotInstalled {
        return (StartOutcome::NotInstalled, None);
    }
    let result = elevate::run(
        &elevate::tool_path("systemctl"),
        &["start", SERVICE_NAME],
        START_TIMEOUT,
    );
    interpret_start(result, before)
}

/// What the window gets back from "Start the service".
#[derive(Debug, Clone, Serialize)]
pub struct StartReport {
    pub outcome: StartOutcome,
    pub exit_code: Option<i32>,
    pub service: ServiceState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopOutcome {
    /// `systemctl stop` returned 0: the service is inactive.
    Stopped,
    AlreadyStopped,
    NotInstalled,
    /// The polkit prompt was declined: nothing changed.
    Declined,
    /// No authorization could be obtained (no polkit agent for this session, or a refused
    /// password): nothing changed.
    NotAuthorized,
    Failed,
    TimedOut,
}

/// What `systemctl stop lkup` came to; a stop on an inactive unit is a no-op systemd answers with 0.
pub fn interpret_stop(result: Elevated, before: ServiceState) -> (StopOutcome, Option<i32>) {
    match result {
        Elevated::Exited(0) if before == ServiceState::Stopped => {
            (StopOutcome::AlreadyStopped, None)
        }
        Elevated::Exited(0) => (StopOutcome::Stopped, None),
        Elevated::Exited(SYSTEMCTL_NO_UNIT) => (StopOutcome::NotInstalled, None),
        Elevated::Exited(code) | Elevated::LaunchFailed(code) => (StopOutcome::Failed, Some(code)),
        Elevated::Declined => (StopOutcome::Declined, None),
        Elevated::NotAuthorized => (StopOutcome::NotAuthorized, None),
        Elevated::TimedOut => (StopOutcome::TimedOut, None),
    }
}

/// `systemctl stop lkup` through pkexec, one prompt. Blocks; call it from a blocking thread. The unit
/// is `Restart=on-failure`: a stop is clean, so systemd does not start it again; a reboot does.
pub fn stop() -> (StopOutcome, Option<i32>) {
    let before = query();
    if before == ServiceState::NotInstalled {
        return (StopOutcome::NotInstalled, None);
    }
    let result = elevate::run(
        &elevate::tool_path("systemctl"),
        &["stop", SERVICE_NAME],
        STOP_TIMEOUT,
    );
    interpret_stop(result, before)
}

/// What the window gets back from "Stop the service".
#[derive(Debug, Clone, Serialize)]
pub struct StopReport {
    pub outcome: StopOutcome,
    pub exit_code: Option<i32>,
    pub service: ServiceState,
}

// ---- the log ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LogOutcome {
    /// Lines came back.
    Read,
    /// The journal answered with no entries for the unit: either there are none (a service that
    /// never ran) or this account may not read the system journal (not in `systemd-journal` or
    /// `adm`); journalctl says which only on stderr, so the window offers the elevated read.
    Empty,
    /// The polkit prompt was declined: nothing read.
    Declined,
    /// No authorization could be obtained (no polkit agent for this session, or a refused
    /// password): nothing read.
    NotAuthorized,
    Failed,
    TimedOut,
}

/// What the window gets back from "Show the log".
#[derive(Debug, Clone, Serialize)]
pub struct LogReport {
    pub outcome: LogOutcome,
    /// The journal's lines, newest last; empty unless `read`.
    pub text: String,
    pub exit_code: Option<i32>,
    /// Through pkexec (true) or as this account (false).
    pub elevated: bool,
}

/// The arguments of the journal read: the unit's last `LOG_LINES` lines, ISO times, no pager, no
/// colour; `--quiet` drops the "not seeing messages from other users" hint so stdout is lines or
/// `-- No entries --` only.
pub fn log_args(lines: usize) -> Vec<String> {
    vec![
        "-u".into(),
        SERVICE_NAME.into(),
        "-n".into(),
        lines.to_string(),
        "--no-pager".into(),
        "--quiet".into(),
        "-o".into(),
        "short-iso".into(),
    ]
}

/// What journalctl's output comes to.
pub fn interpret_log(result: Elevated, stdout: &str) -> (LogOutcome, Option<i32>, String) {
    match result {
        Elevated::Exited(0) => {
            let text = stdout.trim_end().to_string();
            if text.is_empty() || text.lines().all(|line| line.trim() == JOURNAL_NO_ENTRIES) {
                (LogOutcome::Empty, None, String::new())
            } else {
                (LogOutcome::Read, None, text)
            }
        }
        Elevated::Exited(code) | Elevated::LaunchFailed(code) => {
            (LogOutcome::Failed, Some(code), String::new())
        }
        Elevated::Declined => (LogOutcome::Declined, None, String::new()),
        Elevated::NotAuthorized => (LogOutcome::NotAuthorized, None, String::new()),
        Elevated::TimedOut => (LogOutcome::TimedOut, None, String::new()),
    }
}

/// The unit's journal, as this account (no prompt) or through pkexec (one prompt). Blocks; call it
/// from a blocking thread.
pub fn log(elevated: bool) -> LogReport {
    let args = log_args(LOG_LINES);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let program = elevate::tool_path("journalctl");
    let finished = if elevated {
        elevate::run_for_output(&program, &args, LOG_TIMEOUT)
    } else {
        elevate::run_plain_for_output(&program, &args, LOG_TIMEOUT)
    };
    let (outcome, exit_code, text) = interpret_log(finished.result, &finished.stdout);
    LogReport {
        outcome,
        text,
        exit_code,
        elevated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_computer_has_been_up_for_some_seconds() {
        let first = uptime_seconds();
        assert!(first > 0);
        // It only moves forward.
        assert!(uptime_seconds() >= first);
    }

    #[test]
    fn the_first_field_of_proc_uptime_is_the_uptime() {
        assert_eq!(uptime_from_proc("350735.47 234388.90\n"), Some(350_735));
        assert_eq!(uptime_from_proc("12.99 3.00"), Some(12));
        assert_eq!(uptime_from_proc("0.00 0.00\n"), Some(0));
        assert_eq!(uptime_from_proc("  42 7"), Some(42));
        assert_eq!(uptime_from_proc(""), None);
        assert_eq!(uptime_from_proc("soon 1.0"), None);
        assert_eq!(uptime_from_proc("-1.0 1.0"), None);
        assert_eq!(uptime_from_proc("NaN 1.0"), None);
    }

    #[test]
    fn every_answer_of_systemctl_show_has_a_word() {
        assert_eq!(
            state_from_show("LoadState=loaded\nActiveState=active\n"),
            ServiceState::Running
        );
        assert_eq!(
            state_from_show("LoadState=loaded\nActiveState=activating\n"),
            ServiceState::Starting
        );
        assert_eq!(
            state_from_show("LoadState=loaded\nActiveState=reloading\n"),
            ServiceState::Starting
        );
        assert_eq!(
            state_from_show("LoadState=loaded\nActiveState=deactivating\n"),
            ServiceState::Stopping
        );
        assert_eq!(
            state_from_show("LoadState=loaded\nActiveState=inactive\n"),
            ServiceState::Stopped
        );
        assert_eq!(
            state_from_show("LoadState=loaded\nActiveState=failed\n"),
            ServiceState::Stopped
        );
        assert_eq!(
            state_from_show("LoadState=not-found\nActiveState=inactive\n"),
            ServiceState::NotInstalled
        );
        assert_eq!(state_from_show("ActiveState=active"), ServiceState::Running);
        assert_eq!(state_from_show(""), ServiceState::Unknown);
        assert_eq!(state_from_show("garbage"), ServiceState::Unknown);
    }

    #[test]
    fn systemctl_start_outcomes() {
        use StartOutcome::*;
        assert_eq!(
            interpret_start(Elevated::Exited(0), ServiceState::Stopped),
            (Started, None)
        );
        assert_eq!(
            interpret_start(Elevated::Exited(0), ServiceState::Running),
            (AlreadyRunning, None)
        );
        assert_eq!(
            interpret_start(Elevated::Exited(5), ServiceState::Unknown),
            (NotInstalled, None)
        );
        assert_eq!(
            interpret_start(Elevated::Exited(1), ServiceState::Stopped),
            (Failed, Some(1))
        );
        assert_eq!(
            interpret_start(Elevated::LaunchFailed(2), ServiceState::Stopped),
            (Failed, Some(2))
        );
        assert_eq!(
            interpret_start(Elevated::Declined, ServiceState::Stopped),
            (Declined, None)
        );
        assert_eq!(
            interpret_start(Elevated::NotAuthorized, ServiceState::Stopped),
            (NotAuthorized, None)
        );
        assert_eq!(
            interpret_start(Elevated::TimedOut, ServiceState::Stopped),
            (TimedOut, None)
        );
    }

    #[test]
    fn systemctl_stop_outcomes() {
        use StopOutcome::*;
        assert_eq!(
            interpret_stop(Elevated::Exited(0), ServiceState::Running),
            (Stopped, None)
        );
        assert_eq!(
            interpret_stop(Elevated::Exited(0), ServiceState::Stopped),
            (AlreadyStopped, None)
        );
        assert_eq!(
            interpret_stop(Elevated::Exited(5), ServiceState::Unknown),
            (NotInstalled, None)
        );
        assert_eq!(
            interpret_stop(Elevated::Exited(1), ServiceState::Running),
            (Failed, Some(1))
        );
        assert_eq!(
            interpret_stop(Elevated::LaunchFailed(2), ServiceState::Running),
            (Failed, Some(2))
        );
        assert_eq!(
            interpret_stop(Elevated::Declined, ServiceState::Running),
            (Declined, None)
        );
        assert_eq!(
            interpret_stop(Elevated::NotAuthorized, ServiceState::Running),
            (NotAuthorized, None)
        );
        assert_eq!(
            interpret_stop(Elevated::TimedOut, ServiceState::Running),
            (TimedOut, None)
        );
    }

    #[test]
    fn the_journal_read_is_lines_or_empty_or_a_failure() {
        use LogOutcome::*;
        let lines =
            "2026-10-08T18:00:01+0000 plant-pc lkup[123]: listening on https://0.0.0.0:8420\n\
                     2026-10-08T18:00:02+0000 plant-pc lkup[123]: ready\n";
        assert_eq!(
            interpret_log(Elevated::Exited(0), lines),
            (Read, None, lines.trim_end().to_string())
        );
        assert_eq!(
            interpret_log(Elevated::Exited(0), "-- No entries --\n"),
            (Empty, None, String::new())
        );
        assert_eq!(
            interpret_log(Elevated::Exited(0), ""),
            (Empty, None, String::new())
        );
        assert_eq!(
            interpret_log(Elevated::Exited(1), "half\n"),
            (Failed, Some(1), String::new())
        );
        assert_eq!(
            interpret_log(Elevated::LaunchFailed(2), ""),
            (Failed, Some(2), String::new())
        );
        assert_eq!(
            interpret_log(Elevated::Declined, ""),
            (Declined, None, String::new())
        );
        assert_eq!(
            interpret_log(Elevated::NotAuthorized, ""),
            (NotAuthorized, None, String::new())
        );
        assert_eq!(
            interpret_log(Elevated::TimedOut, ""),
            (TimedOut, None, String::new())
        );
        let args = log_args(200);
        assert_eq!(
            args,
            [
                "-u",
                "lkup",
                "-n",
                "200",
                "--no-pager",
                "--quiet",
                "-o",
                "short-iso"
            ]
        );
    }

    #[test]
    fn the_states_serialize_as_the_window_reads_them() {
        let words: Vec<String> = [
            ServiceState::Running,
            ServiceState::Starting,
            ServiceState::Stopping,
            ServiceState::Stopped,
            ServiceState::NotInstalled,
            ServiceState::Unknown,
        ]
        .iter()
        .map(|s| {
            serde_json::to_value(s)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
        assert_eq!(
            words,
            [
                "running",
                "starting",
                "stopping",
                "stopped",
                "not_installed",
                "unknown"
            ]
        );
        let report = StartReport {
            outcome: StartOutcome::AlreadyRunning,
            exit_code: None,
            service: ServiceState::Running,
        };
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["outcome"], "already_running");
        assert!(json["exit_code"].is_null());
        assert_eq!(json["service"], "running");
    }

    // Reads whatever systemd this machine has; `lkup` may or may not be installed there (a
    // container without systemd answers Unknown), but the answer is never a crash.
    #[test]
    fn systemctl_can_be_asked_without_root() {
        let state = query();
        assert_ne!(state, ServiceState::Starting);
        assert_ne!(state, ServiceState::Stopping);
    }
}
