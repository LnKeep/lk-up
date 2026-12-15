//! The Windows service `lkup` (contracts §129, "Service"): its state, read without elevation from
//! the service control manager, and "Start the service", which runs `sc start lkup` elevated. The
//! service stays the only thing that runs the server; the app never starts one itself and never
//! stops this one (that is left to Services). The state is what the window shows beside the lamp:
//! a running service with a grey lamp is a server that is "starting…".

use crate::elevate::{self, Elevated};
use serde::Serialize;
use std::path::Path;
use std::time::Duration;

/// The service's name (`installers/windows/lkup-service.xml`, `<id>`).
pub const SERVICE_NAME: &str = "lkup";

/// How long `sc start` may take: it returns once the service reports "starting".
const START_TIMEOUT: Duration = Duration::from_secs(30);

/// `ERROR_SERVICE_ALREADY_RUNNING` and `ERROR_SERVICE_DOES_NOT_EXIST`.
const ERROR_ALREADY_RUNNING: u32 = 1056;
const ERROR_DOES_NOT_EXIST: u32 = 1060;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Running,
    Starting,
    Stopping,
    Stopped,
    NotInstalled,
    /// The control manager would not say (access denied, a paused service…).
    Unknown,
}

/// `dwCurrentState` of `SERVICE_STATUS`: 1 stopped, 2 start pending, 3 stop pending, 4 running,
/// 5 continue pending, 6 pause pending, 7 paused.
pub fn state_from_current(current: u32) -> ServiceState {
    match current {
        1 => ServiceState::Stopped,
        2 | 5 => ServiceState::Starting,
        3 => ServiceState::Stopping,
        4 => ServiceState::Running,
        _ => ServiceState::Unknown,
    }
}

/// What a failed `OpenSCManagerW` / `OpenServiceW` says: the service is not there, or nothing.
pub fn state_from_error(code: u32) -> ServiceState {
    if code == ERROR_DOES_NOT_EXIST {
        ServiceState::NotInstalled
    } else {
        ServiceState::Unknown
    }
}

/// The state of `lkup`, read-only (`SC_MANAGER_CONNECT`, `SERVICE_QUERY_STATUS`): any signed-in
/// person may ask. Blocks briefly; call it from a blocking thread.
pub fn query() -> ServiceState {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Services::{
        CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatus, SC_MANAGER_CONNECT,
        SERVICE_QUERY_STATUS, SERVICE_STATUS,
    };

    let name: Vec<u16> = SERVICE_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: the handles are checked for null and closed on every path; `status` is plain data
    // that `QueryServiceStatus` fills in.
    unsafe {
        let manager = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
        if manager.is_null() {
            return state_from_error(GetLastError());
        }
        let service = OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_STATUS);
        if service.is_null() {
            let error = GetLastError();
            CloseServiceHandle(manager);
            return state_from_error(error);
        }
        let mut status: SERVICE_STATUS = std::mem::zeroed();
        let state = if QueryServiceStatus(service, &mut status) == 0 {
            state_from_error(GetLastError())
        } else {
            state_from_current(status.dwCurrentState)
        };
        CloseServiceHandle(service);
        CloseServiceHandle(manager);
        state
    }
}

/// Whole seconds since Windows started (`GetTickCount64`). The window uses it once, at start-up, to
/// tell a stopped service in the first minutes after boot (the server is about to start with
/// Windows, contracts §133) from one that stays stopped; it counts on from there itself.
pub fn uptime_seconds() -> u64 {
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    // SAFETY: takes no arguments and touches no memory of ours.
    unsafe { GetTickCount64() / 1000 }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StartOutcome {
    /// `sc start` accepted: the service is starting.
    Started,
    AlreadyRunning,
    NotInstalled,
    /// The UAC prompt was declined: nothing changed.
    Declined,
    Failed,
    TimedOut,
}

/// What `sc start lkup` came to, and the code to show with a failure.
pub fn interpret_start(result: Elevated) -> (StartOutcome, Option<u32>) {
    match result {
        Elevated::Exited(0) => (StartOutcome::Started, None),
        Elevated::Exited(ERROR_ALREADY_RUNNING) => (StartOutcome::AlreadyRunning, None),
        Elevated::Exited(ERROR_DOES_NOT_EXIST) => (StartOutcome::NotInstalled, None),
        Elevated::Exited(code) | Elevated::LaunchFailed(code) => (StartOutcome::Failed, Some(code)),
        Elevated::Declined => (StartOutcome::Declined, None),
        Elevated::TimedOut => (StartOutcome::TimedOut, None),
    }
}

/// `sc start lkup` with one UAC prompt. Blocks; call it from a blocking thread.
pub fn start() -> (StartOutcome, Option<u32>) {
    let sc = elevate::system_tool("sc.exe");
    interpret_start(run_sc(&sc))
}

fn run_sc(sc: &Path) -> Elevated {
    elevate::run(sc, &elevate::sc_start_args(SERVICE_NAME), START_TIMEOUT)
}

/// What the window gets back from "Start the service".
#[derive(Debug, Clone, Serialize)]
pub struct StartReport {
    pub outcome: StartOutcome,
    pub exit_code: Option<u32>,
    pub service: ServiceState,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pc_has_been_up_for_some_seconds() {
        let first = uptime_seconds();
        assert!(first > 0);
        // It only moves forward.
        assert!(uptime_seconds() >= first);
    }

    #[test]
    fn every_state_of_the_control_manager_has_a_word() {
        assert_eq!(state_from_current(1), ServiceState::Stopped);
        assert_eq!(state_from_current(2), ServiceState::Starting);
        assert_eq!(state_from_current(5), ServiceState::Starting);
        assert_eq!(state_from_current(3), ServiceState::Stopping);
        assert_eq!(state_from_current(4), ServiceState::Running);
        assert_eq!(state_from_current(6), ServiceState::Unknown);
        assert_eq!(state_from_current(7), ServiceState::Unknown);
        assert_eq!(state_from_current(0), ServiceState::Unknown);
    }

    #[test]
    fn a_missing_service_is_not_installed_any_other_error_is_unknown() {
        assert_eq!(state_from_error(1060), ServiceState::NotInstalled);
        assert_eq!(state_from_error(5), ServiceState::Unknown);
        assert_eq!(state_from_error(0), ServiceState::Unknown);
    }

    #[test]
    fn sc_start_outcomes() {
        use StartOutcome::*;
        assert_eq!(interpret_start(Elevated::Exited(0)), (Started, None));
        assert_eq!(
            interpret_start(Elevated::Exited(1056)),
            (AlreadyRunning, None)
        );
        assert_eq!(
            interpret_start(Elevated::Exited(1060)),
            (NotInstalled, None)
        );
        assert_eq!(
            interpret_start(Elevated::Exited(1058)),
            (Failed, Some(1058))
        );
        assert_eq!(
            interpret_start(Elevated::LaunchFailed(2)),
            (Failed, Some(2))
        );
        assert_eq!(interpret_start(Elevated::Declined), (Declined, None));
        assert_eq!(interpret_start(Elevated::TimedOut), (TimedOut, None));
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

    // Reads the real control manager of whatever PC runs the tests; `lkup` may or may not be
    // installed there, but the answer is never a crash and never "starting" out of nowhere.
    #[test]
    fn the_control_manager_can_be_asked_without_elevation() {
        let state = query();
        assert_ne!(state, ServiceState::Starting);
        assert_ne!(state, ServiceState::Stopping);
    }
}
