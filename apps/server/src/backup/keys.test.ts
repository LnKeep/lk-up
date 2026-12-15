// Contracts §31: the keys file — scrypt + AES-256-GCM round trip, a wrong passphrase, files that
// are not keys files, and putting keys back into a data directory (another instance refused
// without force; replaced keys moved aside, never deleted).

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectKeys,
  decryptKeys,
  encryptKeys,
  installKeys,
  KEY_FILES,
  KEYS_MAGIC,
  KeysError,
  type KeysPayload,
  keysFileName,
  passphraseProblem,
} from "./keys.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-keys-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ID_A = "01MJG2TZ80HYYDWZ3B3XGB2HVB";
const ID_B = "01MJG2TZ80HYYDWZ3B3XGB2HVC";
const PASS = "correct horse battery staple";

function fakeDataDir(instanceId: string, tag: string): string {
  const dir = tempDir();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ v: 1, instance_id: instanceId }));
  writeFileSync(join(dir, "instance.key"), `{"key":"${tag}"}`);
  writeFileSync(join(dir, "ca.key"), `ca key ${tag}`);
  writeFileSync(join(dir, "ca.crt"), `ca cert ${tag}`);
  return dir;
}

async function errorOf(p: Promise<unknown>): Promise<KeysError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof KeysError) return err;
    throw err;
  }
  throw new Error("expected a KeysError");
}

describe("keys file (contracts §31)", () => {
  it("round trip: the file format, and the same payload back with the passphrase", async () => {
    const dir = fakeDataDir(ID_A, "a");
    const payload = collectKeys(dir, ID_A, null, Date.parse("2027-01-02T03:04:05Z"));
    expect(payload.created_at).toBe("2027-01-02T03:04:05.000Z");
    expect(Buffer.from(payload.files["ca.key"], "base64").toString()).toBe("ca key a");
    const text = await encryptKeys(payload, PASS);
    expect(text.startsWith(KEYS_MAGIC)).toBe(true);
    const file = JSON.parse(text.slice(KEYS_MAGIC.length)) as Record<
      string,
      Record<string, unknown>
    >;
    expect(file.kdf).toMatchObject({ name: "scrypt", N: 32768, r: 8, p: 1 });
    expect(Buffer.from(String(file.kdf?.salt), "base64")).toHaveLength(16);
    expect(file.cipher).toMatchObject({ name: "aes-256-gcm" });
    expect(Buffer.from(String(file.cipher?.iv), "base64")).toHaveLength(12);
    expect(Buffer.from(String(file.cipher?.tag), "base64")).toHaveLength(16);
    expect(text).not.toContain("ca key a");
    expect(await decryptKeys(text, PASS)).toEqual(payload);
    // NFKC: the same passphrase typed with a composed or a decomposed accent opens it.
    const accented = await encryptKeys(payload, "café au lait, no sugar");
    expect((await decryptKeys(accented, "café au lait, no sugar")).instance_id).toBe(ID_A);
    // Two files of the same keys differ (fresh salt and IV).
    expect(await encryptKeys(payload, PASS)).not.toBe(text);
    expect(keysFileName(ID_A)).toBe(`lkup-keys-${ID_A}.lkupkeys`);
  });

  it("a wrong passphrase or a changed byte is bad_passphrase; other files are invalid_keys_file", async () => {
    const payload = collectKeys(fakeDataDir(ID_A, "a"), ID_A, null, 0);
    const text = await encryptKeys(payload, PASS);
    expect((await errorOf(decryptKeys(text, "correct horse battery stapler"))).code).toBe(
      "bad_passphrase",
    );
    const file = JSON.parse(text.slice(KEYS_MAGIC.length)) as { data: string };
    const data = Buffer.from(file.data, "base64");
    data[0] = (data[0] ?? 0) ^ 1;
    const tampered = `${KEYS_MAGIC}${JSON.stringify({ ...file, data: data.toString("base64") })}`;
    expect((await errorOf(decryptKeys(tampered, PASS))).code).toBe("bad_passphrase");
    for (const bad of [
      "hello",
      `${KEYS_MAGIC}not json`,
      `${KEYS_MAGIC}${JSON.stringify({ ...file, kdf: { name: "pbkdf2" } })}`,
      // A crafted file asking scrypt for gigabytes is refused before any work.
      `${KEYS_MAGIC}${JSON.stringify({ ...file, kdf: { ...(JSON.parse(text.slice(KEYS_MAGIC.length)).kdf as object), N: 2 ** 24 } })}`,
    ]) {
      expect((await errorOf(decryptKeys(bad, PASS))).code, bad.slice(0, 30)).toBe(
        "invalid_keys_file",
      );
    }
  });

  it("passphrases of 12 characters or more; missing files are named", async () => {
    expect(passphraseProblem("eleven chars")).toBeNull();
    expect(passphraseProblem("elevenchars")).toBe("passphrase_too_short");
    expect(passphraseProblem("x".repeat(1025))).toBe("passphrase_too_long");
    const payload = collectKeys(fakeDataDir(ID_A, "a"), ID_A, null, 0);
    expect((await errorOf(encryptKeys(payload, "short"))).code).toBe("passphrase_too_short");
    const partial = fakeDataDir(ID_A, "a");
    rmSync(join(partial, "ca.key"));
    rmSync(join(partial, "instance.key"));
    let caught: unknown;
    try {
      collectKeys(partial, ID_A, null, 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(KeysError);
    expect((caught as KeysError).code).toBe("keys_missing");
    expect((caught as KeysError).missing).toEqual(["instance.key", "ca.key"]);
  });

  it("installKeys: an empty directory, the same instance, another one only with force", async () => {
    const payload: KeysPayload = collectKeys(fakeDataDir(ID_A, "a"), ID_A, null, 0);
    const now = Date.parse("2027-02-03T04:05:06Z");
    // A fresh machine: the data directory does not exist yet.
    const fresh = join(tempDir(), "data");
    expect(installKeys(payload, fresh, { force: false, now })).toEqual({
      written: [...KEY_FILES],
      movedAside: null,
      replacedInstance: null,
    });
    for (const name of KEY_FILES) {
      expect(readFileSync(join(fresh, name))).toEqual(Buffer.from(payload.files[name], "base64"));
    }
    expect(readdirSync(fresh).filter((n) => n.includes("partial"))).toEqual([]);
    // Again: already in place.
    expect(installKeys(payload, fresh, { force: false, now })).toMatchObject({ written: [] });

    // A server installed fresh on new hardware (another instance): refused, then forced.
    const other = fakeDataDir(ID_B, "b");
    expect(installKeys(payload, other, { force: false, now })).toEqual({
      error: "instance_mismatch",
      current: ID_B,
    });
    expect(readFileSync(join(other, "ca.key"), "utf8")).toBe("ca key b");
    const forced = installKeys(payload, other, { force: true, now });
    expect(forced).toEqual({
      written: [...KEY_FILES],
      movedAside: join(other, "keys-replaced-2027-02-03T04-05-06.000Z"),
      replacedInstance: ID_B,
    });
    expect(readFileSync(join(other, "ca.key"), "utf8")).toBe("ca key a");
    const aside = join(other, "keys-replaced-2027-02-03T04-05-06.000Z");
    expect(readdirSync(aside).sort()).toEqual([...KEY_FILES].sort());
    expect(readFileSync(join(aside, "ca.key"), "utf8")).toBe("ca key b");
    expect(JSON.parse(readFileSync(join(other, "config.json"), "utf8")).instance_id).toBe(ID_A);
    // Only the files that differ move: the same instance with a regenerated CA certificate.
    const same = fakeDataDir(ID_A, "a");
    mkdirSync(join(same, "backups"));
    writeFileSync(join(same, "ca.crt"), "a newer certificate");
    const partialMove = installKeys(payload, same, { force: false, now: now + 1000 });
    expect(partialMove).toMatchObject({ written: ["ca.crt"], replacedInstance: null });
    expect(existsSync(join(same, "keys-replaced-2027-02-03T04-05-07.000Z", "ca.crt"))).toBe(true);
  });
});
