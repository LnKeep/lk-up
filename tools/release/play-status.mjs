#!/usr/bin/env node
// What Google Play holds for LineKeeper Up, read through a throwaway edit (opened, read, deleted):
// the tracks with their releases and version codes, the bundles, the default language and the
// listings. The source of the next versionCode before a build (docs/PLAY_SUBMISSION.md).
//
//   LKUP_PLAY_SERVICE_ACCOUNT=<key.json> node tools/release/play-status.mjs
//
// Node 24, no dependencies; the token code mirrors play-upload.mjs.
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const PACKAGE = "net.linekeeper.up";
const API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;
const keyPath = process.env.LKUP_PLAY_SERVICE_ACCOUNT;
if (!keyPath) {
  console.error(
    "play-status: LKUP_PLAY_SERVICE_ACCOUNT is not set (path to the service-account JSON key)",
  );
  process.exit(1);
}
const key = JSON.parse(readFileSync(keyPath, "utf8"));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
const s = createSign("RSA-SHA256");
s.update(unsigned);
const sig = s.sign(key.private_key).toString("base64url");
const tok = await (
  await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${unsigned}.${sig}`,
  })
).json();
const auth = { Authorization: `Bearer ${tok.access_token}` };
const edit = await (await fetch(`${API}/edits`, { method: "POST", headers: auth })).json();
const get = async (p) => (await fetch(`${API}/edits/${edit.id}/${p}`, { headers: auth })).json();
const tracks = await get("tracks");
const bundles = await get("bundles");
const codes = (bundles.bundles ?? []).map((b) => b.versionCode);
console.log(
  JSON.stringify(
    {
      tracks: tracks.tracks,
      bundles: bundles.bundles,
      details: await get("details"),
      listings: (await get("listings")).listings,
    },
    null,
    1,
  ),
);
console.error(
  `highest versionCode in Play: ${codes.length ? Math.max(...codes) : "none"} → next build: ${codes.length ? Math.max(...codes) + 1 : 1}`,
);
await fetch(`${API}/edits/${edit.id}`, { method: "DELETE", headers: auth });
