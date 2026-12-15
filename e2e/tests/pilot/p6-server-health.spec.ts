// Pilot scenario 6 (plan 4.3 item 9 without the installer, plan 5.3; contracts §17, §31, §34): the
// admin's Settings → Server shows the version, a healthy server, the journal, the nightly snapshot,
// the folder of the backup copies and — until the keys are saved — the amber "never saved" line.
// The admin sets a copy folder (through the page; on a Mac the page leaves that to the desktop app
// and the admin API sets it), the server makes its first copy there, and the admin saves the
// recovery keys: the downloaded file is decrypted here with the format of contracts §31 and holds
// this server's identity — its CA is the fingerprint `/api/health` reports.

import {
  createDecipheriv,
  createHash,
  type ScryptOptions,
  scrypt,
  X509Certificate,
} from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { HealthResponse } from "../sync/types.ts";
import { adminCall, browserFor, createPerson, usePilot } from "./pilot.ts";

const pilot = usePilot("P6");

const PASSPHRASE = "correct horse battery staple";

interface KeysFile {
  kdf: { name: string; N: number; r: number; p: number; salt: string };
  cipher: { name: string; iv: string; tag: string };
  data: string;
}

interface KeysPayload {
  instance_id: string;
  created_at: string;
  files: Record<"instance.key" | "ca.key" | "ca.crt" | "config.json", string>;
  server_secrets: Array<{ name: string; value: string }>;
}

function scryptKey(passphrase: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(passphrase.normalize("NFKC"), salt, 32, opts, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}

/** Contracts §31: `LKUPKEYS1\n` + JSON; scrypt of the passphrase opens `data` with AES-256-GCM. */
async function decryptKeys(text: string, passphrase: string): Promise<KeysPayload> {
  expect(text.startsWith("LKUPKEYS1\n"), "the keys file's magic line").toBe(true);
  const file = JSON.parse(text.slice("LKUPKEYS1\n".length)) as KeysFile;
  expect(file.kdf).toMatchObject({ name: "scrypt", N: 32768, r: 8, p: 1 });
  expect(file.cipher.name).toBe("aes-256-gcm");
  const { N, r, p } = file.kdf;
  const key = await scryptKey(passphrase, Buffer.from(file.kdf.salt, "base64"), {
    N,
    r,
    p,
    maxmem: 256 * N * r * p,
  });
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(file.cipher.iv, "base64"));
  decipher.setAuthTag(Buffer.from(file.cipher.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(file.data, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plain) as KeysPayload;
}

/** `sha256:<base64>` of the certificate's SubjectPublicKeyInfo: what phones pin (plan 5.3). */
function spkiFingerprint(pem: string): string {
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return `sha256:${createHash("sha256").update(spki).digest("base64")}`;
}

interface Backups {
  target: string | null;
  last_copy_at: number | null;
  last_copy_error: string | null;
  last_snapshot_at: number | null;
  keys_saved_at: number | null;
}

test.describe("4.3 item 9 — the admin sees the server's health and backups and saves the recovery keys", () => {
  test("version, health, journal, nightly snapshot, copy folder, keys never saved → saved and decrypted", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const p = pilot();
    const health = await p.stand.expect<HealthResponse>("GET", "/api/health");
    const copies = mkdtempSync(join(tmpdir(), "lkup-pilot-copies-"));
    const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
    const { context, page } = await browserFor(browser, p, adminId);
    try {
      await page.goto("/settings/server");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Server", {
        timeout: 20_000,
      });

      // Version and health: the board and the footer agree with /api/health.
      const board = page.locator(".server__board");
      await expect(board.getByText(health.version, { exact: true })).toBeVisible();
      await expect(page.locator(".health")).toHaveAttribute("data-status", "ok");
      await expect(page.locator(".health")).toContainText(`v${health.version}`);
      await expect(page.getByTestId("server-fingerprint")).toHaveText(health.fingerprint);
      // The journal readout: exported up to #N, and how many operations wait.
      await expect(page.getByTestId("journal-cell")).toContainText(/#\d+, \d+ s ago/, {
        timeout: 20_000,
      });
      await expect(page.getByTestId("journal-cell")).toContainText(/\d+ operations waiting/);

      // The nightly snapshot: the next one is scheduled.
      const nightly = page.getByTestId("nightly-snapshot");
      await expect(nightly).toContainText("Next nightly snapshot");
      await expect(nightly.locator("dd").nth(1)).toHaveText(/\d/);

      // Recovery keys have never been saved on this server.
      await expect(page.getByTestId("keys-never-saved")).toHaveText(
        "Recovery keys have never been saved",
      );

      // The folder of the backup copies: set it, and the server makes its first copy there.
      const choose = page
        .getByTestId("backup-copies")
        .getByRole("button", { name: "Choose a folder…" });
      if ((await choose.count()) > 0) {
        await choose.click();
        const dialog = page.getByTestId("backup-target-dialog");
        await dialog.getByLabel("Folder on the server").fill(copies);
        await dialog.getByRole("button", { name: "Save" }).click();
        await expect(dialog).toHaveCount(0);
      } else {
        // macOS: the desktop app keeps the copies; the server still honours a folder set by API.
        await expect(page.getByTestId("backup-copies")).toContainText(
          "On a Mac the LineKeeper Up app",
        );
        await adminCall(p, "PUT", "/api/admin/backup/target", { path: copies });
      }
      await expect
        .poll(
          async () => {
            const info = await adminCall<{ backups: Backups }>(p, "GET", "/api/admin/server");
            return info.backups.last_copy_at !== null || info.backups.last_copy_error;
          },
          { timeout: 60_000, message: "the first copy never finished" },
        )
        .toBe(true);
      const copyDir = join(copies, "LineKeeper Up Backups", health.instance_id);
      expect(existsSync(join(copyDir, "manifest.json")), "the copy's manifest").toBe(true);
      await page.getByRole("button", { name: "Refresh" }).click();
      await expect(page.getByTestId("backup-target")).toHaveText(copies);
      await expect(page.getByTestId("backup-copies")).not.toContainText("not yet");
      await expect(nightly.locator("dd").first()).not.toHaveText("none yet");

      // Save the recovery keys: passphrase twice, a download.
      await page.getByRole("button", { name: "Save recovery keys…" }).click();
      const dialog = page.getByTestId("recovery-keys-dialog");
      await dialog.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
      await dialog.getByLabel("Repeat the passphrase").fill(PASSPHRASE);
      const downloading = page.waitForEvent("download");
      await dialog.getByRole("button", { name: "Save the file" }).click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(`lkup-keys-${health.instance_id}.lkupkeys`);
      const text = readFileSync(await download.path(), "utf8");
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId("keys-saved")).toContainText("Recovery keys saved");
      await expect(page.getByTestId("keys-never-saved")).toHaveCount(0);

      // The file opens with the passphrase, not without it, and holds this server's identity.
      await expect(decryptKeys(text, "not the passphrase")).rejects.toThrow();
      const keys = await decryptKeys(text, PASSPHRASE);
      expect(keys.instance_id).toBe(health.instance_id);
      expect(Date.parse(keys.created_at)).toBeGreaterThan(Date.now() - 10 * 60_000);
      const file = (name: keyof KeysPayload["files"]) =>
        Buffer.from(keys.files[name], "base64").toString("utf8");
      expect(spkiFingerprint(file("ca.crt")), "the CA the phones pin").toBe(health.fingerprint);
      expect(JSON.parse(file("config.json"))).toMatchObject({ instance_id: health.instance_id });
      expect(file("ca.key")).toContain("PRIVATE KEY");
      expect(keys.files["instance.key"].length).toBeGreaterThan(0);
      expect(Array.isArray(keys.server_secrets)).toBe(true);
      const info = await adminCall<{ backups: Backups }>(p, "GET", "/api/admin/server");
      expect(info.backups.keys_saved_at).not.toBeNull();
    } finally {
      await adminCall(p, "PUT", "/api/admin/backup/target", { path: null }).catch(() => undefined);
      await context.close();
      rmSync(copies, { recursive: true, force: true });
    }
  });
});
