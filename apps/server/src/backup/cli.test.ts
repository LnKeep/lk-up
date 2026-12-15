// Contracts §31: `lkup backup --profile snapshot|full|keys` and `lkup restore-keys` of the server
// binary, driven through `runCli` like the binary's `main()`, on temporary data directories only.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type CliIo, runCli } from "@lkup/cli";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrap } from "../bootstrap.ts";
import { openDatabase } from "../db/open.ts";
import { createTestServer } from "../sync/testkit.ts";
import { installedDataDir, resolveCliDataDir, runBackup, runRestoreKeys } from "./cli.ts";
import { COPY_FOLDER } from "./copier.ts";
import { decryptKeys, KEY_FILES, readKeysSavedAt } from "./keys.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-cli-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PASS = "a long enough passphrase";

function makeIo(overrides: Partial<CliIo> = {}) {
  let out = "";
  let err = "";
  const io: CliIo = {
    stdout: {
      write: (c) => {
        out += c;
      },
    },
    stderr: {
      write: (c) => {
        err += c;
      },
    },
    env: {},
    cwd: tempDir(),
    platform: process.platform,
    ...overrides,
  };
  return { io, out: () => out, err: () => err };
}

const run = (argv: string[], io: CliIo) =>
  runCli(argv, io, { backup: runBackup, restoreKeys: runRestoreKeys });

/** A stopped server's data directory: bootstrap's keys and a database with its seed. */
async function serverDir(): Promise<{ dir: string; instanceId: string }> {
  const dir = tempDir();
  const boot = await bootstrap(dir, { hostname: "plant-pc", lanIps: ["192.168.1.20"] });
  const s = await createTestServer({ dir, instanceId: boot.instanceId });
  s.runtime.audit({ what: "snapshot", detail: {} });
  s.runtime.db.run(
    "INSERT INTO server_secret (name, value) VALUES ('telegram_bot_token', '123:abc')",
  );
  s.close();
  return { dir, instanceId: boot.instanceId };
}

describe("lkup backup --profile keys / lkup restore-keys (contracts §31)", () => {
  it("writes the keys file, records it, and restores it into a fresh data directory", async () => {
    const { dir, instanceId } = await serverDir();
    const { io, out } = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    const file = join(io.cwd, "keys.lkupkeys");
    expect(await run(["backup", "--profile", "keys", "--data-dir", dir, "--to", file], io)).toBe(0);
    expect(out()).toContain(`Recovery keys written to ${file}.`);
    const payload = await decryptKeys(readFileSync(file, "utf8"), PASS);
    expect(payload.instance_id).toBe(instanceId);
    for (const name of KEY_FILES) {
      expect(Buffer.from(payload.files[name], "base64")).toEqual(readFileSync(join(dir, name)));
    }
    expect(payload.server_secrets).toEqual([{ name: "telegram_bot_token", value: "123:abc" }]);
    const db = await openDatabase(join(dir, "lkup.db"), { readonly: true });
    expect(readKeysSavedAt(db)).toEqual(expect.any(Number));
    db.close();
    const audit = await openDatabase(join(dir, "audit.db"), { readonly: true });
    expect(
      audit.get<{ detail: string }>("SELECT detail FROM audit WHERE what = 'keys_exported'")
        ?.detail,
    ).toContain('"via":"cli"');
    audit.close();

    // New hardware before the server's first start: the keys come back, same instance.
    const fresh = join(tempDir(), "data");
    const restore = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    expect(await run(["restore-keys", file, "--data-dir", fresh], restore.io)).toBe(0);
    expect(restore.out()).toContain(`Keys of instance ${instanceId} restored`);
    for (const name of KEY_FILES) {
      expect(readFileSync(join(fresh, name))).toEqual(readFileSync(join(dir, name)));
    }
    // The server starts on them as the same instance with the same CA.
    const again = await bootstrap(fresh, { hostname: "new-pc", lanIps: ["192.168.1.30"] });
    expect(again.instanceId).toBe(instanceId);
    expect(again.firstRun).toBe(false);
    expect(again.tls.caCertPem).toBe(readFileSync(join(dir, "ca.crt"), "utf8"));
  });

  it("asks on the terminal (twice to write), refuses a wrong passphrase and a short one", async () => {
    const { dir } = await serverDir();
    const typed: string[] = [];
    const answers = [PASS, PASS];
    const { io } = makeIo({
      readSecret: async (prompt) => {
        typed.push(prompt);
        return answers.shift() ?? null;
      },
    });
    const file = join(io.cwd, "k.lkupkeys");
    expect(await run(["backup", "--profile", "keys", "--data-dir", dir, "--to", file], io)).toBe(0);
    expect(typed).toEqual([
      "Passphrase for the keys file (12 characters or more): ",
      "Type the passphrase again: ",
    ]);
    const differ = makeIo({
      readSecret: async (p) => (p.startsWith("Type") ? "something else!" : PASS),
    });
    expect(await run(["backup", "--profile", "keys", "--data-dir", dir], differ.io)).toBe(1);
    expect(differ.err()).toContain("the two passphrases differ");
    const short = makeIo({ env: { LKUP_KEYS_PASSPHRASE: "too short" } });
    expect(await run(["backup", "--profile", "keys", "--data-dir", dir], short.io)).toBe(1);
    expect(short.err()).toContain("12 characters or more");
    const noTty = makeIo();
    expect(await run(["backup", "--profile", "keys", "--data-dir", dir], noTty.io)).toBe(1);
    expect(noTty.err()).toContain("set LKUP_KEYS_PASSPHRASE");

    const wrong = makeIo({ readSecret: async () => "not the passphrase" });
    expect(await run(["restore-keys", file, "--data-dir", join(tempDir(), "d")], wrong.io)).toBe(1);
    expect(wrong.err()).toContain("wrong passphrase");
    const garbage = join(tempDir(), "garbage.lkupkeys");
    writeFileSync(garbage, "hello");
    const invalid = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    expect(
      await run(["restore-keys", garbage, "--data-dir", join(tempDir(), "d")], invalid.io),
    ).toBe(1);
    expect(invalid.err()).toContain("not a LineKeeper Up keys file");
  });

  it("refuses another instance's data directory without --force, and a running server", async () => {
    const a = await serverDir();
    const b = await serverDir();
    const { io } = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    const file = join(io.cwd, "a.lkupkeys");
    expect(await run(["backup", "--profile", "keys", "--data-dir", a.dir, "--to", file], io)).toBe(
      0,
    );
    const caB = readFileSync(join(b.dir, "ca.key"));

    const refused = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    expect(await run(["restore-keys", file, "--data-dir", b.dir], refused.io)).toBe(1);
    expect(refused.err()).toContain(`holds the keys of another instance (${b.instanceId})`);
    expect(readFileSync(join(b.dir, "ca.key"))).toEqual(caB);

    // A server running on it (its pid file names a live process): refused before anything.
    writeFileSync(join(b.dir, "server.pid"), `${process.ppid}\n`);
    const running = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    expect(await run(["restore-keys", file, "--data-dir", b.dir, "--force"], running.io)).toBe(1);
    expect(running.err()).toContain("the server is running");
    rmSync(join(b.dir, "server.pid"));

    const forced = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    expect(await run(["restore-keys", file, "--data-dir", b.dir, "--force"], forced.io)).toBe(0);
    expect(forced.out()).toContain("were moved to");
    expect(forced.out()).toContain(`lkup.db still holds instance ${b.instanceId}'s data`);
    expect(forced.out()).toContain("belongs to another instance");
    expect(readFileSync(join(b.dir, "ca.key"))).toEqual(readFileSync(join(a.dir, "ca.key")));
    const aside = readdirSync(b.dir).find((n) => n.startsWith("keys-replaced-"));
    expect(aside).toBeDefined();
    expect(readFileSync(join(b.dir, aside as string, "ca.key"))).toEqual(caB);
  });

  it("puts the server secrets back into a database of the same instance", async () => {
    const { dir } = await serverDir();
    const { io } = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    const file = join(io.cwd, "k.lkupkeys");
    expect(await run(["backup", "--profile", "keys", "--data-dir", dir, "--to", file], io)).toBe(0);
    const db = await openDatabase(join(dir, "lkup.db"));
    db.run("DELETE FROM server_secret WHERE name = 'telegram_bot_token'");
    db.close();
    const restore = makeIo({ env: { LKUP_KEYS_PASSPHRASE: PASS } });
    expect(await run(["restore-keys", file, "--data-dir", dir], restore.io)).toBe(0);
    expect(restore.out()).toContain("were already in place");
    expect(restore.out()).toContain("1 server secret(s) restored into lkup.db");
    const after = await openDatabase(join(dir, "lkup.db"), { readonly: true });
    expect(after.get("SELECT value FROM server_secret WHERE name = 'telegram_bot_token'")).toEqual({
      value: "123:abc",
    });
    after.close();
  });
});

describe("lkup backup --profile snapshot / full (contracts §31)", () => {
  it("snapshot: the nightly snapshot by hand, with its manifest", async () => {
    const { dir, instanceId } = await serverDir();
    const { io, out } = makeIo();
    expect(await run(["backup", "--profile", "snapshot", "--data-dir", dir], io)).toBe(0);
    const names = readdirSync(join(dir, "backups", "snapshots"));
    const db = names.find((n) => n.startsWith("auto-") && n.endsWith(".db"));
    expect(db).toBeDefined();
    const manifest = JSON.parse(
      readFileSync(
        join(dir, "backups", "snapshots", (db as string).replace(/\.db$/, ".json")),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({ file: db, instance_id: instanceId, seq_high: 5 });
    expect(out()).toContain("Snapshot written:");
    const bad = makeIo();
    expect(await run(["backup", "--profile", "snapshot", "--to", "/tmp/x"], bad.io)).toBe(2);
  });

  it("full: a snapshot when none is fresh, then the copy; the folder of Settings is the default", async () => {
    const { dir, instanceId } = await serverDir();
    const target = tempDir();
    const { io, out } = makeIo();
    expect(await run(["backup", "--profile", "full", "--data-dir", dir, "--to", target], io)).toBe(
      0,
    );
    expect(out()).toContain("Snapshot written:");
    expect(out()).toContain(`Copied to ${join(target, COPY_FOLDER, instanceId)}`);
    const dest = join(target, COPY_FOLDER, instanceId);
    expect(existsSync(join(dest, "manifest.json"))).toBe(true);
    expect(existsSync(join(dest, "audit", "audit.db"))).toBe(true);
    // The snapshot is fresh now: the second run only copies.
    const second = makeIo();
    expect(
      await run(["backup", "--profile", "full", "--data-dir", dir, "--to", target], second.io),
    ).toBe(0);
    expect(second.out()).not.toContain("Snapshot written:");
    // Without --to and without a folder set: refused.
    const none = makeIo();
    expect(await run(["backup", "--profile", "full", "--data-dir", dir], none.io)).toBe(1);
    expect(none.err()).toContain("no copy folder");
    // Not a server's data directory.
    const empty = makeIo();
    expect(await run(["backup", "--profile", "full", "--data-dir", tempDir()], empty.io)).toBe(1);
    expect(empty.err()).toContain("config.json is missing");
  });
});

describe("the data directory of the CLI", () => {
  it("--data-dir, LKUP_DATA_DIR, the installed server's, else what serve would pick", () => {
    // The code builds host paths with node:path, so on Windows "/work/rel/data" is "C:\work\rel\data":
    // compare the resolved forms, which are the same text on POSIX.
    const same = (actual: string, expected: string) =>
      expect(resolve(actual)).toBe(resolve(expected));
    const io = { env: {}, cwd: "/work", platform: "linux" };
    same(resolveCliDataDir("rel/data", io), "/work/rel/data");
    same(resolveCliDataDir(undefined, { ...io, env: { LKUP_DATA_DIR: "/srv/lkup" } }), "/srv/lkup");
    same(
      resolveCliDataDir(undefined, io, {
        home: "/home/me",
        exists: (p) => resolve(p) === resolve("/var/lib/lkup/config.json"),
      }),
      "/var/lib/lkup",
    );
    const none = { home: "/home/me", exists: () => false };
    same(resolveCliDataDir(undefined, io, { ...none, isWritable: () => true }), "/work/data");
    expect(resolveCliDataDir(undefined, io, { ...none, isWritable: () => false })).toMatch(
      /[\\/]lkup$/,
    );
    expect(installedDataDir("win32", { ProgramData: "C:\\ProgramData" }, "C:\\Users\\me")).toBe(
      join("C:\\ProgramData", "LineKeeper Up"),
    );
    same(installedDataDir("darwin", {}, "/Users/me"), "/Users/me/Library/Application Support/lkup");
  });
});
