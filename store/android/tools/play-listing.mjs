#!/usr/bin/env node
// Writes the Play store listing of LineKeeper Up through the Android Publisher API in one edit:
// the en-US and es-ES texts (listing-text.mjs), the icon, the feature graphic and the three
// screenshot sets of this folder. Needs the service account to hold "Manage store presence" for
// the app (store/android/README.md); without it the first write answers 403 and nothing changes.
//
//   LKUP_PLAY_SERVICE_ACCOUNT=<key.json> node store/android/tools/play-listing.mjs [--dry-run]
//
// --dry-run does everything but the commit (the edit is validated and deleted): the way to check
// the permission and the payload without changing the store. Runs on Node 24, no dependencies
// (the token code mirrors tools/release/play-upload.mjs).
import { createSign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { es, fullDescription, shortDescription, title } from "./listing-text.mjs";

const PACKAGE = "net.linekeeper.up";
const API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;
const UPLOAD = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}`;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE = path.resolve(HERE, "..");
const ICON = path.resolve(STORE, "../../../branding/app-icons/lk-up/android/play-store-512.png");
const dryRun = process.argv.includes("--dry-run");

function fail(message) {
  console.error(`play-listing: ${message}`);
  process.exit(1);
}

async function accessToken() {
  const keyPath = process.env.LKUP_PLAY_SERVICE_ACCOUNT;
  if (!keyPath) fail("LKUP_PLAY_SERVICE_ACCOUNT is not set (path to the service-account JSON key)");
  const key = JSON.parse(readFileSync(keyPath, "utf8"));
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const sig = signer.sign(key.private_key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${unsigned}.${sig}`,
  });
  const data = await res.json();
  if (!data.access_token) fail(`token error: ${JSON.stringify(data)}`);
  return data.access_token;
}

const pngs = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".png"))
    .sort()
    .map((f) => path.join(dir, f));

async function main() {
  const token = await accessToken();
  const auth = { Authorization: `Bearer ${token}` };
  let editId;
  const call = async (url, init = {}) => {
    const res = await fetch(url, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (editId)
        await fetch(`${API}/edits/${editId}`, { method: "DELETE", headers: auth }).catch(() => {});
      fail(`HTTP ${res.status} for ${url}: ${JSON.stringify(body)}`);
    }
    return body;
  };
  const edit = await call(`${API}/edits`, { method: "POST" });
  editId = edit.id;
  console.error(`edit ${editId} opened for ${PACKAGE}${dryRun ? " (dry run)" : ""}`);

  const listings = {
    "en-US": { language: "en-US", title, shortDescription, fullDescription },
    "es-ES": {
      language: "es-ES",
      title: es.title,
      shortDescription: es.shortDescription,
      fullDescription: es.fullDescription,
    },
  };
  for (const [lang, body] of Object.entries(listings)) {
    await call(`${API}/edits/${editId}/listings/${lang}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    console.error(
      `listing ${lang}: title ${body.title.length}, short ${body.shortDescription.length}, full ${body.fullDescription.length}`,
    );
  }

  // Images are per language; the pictures are English, so they go to en-US only (Play falls
  // back to the default language's images for es-ES).
  const sets = [
    ["icon", [ICON]],
    ["featureGraphic", [path.join(STORE, "feature-graphic.png")]],
    ["phoneScreenshots", pngs(path.join(STORE, "phone")).slice(0, 8)],
    ["sevenInchScreenshots", pngs(path.join(STORE, "tablet-7")).slice(0, 8)],
    ["tenInchScreenshots", pngs(path.join(STORE, "tablet-10")).slice(0, 8)],
  ];
  for (const [type, files] of sets) {
    await call(`${API}/edits/${editId}/listings/en-US/${type}`, { method: "DELETE" });
    for (const file of files) {
      const r = await call(`${UPLOAD}/edits/${editId}/listings/en-US/${type}?uploadType=media`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: readFileSync(file),
      });
      console.error(`${type}: ${path.basename(file)} -> ${r.image?.id ?? "?"}`);
    }
  }

  await call(`${API}/edits/${editId}:validate`, { method: "POST" });
  if (dryRun) {
    await fetch(`${API}/edits/${editId}`, { method: "DELETE", headers: auth });
    console.error("dry run: validated and deleted, nothing changed in the store");
    return;
  }
  const committed = await call(`${API}/edits/${editId}:commit`, { method: "POST" });
  console.error(`edit ${committed.id} committed: the listing is written`);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
