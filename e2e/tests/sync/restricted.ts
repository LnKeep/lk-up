// Restricted documents on the stands (contracts §50): a restricted PDF made through the admin API
// in one multipart request (the way the web's "Add restricted document" does it), and the list of
// routes the isolation checks walk — the restricted reads and every admin document route.

import { createHash } from "node:crypto";
import { expect } from "@playwright/test";
import { CLIENT_VERSION } from "./env.ts";
import type { Method, Stand } from "./stand.ts";

export interface SeededRestricted {
  id: string;
  revision_id: string;
  sha: string;
  bytes: Buffer;
  file_name: string;
  title: string;
}

/** `POST /api/admin/documents` (multipart, with the first file) as the admin whose token it is. */
export async function seedRestricted(
  stand: Stand,
  adminToken: string,
  siteId: string,
  title: string,
): Promise<SeededRestricted> {
  const file_name = `${title.replace(/\W+/g, "-").toLowerCase()}.pdf`;
  const bytes = Buffer.from(
    `%PDF-1.4\n% restricted ${title} ${Date.now()} ${Math.random()}\n${"Wiring. ".repeat(80)}\n%%EOF\n`,
  );
  const res = await stand.api.fetch("/api/admin/documents", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "X-Lkup-Client": CLIENT_VERSION },
    multipart: {
      site_id: siteId,
      title,
      kind: "drawing",
      access_class: "restricted",
      label: "Rev A",
      file: { name: file_name, mimeType: "application/pdf", buffer: bytes },
    },
  });
  expect(res.status(), `create restricted "${title}"`).toBe(201);
  const body = (await res.json()) as { id: string; revision_id: string; sha: string };
  expect(body.sha).toBe(createHash("sha256").update(bytes).digest("hex"));
  return { ...body, bytes, file_name, title };
}

/** `POST /api/admin/documents/:id/grants`. */
export async function grantRestricted(
  stand: Stand,
  adminToken: string,
  documentId: string,
  personId: string,
): Promise<void> {
  await stand.expect("POST", `/api/admin/documents/${documentId}/grants`, {
    token: adminToken,
    body: { person_id: personId },
  });
}

export function restrictedFilePath(doc: { id: string; revision_id: string }): string {
  return `/api/documents/restricted/${doc.id}/revisions/${doc.revision_id}/file`;
}

/** The read routes of a restricted document: 403 for an operator, header or `?token=` alike. */
export function restrictedReadRoutes(doc: { id: string; revision_id: string }): string[] {
  return [
    "/api/documents/restricted",
    `/api/documents/restricted/${doc.id}`,
    restrictedFilePath(doc),
  ];
}

/** Every admin route of contracts §50 on this document. */
export function restrictedAdminRoutes(
  documentId: string,
  personId: string,
): Array<[Method, string]> {
  return [
    ["POST", "/api/admin/documents"],
    ["PATCH", `/api/admin/documents/${documentId}`],
    ["POST", `/api/admin/documents/${documentId}/revisions`],
    ["GET", `/api/admin/documents/${documentId}/grants`],
    ["POST", `/api/admin/documents/${documentId}/grants`],
    ["DELETE", `/api/admin/documents/${documentId}/grants/${personId}`],
  ];
}
