//! Elevated child processes (contracts §129, "Window" and "Service"). The app itself never runs
//! elevated (owner's decision 2): the two things that need administrator rights, `certutil
//! -addstore Root` and `sc start lkup`, are started through the `runas` verb of `ShellExecuteExW`,
//! one visible UAC prompt each, and waited for. The programs are the ones in `%SystemRoot%\System32`
//! by full path, never found through `PATH`: what runs elevated must not depend on the environment.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// `ERROR_CANCELLED`: the person said No in the UAC prompt.
pub const ERROR_CANCELLED: u32 = 1223;

/// What an elevated launch came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Elevated {
    /// The program ran and exited with this code.
    Exited(u32),
    /// The UAC prompt was declined: nothing ran, nothing changed.
    Declined,
    /// The program did not finish in time (the prompt may still wait behind other windows).
    TimedOut,
    /// Windows refused to start it (`GetLastError`).
    LaunchFailed(u32),
}

/// A failed `ShellExecuteExW`: declining the prompt is its own outcome, not an error.
pub fn launch_error(code: u32) -> Elevated {
    if code == ERROR_CANCELLED {
        Elevated::Declined
    } else {
        Elevated::LaunchFailed(code)
    }
}

/// `%SystemRoot%\System32\<name>`; `C:\Windows` when the variable is missing or empty.
pub fn tool_path(system_root: Option<&OsStr>, name: &str) -> PathBuf {
    let root = system_root
        .filter(|root| !root.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32").join(name)
}

pub fn system_tool(name: &str) -> PathBuf {
    tool_path(std::env::var_os("SystemRoot").as_deref(), name)
}

/// A path as one argument of a command line. Windows file names cannot hold a double quote, so a
/// path that has one is refused rather than escaped.
pub fn quote_arg(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    if text.contains('"') {
        return None;
    }
    Some(format!("\"{text}\""))
}

/// `certutil -f -addstore Root "<file>"`: the plant CA into the machine's Trusted Root store.
pub fn certutil_args(ca_file: &Path) -> Option<String> {
    Some(format!("-f -addstore Root {}", quote_arg(ca_file)?))
}

/// `sc start <service>`.
pub fn sc_start_args(service: &str) -> String {
    format!("start {service}")
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}

/// Starts `file parameters` with `verb` (`runas` for the UAC prompt), hidden, and waits up to
/// `timeout` for the exit code.
fn launch(verb: &str, file: &Path, parameters: &str, timeout: Duration) -> Elevated {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    // A program that is not there would make the shell show its own error box and report it as
    // "cancelled": say what it is instead (`ERROR_FILE_NOT_FOUND`), before the shell is asked.
    if !file.is_file() {
        return Elevated::LaunchFailed(2);
    }
    let verb = wide(OsStr::new(verb));
    let file = wide(file.as_os_str());
    let parameters = wide(OsStr::new(parameters));
    // SAFETY: SHELLEXECUTEINFOW is plain integers and pointers, all-zero is its documented empty
    // value; the three wide strings above outlive the call; the process handle is closed below.
    unsafe {
        // The shell wants COM on the calling thread; a blocking-pool thread has none. S_OK and
        // S_FALSE must be balanced, a changed-mode error must not.
        let com = CoInitializeEx(
            std::ptr::null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        );
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = parameters.as_ptr();
        info.nShow = SW_HIDE;
        let result = if ShellExecuteExW(&mut info) == 0 {
            launch_error(GetLastError())
        } else if info.hProcess.is_null() {
            // `ERROR_INVALID_HANDLE`: started, but there is no process to wait for.
            Elevated::LaunchFailed(6)
        } else {
            let millis = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX);
            let waited = WaitForSingleObject(info.hProcess, millis);
            let result = if waited == WAIT_OBJECT_0 {
                let mut code: u32 = 0;
                if GetExitCodeProcess(info.hProcess, &mut code) == 0 {
                    Elevated::LaunchFailed(GetLastError())
                } else {
                    Elevated::Exited(code)
                }
            } else {
                Elevated::TimedOut
            };
            CloseHandle(info.hProcess);
            result
        };
        if com >= 0 {
            CoUninitialize();
        }
        result
    }
}

/// Runs `file parameters` elevated: one UAC prompt, then the wait. Blocks; call it from a
/// blocking thread.
pub fn run(file: &Path, parameters: &str, timeout: Duration) -> Elevated {
    launch("runas", file, parameters, timeout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declining_the_prompt_is_not_a_failure() {
        assert_eq!(launch_error(1223), Elevated::Declined);
        assert_eq!(launch_error(2), Elevated::LaunchFailed(2));
        assert_eq!(launch_error(5), Elevated::LaunchFailed(5));
    }

    #[test]
    fn tools_come_from_system32_by_full_path() {
        assert_eq!(
            tool_path(Some(OsStr::new(r"D:\Win")), "certutil.exe"),
            PathBuf::from(r"D:\Win\System32\certutil.exe")
        );
        assert_eq!(
            tool_path(None, "sc.exe"),
            PathBuf::from(r"C:\Windows\System32\sc.exe")
        );
        assert_eq!(
            tool_path(Some(OsStr::new("")), "sc.exe"),
            PathBuf::from(r"C:\Windows\System32\sc.exe")
        );
    }

    #[test]
    fn the_certutil_line_quotes_the_file_and_adds_to_root() {
        let file = Path::new(r"C:\Users\Olena\AppData\Local\LineKeeper Up\ca.crt");
        assert_eq!(
            certutil_args(file).unwrap(),
            r#"-f -addstore Root "C:\Users\Olena\AppData\Local\LineKeeper Up\ca.crt""#
        );
        assert_eq!(certutil_args(Path::new("a\"b.crt")), None);
        assert_eq!(sc_start_args("lkup"), "start lkup");
    }

    // The wait and the exit code are checked with an ordinary (not elevated) launch of cmd.exe:
    // the UAC prompt itself is the owner's check.
    #[test]
    fn the_exit_code_comes_back() {
        let cmd = system_tool("cmd.exe");
        assert_eq!(
            launch("open", &cmd, "/c exit 7", Duration::from_secs(20)),
            Elevated::Exited(7)
        );
        assert_eq!(
            launch("open", &cmd, "/c exit 0", Duration::from_secs(20)),
            Elevated::Exited(0)
        );
    }

    #[test]
    fn a_slow_program_times_out_and_a_missing_one_fails_to_launch() {
        let cmd = system_tool("cmd.exe");
        assert_eq!(
            launch(
                "open",
                &cmd,
                "/c ping -n 6 127.0.0.1 >nul",
                Duration::from_millis(200)
            ),
            Elevated::TimedOut
        );
        let missing = Path::new(r"C:\no such folder\nothing.exe");
        let result = launch("open", missing, "", Duration::from_secs(5));
        assert!(
            matches!(result, Elevated::LaunchFailed(_)),
            "a missing program: {result:?}"
        );
    }
}
