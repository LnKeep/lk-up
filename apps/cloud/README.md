# @lkup/cloud — the push relay

A small service that forwards a plant server's notification to one phone through Apple's push
service (APNs) or Google's (FCM). It is the only place that holds the Apple and Google keys: a plant
server never does. Contracts `docs/PHASE1_CONTRACTS.md` §179 (the design), part 7b (this service).
The rest of the control plane (accounts, pairing, billing, the AI proxy) is phase 4 and not here.

**Stateless.** No disk, no database, no queue. The only memory is two rate-limit counters. A push is
one call upstream; a retry is the plant server's job (it backs off 2 s to 60 s, five attempts).
The relay never stores or logs a notification: a log line has the kid, the platform, the result, the
upstream status and the milliseconds, and never a token, a title, a body, the `data` or a key.

## Run

```bash
export LKUP_RELAY_SECRET="$(openssl rand -base64 48)"   # keep it: it signs every plant's key
export LKUP_APNS_KEY=/secrets/AuthKey_ABC123DEFG.p8
export LKUP_APNS_KEY_ID=ABC123DEFG
export LKUP_APNS_TEAM_ID=TEAM123456
export LKUP_FCM_SERVICE_ACCOUNT=/secrets/firebase-service-account.json   # optional, see below
bun apps/cloud/src/index.ts          # or: bun run --filter @lkup/cloud start
```

Bun 1.3 or newer, nothing to install beyond the workspace (`bun install`). The relay speaks plain
HTTP and expects a TLS-terminating tunnel or proxy in front of it (plan 5.4: own hardware behind
Cloudflare Tunnel, or Oracle Always Free); a plant server accepts `https://` URLs, and `http://`
only to a loopback host. A container image comes later with the tag pipeline; nothing here needs
Docker. It stops on `SIGTERM` / `SIGINT`.

| Variable | Meaning |
| --- | --- |
| `LKUP_RELAY_SECRET` | Required, at least 32 characters. The master secret the relay keys are signed with. |
| `LKUP_RELAY_REVOKED` | Key ids (`kid`s) that no longer verify, separated by commas or spaces. |
| `PORT` | Default `8080` (`0`: any free port, printed at start). |
| `LKUP_RELAY_HOST` | Default `0.0.0.0`. |
| `LKUP_APNS_KEY` | Path to the APNs auth key (`.p8`). Without it iOS is not offered. |
| `LKUP_APNS_KEY_ID`, `LKUP_APNS_TEAM_ID` | Required with the key: 10 characters each, from the Apple Developer account. |
| `LKUP_APNS_TOPIC` | Default `net.linekeeper.up` (the app's bundle id). |
| `LKUP_FCM_SERVICE_ACCOUNT` | Path to a Firebase service-account JSON. Without it Android is not offered. |
| `LKUP_APNS_ORIGIN`, `LKUP_FCM_ORIGIN` | A fake or a proxy instead of Apple's and Google's hosts (tests; leave unset). |

A key that is set but wrong stops the start with a message naming the variable (never a value).
`GET /health` lists the platforms that are offered.

## The keys it holds

- **APNs (token-based).** In the Apple Developer account: Keys → a key with *Apple Push
  Notifications service (APNs)* → download the `.p8` once, note its key id and the team id; the
  *Push Notifications* capability on the App ID `net.linekeeper.up`. One key serves the production
  and the sandbox host; the plant's registration says which (`environment`).
- **FCM (HTTP v1).** A Firebase project, Project settings → Service accounts → *Generate new private
  key*; the JSON goes in `LKUP_FCM_SERVICE_ACCOUNT`. The Android app does not register for push yet
  (contracts §179.6), so a relay without this file loses nothing today.

## Relay keys: one per plant

A plant server reaches the relay with `lkrelay_<kid>.<sig>`: `kid` is 16 of `[a-z2-7]`, `sig` is the
43-character base64url HMAC-SHA256 of `"lk-relay:" + kid` under `LKUP_RELAY_SECRET`. The relay
verifies a key without storing it.

```bash
LKUP_RELAY_SECRET=… bun apps/cloud/src/relay-key.ts issue          # a new key; its kid on stderr
LKUP_RELAY_SECRET=… bun apps/cloud/src/relay-key.ts issue <kid>    # the same kid's key again
```

Give the key and the relay's URL to the plant's administrator (Settings → Notifications). To revoke
one, add its kid to `LKUP_RELAY_REVOKED` and restart; changing the secret revokes every key. The
count of keys is not limited and nothing lists them: note whom each kid went to.

## The interface

All answers are JSON with `Cache-Control: no-store`. A bad key — malformed, signed under another
secret, one changed character, revoked — is one answer: `401 {"error":"unauthorized"}`.

- `GET /health` (no key) → `200 {"ok":true,"platforms":["ios","android"]}`.
- `GET /v1/check` → `200 {"kid","platforms"}` — the plant server calls it when the key is entered.
- `POST /v1/push`, `Authorization: Bearer <key>`:

  ```json
  { "platform": "ios", "environment": "production", "token": "<hex>", "collapse_id": "123456789",
    "expires_at": 1792756800, "alert": { "title": "…", "body": "…" },
    "data": { "id": "…", "kind": "…", "link": "…", "instance_id": "…" } }
  ```

  `expires_at` is Unix seconds (APNs `apns-expiration`, FCM `ttl` = the time left); a notice already
  past it is refused `400 {"error":"expired"}` and nothing is sent. `environment` (`production`, the
  default, or `sandbox`) picks the APNs host and is ignored for Android. The answer is `200
  {"result":"ok"}`, `{"result":"token_invalid"}` (the phone's token is dead: the plant deletes its
  registration) or `{"result":"retry"}` (with `retry_after_s` and `Retry-After` when the upstream said
  how long). Other answers: `400 {"error":"invalid","field":…}` (the field's name, never its value),
  `400 platform_unavailable`, `401`, `413` (body over 8 KiB), `429` with `Retry-After`.
- **Limits.** 600 pushes a minute per kid; 20 refused keys in 10 minutes per address, after which a
  further refused key gets `429` (a good key from that address still works). The address is
  `CF-Connecting-IP`, else the socket's: behind a proxy that does not set it, every caller shares the
  proxy's address and the refusals of all count together. Both counters are in memory and start over
  with the process.

### What reaches Apple and Google

- **APNs.** `POST /3/device/<token>` with `apns-topic`, `apns-push-type: alert`, `apns-priority: 10`,
  `apns-expiration`, `apns-collapse-id` and `authorization: bearer <JWT>`; body `{ aps: { alert,
  sound: "default" }, lkup: data }`, cut to APNs' 4 KiB (the body of the alert first, with `…`). The
  JWT is ES256 (WebCrypto), key id in the header, team id and time in the claims, reused up to 50
  minutes and renewed once if APNs calls it expired. `200` is `ok`; `410` and a `400` with
  `BadDeviceToken` or `DeviceTokenNotForTopic` are `token_invalid`; everything else is `retry`. No
  `content-available` and no `mutable-content`.
- **FCM.** A service-account JWT (RS256) is exchanged for an OAuth2 access token, cached until five
  minutes before it expires and renewed once on a `401`; `POST …/v1/projects/<id>/messages:send`
  with `notification`, `data` and `android: { priority: "HIGH", ttl, collapse_key, notification:
  { tag } }` (both the collapse id). `404 UNREGISTERED`, `SENDER_ID_MISMATCH` and a `400
  INVALID_ARGUMENT` about the token are `token_invalid`; `429`, `5xx` and the rest are `retry`.

**HTTP/2.** APNs speaks HTTP/2 only. Bun 1.3.12's `fetch` speaks HTTP/1.1 only: against
`api.sandbox.push.apple.com` it fails with `Malformed_HTTP_Response` (checked 2026-10-23, while curl
`--http2` reaches the same host). So `src/apns.ts` uses `node:http2`, which Bun implements — one
connection per host, kept and reopened when APNs drops it. FCM and Google's token endpoint take plain
`fetch`.

## Tests

```bash
bunx vitest run apps/cloud                                  # on Node, like the rest of the gate
bun --bun x vitest run apps/cloud/src/apns.test.ts          # the same files under Bun, which the relay runs on
bunx vitest run apps/server/src/sync/push-relay-cloud.test.ts   # the plant server's client against this relay as a process
```

The tests use a fake APNs (plain-text HTTP/2) and a fake Google (token endpoint + FCM) from
`src/testkit.ts`; they check the JWTs' signatures and claims as the real services do. No test reaches
Apple or Google: a real push needs the owner's keys and a phone (contracts §179.7, "The owner").
