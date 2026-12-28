//! The command line (contracts §129, "Pairing and session"): the installer's Finish page launches
//! the app as the signed-in person with `--invite <code>`; without it, and without a stored
//! session, the window shows an invite field. The autostart entry (XDG autostart) adds `--tray`: at
//! sign-in the app goes to the tray and leaves its window closed.

/// What the launch asked for.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LaunchArgs {
    /// The invite code to pair with, already in its `XXXX-XXXX` spelling.
    pub invite: Option<String>,
    /// Start in the tray without showing the window (the autostart entry).
    pub tray: bool,
}

/// What the autostart entry passes (`autostart.rs`).
pub const TRAY_ARG: &str = "--tray";

/// Reads `--invite <code>`, `--invite=<code>` and `--tray` from the arguments after the program
/// name; a malformed code is ignored (the window then shows the field). Unknown arguments are
/// skipped.
pub fn parse_args<I, S>(args: I) -> LaunchArgs
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut launch = LaunchArgs::default();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let arg = arg.as_ref();
        if arg == TRAY_ARG {
            launch.tray = true;
            continue;
        }
        let raw = if arg == "--invite" {
            iter.next().map(|v| v.as_ref().to_string())
        } else {
            arg.strip_prefix("--invite=").map(str::to_string)
        };
        if let Some(code) = raw.as_deref().and_then(normalize_invite_code) {
            launch.invite = Some(code);
        }
    }
    launch
}

/// `"aaaa-bbbb "` → `"AAAA-BBBB"`: eight base32 characters, the dash optional on input (the
/// phone's `normalizeInviteCode`, LKUpKit's `InviteCode.display`). None when it is not a code.
pub fn normalize_invite_code(text: &str) -> Option<String> {
    let compact: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if compact.len() != 8
        || !compact
            .chars()
            .all(|c| c.is_ascii_uppercase() || ('2'..='7').contains(&c))
    {
        return None;
    }
    Some(format!("{}-{}", &compact[..4], &compact[4..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_is_read_in_both_spellings() {
        assert_eq!(
            parse_args(["--invite", "abcd-efgh"]).invite.as_deref(),
            Some("ABCD-EFGH")
        );
        assert_eq!(
            parse_args(["--invite=ABCDEFGH"]).invite.as_deref(),
            Some("ABCD-EFGH")
        );
        assert_eq!(
            parse_args(["--other", "x", "--invite", "ab23 4567", "tail"])
                .invite
                .as_deref(),
            Some("AB23-4567")
        );
    }

    #[test]
    fn the_autostart_entry_starts_in_the_tray() {
        assert!(parse_args(["--tray"]).tray);
        assert!(parse_args(["--invite", "ABCD-EFGH", "--tray"]).tray);
        assert!(!parse_args(["--invite", "ABCD-EFGH"]).tray);
        assert!(!parse_args::<[&str; 0], &str>([]).tray);
        // `--tray` is not swallowed as the value of a dangling `--invite`.
        let launch = parse_args(["--tray", "--invite"]);
        assert!(launch.tray);
        assert_eq!(launch.invite, None);
    }

    #[test]
    fn no_or_bad_invite_means_the_field() {
        assert_eq!(parse_args::<[&str; 0], &str>([]).invite, None);
        assert_eq!(parse_args(["--invite"]).invite, None);
        assert_eq!(parse_args(["--invite", "ABCD-EFG"]).invite, None);
        assert_eq!(parse_args(["--invite", "ABCD-EFG1"]).invite, None);
        assert_eq!(parse_args(["--invite", "01234567"]).invite, None);
    }

    #[test]
    fn codes_are_normalized_like_the_phone_does() {
        assert_eq!(
            normalize_invite_code(" abcd-efgh ").as_deref(),
            Some("ABCD-EFGH")
        );
        assert_eq!(
            normalize_invite_code("ABCDEFGH").as_deref(),
            Some("ABCD-EFGH")
        );
        assert_eq!(normalize_invite_code("ABCD-EFGH-IJ"), None);
        assert_eq!(normalize_invite_code(""), None);
    }
}
