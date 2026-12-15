// Upload one screenshot set to the LK Up iOS listing (version 0.18.0, en-US localization).
// usage: node upload-ios-shots.mjs <APP_IPHONE_67|APP_IPAD_PRO_3GEN_129> <dir with NN-*.png>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asc } from "./asc.mjs";

// en-US localization of version 0.18.0 of the iOS record "LineKeeper Up" (app 6815968506)
const LOC = process.env.ASC_LOC || "a1a8aa3e-2889-40cb-a994-51c41f022cdd";
const [TYPE, DIR] = process.argv.slice(2);
if (!TYPE || !DIR) {
  console.error("usage: node upload-ios-shots.mjs <displayType> <dir>");
  process.exit(2);
}
let r = await asc("GET", `/v1/appStoreVersionLocalizations/${LOC}/appScreenshotSets`);
let set = r.json.data?.find((s) => s.attributes.screenshotDisplayType === TYPE)?.id;
if (!set) {
  r = await asc("POST", "/v1/appScreenshotSets", {
    data: {
      type: "appScreenshotSets",
      attributes: { screenshotDisplayType: TYPE },
      relationships: {
        appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: LOC } },
      },
    },
  });
  set = r.json.data?.id;
  if (!set) {
    console.log("set create failed", JSON.stringify(r.json.errors));
    process.exit(1);
  }
}
console.log("set", TYPE, set);
r = await asc("GET", `/v1/appScreenshotSets/${set}/appScreenshots`);
for (const s of r.json.data || []) await asc("DELETE", "/v1/appScreenshots/" + s.id);
const files = fs
  .readdirSync(DIR)
  .filter((f) => /^\d\d-.*\.png$/.test(f))
  .sort();
for (const f of files) {
  const buf = fs.readFileSync(path.join(DIR, f));
  const c = await asc("POST", "/v1/appScreenshots", {
    data: {
      type: "appScreenshots",
      attributes: { fileName: f, fileSize: buf.length },
      relationships: { appScreenshotSet: { data: { type: "appScreenshotSets", id: set } } },
    },
  });
  if (c.status >= 300) {
    console.log(f, "reserve failed", JSON.stringify(c.json.errors));
    process.exit(1);
  }
  const id = c.json.data.id;
  for (const op of c.json.data.attributes.uploadOperations) {
    const headers = Object.fromEntries(op.requestHeaders.map((h) => [h.name, h.value]));
    const u = await fetch(op.url, {
      method: op.method,
      headers,
      body: buf.subarray(op.offset, op.offset + op.length),
    });
    if (!u.ok) {
      console.log(f, "part upload failed", u.status);
      process.exit(1);
    }
  }
  const md5 = crypto.createHash("md5").update(buf).digest("hex");
  const p = await asc("PATCH", "/v1/appScreenshots/" + id, {
    data: { type: "appScreenshots", id, attributes: { uploaded: true, sourceFileChecksum: md5 } },
  });
  console.log(f, buf.length, "committed", p.status);
}
await new Promise((res) => setTimeout(res, 8000));
r = await asc("GET", `/v1/appScreenshotSets/${set}/appScreenshots`);
for (const s of r.json.data)
  console.log(
    s.attributes.fileName,
    s.attributes.assetDeliveryState?.state,
    s.attributes.imageAsset?.width + "x" + s.attributes.imageAsset?.height,
    JSON.stringify(s.attributes.assetDeliveryState?.errors || []),
  );
