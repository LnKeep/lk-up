---
title: Single sign-on
video:
---
Let people sign in with their company account (Microsoft Entra ID, Google Workspace, Keycloak or
Authentik) instead of a password. For admins. Single sign-on works in a web browser opened at the
**Address of this server for sign-in**; phones keep invites for now.

## What you can do

- Fill in **Name** (the button reads "Sign in with" and the name), **Issuer URL**, **Client ID** and
  **Client secret** from your provider, check **Address of this server for sign-in**, and press
  **Save**. Give the provider the **Redirect URI** shown on the page (**Copy**). The client secret is
  kept on the server and never shown again: the page shows only its last four characters, and an
  empty box keeps it.
- Press **Test**: it checks the issuer, its keys and the connection. It cannot check the client
  secret; that is checked at the first sign-in. Then press **Turn on**. If the issuer cannot be
  reached, nothing is turned on.
- If the provider has its own certificate (a server on your network), paste its certificate
  authority into **Certificate authority**. Without it the connection is refused.
- If the page says **This address is not in the server's certificate**, add the address under
  Settings, Server, Addresses, or the browser will warn when people return from the provider.
- **Allow the iPhone app** lets the iPhone app sign in through the system sheet (for an app version
  that has it), because Google and some other providers refuse sign-in inside an app's own window.
  Register the second address shown, **Redirect URI for the iPhone app** (**Copy**), at the provider
  as well, next to the first one. Off, the iPhone app is refused at the start.
- **Allowed email domains** limits who can sign in. **Sign in again after** is how long a single
  sign-on session lasts (7, 30 or 90 days, or **Never**: it slides like every session); signing in
  at the provider again is the check that the person still has an account there.
- **Account choice** asks the provider to show the account picker or the password page every time;
  useful on shared computers.
- **Require for everyone but administrators** stops password sign-in for people who are not
  administrators; they must use the provider. Administrators keep their password, so an administrator who
  has one can get in if the provider is down and turn Require off; everyone else waits for the
  provider. It turns on only while an administrator has a password, and the page warns you if the
  last one is cleared. Invites,
  access requests, station PINs and devices that are already signed in work as before. **Turn off**
  also stops requiring it.
- **Linked people** lists each person's provider account, how it was linked and when they last signed
  in. **Unlink** removes the link; it does not sign anyone out, and a person can be linked again.
- **Delete** removes the provider and all links. Nobody is signed out.

## Who is linked, and how

- A person links their own account on their person page (**Link my account**): they type their
  password, and a code from their authenticator if they use two-step sign-in, and are sent to the
  provider. This is the way for administrators. It needs a session opened after the password was
  set: after setting a first password, sign out and in again with it. While **Require for everyone
  but administrators** is on, people who are not administrators cannot sign in with a password, so
  they are linked by the email an administrator wrote on their card instead (next point).
- A person who has no password (operators, people invited by phone) is linked at their first sign-in
  by the email on their card, when **Link people by verified email** is on. Only an email an
  administrator wrote on the card counts. An email the person typed themselves never links:
  change it on their card, then ask them to sign in again. Settings, Security says so when this is
  the reason a sign-in was refused.
- An administrator is never linked by email. If a person is linked by email and later becomes an
  administrator, the link stops working: unlink it, and they link their own account.
- Turn **Link people by verified email** off if your provider lets people change their address
  without verifying it (a Keycloak or Authentik on your network can be set that way).
- **Let new people in as operators** makes a person with the role operator the first time someone
  with an email in the allowed domains signs in. They can sign in and report problems, nothing else.
  It needs at least one allowed domain and a site. Leave it off unless you want that.

## Entra ID (Microsoft)

1. In the Entra admin center open App registrations, then New registration. Choose "Accounts in this
   organizational directory only", platform **Web**, and paste the **Redirect URI** from this page.
2. Open Certificates and secrets, make a New client secret and copy its **Value** (not its ID) into
   **Client secret**.
3. Open Token configuration, Add optional claim, type **ID**, and add **email** and **xms_edov**.
4. **Issuer URL** is https://login.microsoftonline.com/ followed by your Directory (tenant) ID and
   /v2.0. **Client ID** is the Application (client) ID.

## Google Workspace

1. Google refuses a plain IP address as a redirect. Give the server a name in your DNS, add it under
   Settings, Server, Addresses, and use it as **Address of this server for sign-in**.
2. In the Google Cloud console set the OAuth consent screen to **Internal** (scopes openid, email,
   profile), then Credentials, Create credentials, OAuth client, "Web application", and paste the
   **Redirect URI** as an authorized redirect URI.
3. **Issuer URL** is https://accounts.google.com. Put your Workspace domain in **Allowed email
   domains**.

## Keycloak and Authentik

Create a client (Keycloak: client authentication on, standard flow on; Authentik: an OAuth2/OpenID
provider with a confidential client), allow the **Redirect URI**, and use the realm's or provider's
issuer address as **Issuer URL**. They work on your own network without internet. If they use a
certificate from your own authority, paste it into **Certificate authority**.

## Active Directory and LDAP

A direct LDAP sign-in is not offered: the directory password would be typed into this page and pass
through the server. Connect the directory through the provider instead: Active Directory synced to
Entra ID, or Keycloak (User Federation, LDAP) or Authentik (LDAP source) on your network, and then
sign in with that provider here.

**Tip:** if a person's phone was stolen, revoke their sessions and devices under Settings, People,
reset their password, and unlink their account here.
