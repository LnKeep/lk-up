---
title: Sign-in security
video:
---
Your own two-step sign-in: after your password you type a 6-digit code from an authenticator app on
your phone, so someone who learns your password still cannot sign in as you. For anyone who signs
in with a password.

## What you can do

- Press **Set up**, type your password, add the key to an authenticator app (scan the QR code, or
  tap **Add to an authenticator app on this device**), then type the first code and press
  **Confirm**.
- Save the 10 recovery codes it shows: copy or download them, tick **I saved them somewhere safe**
  and press **Done**. Each works once if you lose your phone.
- See **Recovery codes left**; make **new recovery codes** before they run out (the old ones stop
  working).
- Use **Replace authenticator** for a new phone, and **Turn off** to stop (not possible when your
  organization requires it).
- Every change asks your password and a current code, or a recovery code.
- After **Replace authenticator** your recovery codes are unchanged; make new ones if the old phone held them.
  If you proved it with a recovery code, once the new authenticator is confirmed you are signed out on
  your other devices (this one stays) and you get an email saying so.
- If the page says **Your authenticator has to be set up again**, the server could not read it (a
  backup was restored without the server's keys): use **Replace authenticator** with a recovery
  code, or ask an administrator.
- **Passkeys** (when two-step sign-in is on): a passkey is a second step kept on a device you own,
  on top of the code from your app. **Add a passkey** asks your password and a code, then a name,
  then your browser asks you to confirm on the device; **Remove** asks your password and a code.
  Passkeys work only in a web browser, at the server's passkey address; in the iPhone app, at an IP
  address, or while an administrator has passkeys off, this page says so and you use the code from
  your app. Losing a passkey is harmless: the code and the recovery codes still work.
- Ten wrong codes within a week block the codes from the app; a recovery code unlocks them. If
  someone enters your password and then a wrong code, you get an email.

**Tip:** a lost phone is not a lost account: at sign-in choose **Use a recovery code** and **Sign in
and set up a new phone**; once the new phone is confirmed you are signed out on your other devices.
If you have neither the phone nor a recovery code, ask an administrator to reset your two-step
sign-in.
