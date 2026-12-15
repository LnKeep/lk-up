# Reaching the plant server from outside the LAN

For the plant's IT. LineKeeper Up runs on a PC inside the plant and speaks HTTPS on port 8420 with
a certificate signed by its own local certificate authority (CA). Phones and browsers on the plant
network reach it directly. This page is about reaching it from elsewhere — a maintenance manager at
home, a second building, an integrator on a visit — **before the cloud relay exists** (plan phase
4). Until then there is no relay and no public exposure: the server is reachable only over a
network you control.

## The two ways that work today

1. **Tailscale on the server PC** (or another WireGuard-based mesh). Install Tailscale on the PC
   that runs LineKeeper Up and on the devices that need access; each device then has a tailnet
   address (`100.x.y.z`) and, with MagicDNS on, a name such as `plant-pc.tail1234.ts.net`. Nothing
   is opened on the plant's router. Tailscale's ACLs decide who may reach port 8420.
2. **The plant's own VPN.** A device on the VPN reaches the server on its LAN address
   (`192.168.…`) as if it were in the building, or on a DNS name the plant's IT gave the PC.

Either way the traffic stays inside a private network. A subnet router (Tailscale) or a site-to-site
VPN also works: the address is then the server's LAN address seen from the other side.

## Add the new name or address under Addresses

The server's certificate names the addresses it may be reached on: this PC's name, its LAN
addresses, `127.0.0.1`. A browser that opens the server on a name the certificate does not carry
shows a warning even after it trusts the CA. So add the outside name once:

- In the web app, an administrator opens **Settings → Server → Extra names and addresses** and
  adds the tailnet name (`plant-pc.tail1234.ts.net`), the tailnet address (`100.x.y.z`) or the DNS
  name the plant uses for the PC, then **Save addresses**. The server reissues its certificate at
  once and switches to it within a second; nothing is restarted, nothing else changes.
- Or set the environment variable **`LKUP_EXTRA_SANS`** (comma-separated names and addresses) where
  the server starts — the Windows service's environment, the systemd unit, `docker run -e`. This is
  the way for a container, whose own certificate would otherwise name the container's bridge
  address instead of the host's. The list from the environment and the list from Settings are
  joined.

Rules: a host name per RFC 1123 or an IPv4/IPv6 literal, no `https://`, no port, no path; at most
20 extra entries. An invalid entry from the environment is ignored with a warning in the server
log and shown on the Settings page; the web form refuses it with the reason.

The page also shows what the certificate in use covers and until when (the certificate is valid
397 days and is reissued by itself 30 days before expiry, or whenever the addresses change).

## Phones keep working, browsers install the CA once

- **The LineKeeper Up app** on phones and tablets pins the **fingerprint of the CA**, not a name or
  an address. A phone that trusted the server on the plant Wi-Fi keeps trusting it over Tailscale
  or the VPN with no step at all: the app just needs the new address in **Connect** (or scan the
  plant QR again). The fingerprint never changes when addresses change.
- **Browsers** need the CA once per computer: open `https://<address>:8420/trust` on the server,
  download the certificate (or the Apple profile on an iPhone, iPad or Mac) and follow the steps
  for the operating system. Firefox has its own store — the page says what to do. Compare the
  fingerprint on the page with the one in Settings → Server or on the plant QR poster before
  installing anything.
- **`/health`** (`https://<address>:8420/health`) is a plain page for IT and monitoring: version,
  mode, instance id, CA fingerprint, the addresses the certificate carries, the counters, uptime,
  the last snapshot. No sign-in, no plant data, no dependency on the web bundle. The same values
  are JSON at `/api/health`.

## Notifications away from the plant: the push relay

A phone outside the plant network has no live connection to the server, so a notification can reach
it only through Apple's or Google's push service. The **push relay** (`apps/cloud`, its README says
how to run it) is the small service that does that. It holds the Apple and Google keys, which a plant
server never holds, and forwards one notification from a plant server to one phone. It is stateless
(no database, nothing stored, no notification text in its logs), the plant server only calls out to
it, and it is not a way to reach the server. A plant without a relay keeps **local push only**:
notifications on a phone that is on the plant network. With a relay set, the text of a notification
leaves the plant: it passes through the relay and Apple or Google on its way to the phone. The relay
and the server's side of it exist; the Settings card that connects them and the iPhone's
registration follow (contracts §179, parts 7c and 7d).

## What this does not cover

- No relay for reaching the server and no public address: without the cloud (phase 4) the server is
  not reachable from the internet by design.
- No automatic certificate for a public name (Let's Encrypt) — the local CA is the only issuer
  until the cloud-assisted certificate of a later phase.
- mDNS / Bonjour discovery is not used: phones take the address from the plant QR, browsers do not
  resolve service records.
- The Windows installer and the macOS app trust the CA on the server PC itself; other computers
  use `/trust` (or `lkup trust install` on a PC that has the server's `ca.crt` at hand).

## Do not

- **Never port-forward 8420 to the internet** without a VPN in front of it. The server's sign-in is
  meant for a plant network; a public port invites password guessing and puts the plant's data one
  bug away from the internet.
- Do not put the server behind a TLS-terminating proxy that presents another certificate: phones pin
  the server's own CA and will refuse the proxy's certificate.
- Do not copy `ca.key` or `server.key` anywhere. The `/trust` downloads and `lkup trust export`
  carry the certificate only; the keys stay in the data directory (and in the encrypted recovery
  keys file, plan 5.3).
- Do not hand out the plant QR to people who should not reach the server: it grants no access by
  itself, but it names the address and the fingerprint.
