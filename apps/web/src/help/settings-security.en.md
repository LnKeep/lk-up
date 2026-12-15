---
title: Security
video:
---
The rules the server enforces, who must sign in in two steps, and a log of who did what. For admins.

## What you can do

- Under **Two-step sign-in**, choose **Required for** (nobody, administrators, managers and
  administrators, or everyone with a password; administrators is recommended), see who has it set
  up and **Reset** a person's two-step sign-in when they lose their phone and recovery codes. Set
  it up for yourself first. **Reset** asks your own password (and a code from your authenticator
  if you have one) and has a box, ticked, **Sign this person out on every device**. The table says
  **Needs a reset** when a person's authenticator cannot be read (a backup was restored without the
  server's keys), and shows **Two-step sign-in set up at sign-in, from** an address for a person
  who set it up while signing in (or set up a new phone there); the line stays when they later replace
  the app, and goes only with a **Reset**.
- **Passkey address** sets the one name passkeys work at (Off, or a name of the server's
  certificate, shown as `https://name:port`); add names under Settings → Server → Addresses. A
  passkey belongs to that name: people sign in with it only in a browser opened at it, and passkeys
  made under another name are kept but not offered. The table shows how many **Passkeys** each person
  has; **Reset** removes them with the authenticator and the recovery codes.
- Under **Policy**, see the minimum password length, PIN digits, how long **Sessions** last,
  **Sign-in attempts** allowed, how long invites last and the **Offline limit** after which a device
  must sign in again.
- Read the **Audit log**: sign-ins and refusals, paired and revoked devices, passwords and PINs,
  invites, backups, mail and Telegram settings, and restricted documents, newest first.
- See for each event when it happened, who did it and the address or device it came from.
- Press **Refresh** to load the newest events.

**Tip:** the audit log lives only on the server and is never synced to phones or browsers. If the
last administrator loses the phone and the recovery codes, whoever has the server PC runs
`lkup reset-second-factor` with the person's email (on the Mac, the server inside the app:
`Contents/Resources/server/lkup-server-bun-darwin-arm64`).
