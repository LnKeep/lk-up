// Contracts §51: an unsigned Apple configuration profile (`.mobileconfig`) that carries the CA
// certificate, for iPhone, iPad and Mac: Settings installs it, and on iOS the person then enables
// full trust under Certificate Trust Settings. The plist is written by hand (no plist library);
// the payload UUIDs derive from the instance id, so the same server always produces the same
// profile and a re-download updates the installed one instead of adding a second.

import { createHash } from "node:crypto";

export const TRUST_PROFILE_FILE = "lkup-ca.mobileconfig";
export const TRUST_PROFILE_MIME = "application/x-apple-aspen-config";
const IDENTIFIER_PREFIX = "net.linekeeper.up.ca";

export interface TrustProfileInput {
  /** The CA certificate, PEM. */
  caPem: string;
  instanceId: string;
  /** "LineKeeper Up — <plant name or hostname>". */
  displayName: string;
}

/** The DER bytes of the first certificate block in a PEM. */
export function pemToDer(pem: string): Uint8Array {
  const match = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(pem);
  if (!match?.[1]) throw new Error("PEM contains no certificate block");
  return new Uint8Array(Buffer.from(match[1].replace(/\s+/g, ""), "base64"));
}

/**
 * A UUID derived from the instance id and a purpose (SHA-256, version 5 bits, RFC 4122 variant),
 * upper-cased as Apple's tools write them.
 */
export function profileUuid(instanceId: string, purpose: string): string {
  const bytes = createHash("sha256")
    .update(`${IDENTIFIER_PREFIX}:${instanceId}:${purpose}`)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex").toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Base64 in lines of 76 characters, as plist writers do. */
function base64Lines(bytes: Uint8Array, indent: string): string {
  const b64 = Buffer.from(bytes).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(`${indent}${b64.slice(i, i + 76)}`);
  return lines.join("\n");
}

export function buildTrustProfile(input: TrustProfileInput): string {
  const der = pemToDer(input.caPem);
  const identifier = `${IDENTIFIER_PREFIX}.${input.instanceId}`;
  const name = escapeXml(input.displayName);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>PayloadContent</key>",
    "\t<array>",
    "\t\t<dict>",
    "\t\t\t<key>PayloadCertificateFileName</key>",
    "\t\t\t<string>lkup-ca.crt</string>",
    "\t\t\t<key>PayloadContent</key>",
    "\t\t\t<data>",
    base64Lines(der, "\t\t\t"),
    "\t\t\t</data>",
    "\t\t\t<key>PayloadDescription</key>",
    `\t\t\t<string>The certificate authority of the LineKeeper Up server ${escapeXml(input.instanceId)}. Browsers on this device then open the server without a warning.</string>`,
    "\t\t\t<key>PayloadDisplayName</key>",
    `\t\t\t<string>${name} (certificate authority)</string>`,
    "\t\t\t<key>PayloadIdentifier</key>",
    `\t\t\t<string>${identifier}.root</string>`,
    "\t\t\t<key>PayloadType</key>",
    "\t\t\t<string>com.apple.security.root</string>",
    "\t\t\t<key>PayloadUUID</key>",
    `\t\t\t<string>${profileUuid(input.instanceId, "root")}</string>`,
    "\t\t\t<key>PayloadVersion</key>",
    "\t\t\t<integer>1</integer>",
    "\t\t</dict>",
    "\t</array>",
    "\t<key>PayloadDescription</key>",
    "\t<string>Trusts the local certificate authority of this LineKeeper Up server. It contains no private key and grants no access. On an iPhone or iPad, enable full trust afterwards under Settings, General, About, Certificate Trust Settings.</string>",
    "\t<key>PayloadDisplayName</key>",
    `\t<string>${name}</string>`,
    "\t<key>PayloadIdentifier</key>",
    `\t<string>${identifier}</string>`,
    "\t<key>PayloadOrganization</key>",
    "\t<string>LineKeeper Up</string>",
    "\t<key>PayloadRemovalDisallowed</key>",
    "\t<false/>",
    "\t<key>PayloadType</key>",
    "\t<string>Configuration</string>",
    "\t<key>PayloadUUID</key>",
    `\t<string>${profileUuid(input.instanceId, "profile")}</string>`,
    "\t<key>PayloadVersion</key>",
    "\t<integer>1</integer>",
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}
