#!/usr/bin/env node
// Upload an Android App Bundle to Google Play and assign it to a track in one edit
// (plan 5.9: Play internal track). Runs on Node 24, no dependencies.
//
//   node tools/release/play-upload.mjs <path-to.aab> [--track internal] [--notes notes.txt] [--dry-run]
//
// Credentials: LKUP_PLAY_SERVICE_ACCOUNT = path to a Google service-account JSON key that has
// "Release manager" access to the app in Play Console. The key never lives in this repository.
// The app itself (package net.linekeeper.up) must already exist in Play Console — the API cannot
// create apps. --dry-run uploads nothing: it opens an edit, lists the tracks and deletes the edit.
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const PACKAGE = "net.linekeeper.up";
const API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;
const UPLOAD = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}`;

function parseArgs(argv) {
  const opts = { track: "internal", notes: undefined, dryRun: false, aab: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--track") opts.track = argv[++i];
    else if (a === "--notes") opts.notes = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (!a.startsWith("--") && opts.aab === undefined) opts.aab = a;
    else fail(`unknown argument ${a}`);
  }
  if (!opts.dryRun && !opts.aab)
    fail("usage: play-upload.mjs <path-to.aab> [--track internal] [--notes file] [--dry-run]");
  return opts;
}

function fail(message) {
  console.error(`play-upload: ${message}`);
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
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
  console.error(`edit ${editId} opened for ${PACKAGE}`);

  if (opts.dryRun) {
    const tracks = await call(`${API}/edits/${editId}/tracks`);
    console.error(
      `tracks: ${(tracks.tracks ?? []).map((t) => t.track).join(", ") || "(none yet)"}`,
    );
    await fetch(`${API}/edits/${editId}`, { method: "DELETE", headers: auth });
    console.error("dry run: edit deleted, nothing uploaded");
    return;
  }

  const bundle = await call(`${UPLOAD}/edits/${editId}/bundles?uploadType=media`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: readFileSync(opts.aab),
  });
  console.error(`uploaded versionCode ${bundle.versionCode}`);

  const notes = opts.notes ? readFileSync(opts.notes, "utf8").trim() : "";
  await call(`${API}/edits/${editId}/tracks/${opts.track}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      track: opts.track,
      releases: [
        {
          versionCodes: [String(bundle.versionCode)],
          status: "completed",
          ...(notes ? { releaseNotes: [{ language: "en-US", text: notes }] } : {}),
        },
      ],
    }),
  });
  await call(`${API}/edits/${editId}:validate`, { method: "POST" });
  const committed = await call(`${API}/edits/${editId}:commit`, { method: "POST" });
  console.error(
    `edit ${committed.id} committed — versionCode ${bundle.versionCode} is on the ${opts.track} track`,
  );
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
