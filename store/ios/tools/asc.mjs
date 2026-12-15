// Minimal App Store Connect API client (ES256 JWT). The key file stays outside the repository:
// ~/.lkup/AuthKey_<KEY_ID>.p8 (App Manager role; the notary key cannot write metadata).
//   ASC_KID   key id, default TVLDCZ5938
//   ASC_ISS   issuer id of the team's API keys
import crypto from "node:crypto";
import fs from "node:fs";

const kid = process.env.ASC_KID || "TVLDCZ5938";
const iss = process.env.ASC_ISS || "0e5406c3-3e1c-490d-bfc4-9ffc8f3a8bba";
const key = fs.readFileSync(`${process.env.HOME}/.lkup/AuthKey_${kid}.p8`, "utf8");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const head = b64({ alg: "ES256", kid, typ: "JWT" });
const now = Math.floor(Date.now() / 1000);
const body = b64({ iss, iat: now, exp: now + 600, aud: "appstoreconnect-v1" });
const sig = crypto
  .sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" })
  .toString("base64url");
const token = `${head}.${body}.${sig}`;

/** `asc("GET", "/v1/apps")` → `{status, json}`; `payload` is sent as JSON. */
export async function asc(method, path, payload) {
  const r = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const txt = await r.text();
  let json;
  try {
    json = JSON.parse(txt);
  } catch {
    json = txt;
  }
  return { status: r.status, json };
}
