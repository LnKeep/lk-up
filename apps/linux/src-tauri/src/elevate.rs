//! Elevated child processes through polkit (contracts §197, after §129 "Window" and "Service"). The
//! app itself never runs as root: the things that need it — `systemctl start lkup`, `lkup trust
//! install` and reading the first invite — are started through `pkexec`, one visible polkit prompt
//! each (the desktop's own agent draws it), and waited for. The programs are named by full path,
//! never found through `PATH`: what runs as root must not depend on the environment.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// polkit's `pkexec`.
pub const PKEXEC: &str = "/usr/bin/pkexec";

/// pkexec's own exit codes: the dialog was dismissed (126); no authorization could be obtained, for
/// lack of an agent or a refused password (127).
pub const PKEXEC_DISMISSED: i32 = 126;
pub const PKEXEC_NOT_AUTHORIZED: i32 = 127;

/// What an elevated launch came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Elevated {
    /// The program ran and exited with this code.
    Exited(i32),
    /// The person dismissed the polkit prompt (pkexec exit 126): nothing ran, nothing changed.
    Declined,
    /// pkexec could not get an authorization at all (exit 127): no polkit agent serves this
    /// process's login session (the Assistant was not started from the desktop), so no prompt was
    /// shown, or the password was refused. Nothing ran, nothing changed.
    NotAuthorized,
    /// The program did not finish in time (the prompt may still wait behind other windows).
    TimedOut,
    /// The program could not be started (`io::Error` raw code, 2 for a missing one).
    LaunchFailed(i32),
}

/// pkexec's exit status, told apart from the program's own.
pub fn interpret_pkexec(status: Option<i32>) -> Elevated {
    match status {
        Some(PKEXEC_DISMISSED) => Elevated::Declined,
        Some(PKEXEC_NOT_AUTHORIZED) => Elevated::NotAuthorized,
        Some(code) => Elevated::Exited(code),
        // Killed by a signal: no code.
        None => Elevated::LaunchFailed(0),
    }
}

/// `/usr/bin/<name>`, else `/bin/<name>` (a system without the merged /usr).
pub fn tool_path(name: &str) -> PathBuf {
    for base in ["/usr/bin", "/bin"] {
        let candidate = Path::new(base).join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    Path::new("/usr/bin").join(name)
}

/// The server program on this PC: where the packages put it (`/opt/lkup/lkup`), else the tarball's
/// other common place; None when neither exists (the lkup-server package is not installed).
pub fn lkup_path() -> Option<PathBuf> {
    ["/opt/lkup/lkup", "/usr/local/bin/lkup", "/usr/bin/lkup"]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
}

/// What a finished launch produced: the status and what the program printed.
pub struct Finished {
    pub result: Elevated,
    pub stdout: String,
}

/// Starts `program args`, through pkexec when `elevated`, and waits up to `timeout`; stdout is
/// captured (it is small: a service start says nothing, the invite is one line).
fn launch(program: &Path, args: &[&str], timeout: Duration, elevated: bool) -> Finished {
    if !program.is_file() {
        return Finished {
            result: Elevated::LaunchFailed(2),
            stdout: String::new(),
        };
    }
    let mut command = if elevated {
        let mut c = Command::new(PKEXEC);
        c.arg(program);
        c
    } else {
        Command::new(program)
    };
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Finished {
                result: Elevated::LaunchFailed(error.raw_os_error().unwrap_or(1)),
                stdout: String::new(),
            }
        }
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = String::new();
                if let Some(mut pipe) = child.stdout.take() {
                    use std::io::Read;
                    let _ = pipe.read_to_string(&mut stdout);
                }
                let result = if elevated {
                    interpret_pkexec(status.code())
                } else {
                    status
                        .code()
                        .map_or(Elevated::LaunchFailed(0), Elevated::Exited)
                };
                return Finished { result, stdout };
            }
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Finished {
                        result: Elevated::TimedOut,
                        stdout: String::new(),
                    };
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                return Finished {
                    result: Elevated::LaunchFailed(error.raw_os_error().unwrap_or(1)),
                    stdout: String::new(),
                }
            }
        }
    }
}

/// Runs `program args` as root through pkexec: one prompt, then the wait. Blocks; call it from a
/// blocking thread.
pub fn run(program: &Path, args: &[&str], timeout: Duration) -> Elevated {
    launch(program, args, timeout, true).result
}

/// As `run`, with what the program printed (the first invite).
pub fn run_for_output(program: &Path, args: &[&str], timeout: Duration) -> Finished {
    launch(program, args, timeout, true)
}

/// As `run_plain`, with what the program printed (the journal as this account).
pub fn run_plain_for_output(program: &Path, args: &[&str], timeout: Duration) -> Finished {
    launch(program, args, timeout, false)
}

/// Runs `program args` as this person (no prompt): `lkup trust install --user`.
pub fn run_plain(program: &Path, args: &[&str], timeout: Duration) -> Elevated {
    launch(program, args, timeout, false).result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkexecs_own_codes_are_told_apart_the_rest_is_the_programs() {
        assert_eq!(interpret_pkexec(Some(126)), Elevated::Declined);
        assert_eq!(interpret_pkexec(Some(127)), Elevated::NotAuthorized);
        assert_eq!(interpret_pkexec(Some(0)), Elevated::Exited(0));
        assert_eq!(interpret_pkexec(Some(5)), Elevated::Exited(5));
        assert_eq!(interpret_pkexec(None), Elevated::LaunchFailed(0));
    }

    #[test]
    fn tools_come_by_full_path() {
        let sh = tool_path("sh");
        assert!(sh.is_absolute());
        assert!(sh.is_file(), "{sh:?}");
        assert_eq!(
            tool_path("no-such-tool-xyz"),
            PathBuf::from("/usr/bin/no-such-tool-xyz")
        );
    }

    // The wait and the exit code are checked with an ordinary (not elevated) launch of sh: the
    // polkit prompt itself is the owner's check.
    #[test]
    fn the_exit_code_and_the_output_come_back() {
        let sh = tool_path("sh");
        let done = launch(
            &sh,
            &["-c", "echo AAAA-BBBB; exit 0"],
            Duration::from_secs(20),
            false,
        );
        assert_eq!(done.result, Elevated::Exited(0));
        assert_eq!(done.stdout.trim(), "AAAA-BBBB");
        assert_eq!(
            run_plain(&sh, &["-c", "exit 7"], Duration::from_secs(20)),
            Elevated::Exited(7)
        );
    }

    #[test]
    fn a_slow_program_times_out_and_a_missing_one_fails_to_launch() {
        let sh = tool_path("sh");
        assert_eq!(
            run_plain(&sh, &["-c", "sleep 5"], Duration::from_millis(200)),
            Elevated::TimedOut
        );
        let missing = Path::new("/no such folder/nothing");
        assert_eq!(
            run_plain(missing, &[], Duration::from_secs(5)),
            Elevated::LaunchFailed(2)
        );
    }
}
