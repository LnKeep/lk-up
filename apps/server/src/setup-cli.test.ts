// Contracts §197: `lkup setup` against the real app — the pairing with the first invite (the file
// disappears, the station node 0600 under $HOME/.config), `--check`'s report, the eight steps written
// through the admin API with the answers typed, a second pass that finds everything done once a phone
// is connected and the first task finished, and a revoked station that pairs again with a fresh key.

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliIo, type CommandRunner, runCli } from "@lkup/cli";
import { afterEach, describe, expect, it } from "vitest";
import { createSetupClient, loadStation, qrLines, stationPath } from "./setup-cli.ts";
import { createTestServer, FIRST_INVITE, pairClient, type TestServer } from "./sync/testkit.ts";

/** Any PEM: the test app verifies nothing (the client hands it to Bun's `tls.ca`, which `app.request` ignores). */
const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----\n";

const servers: TestServer[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function world() {
  const s = await createTestServer({
    serverInfo: {
      dataDir: "/var/lib/lkup",
      san: [
        { type: "dns", value: "plant-pc" },
        { type: "ip", value: "192.168.1.20" },
        { type: "ip", value: "127.0.0.1" },
      ],
      port: 8420,
      host: "0.0.0.0",
    },
  });
  servers.push(s);
  writeFileSync(join(s.dir, "ca.crt"), CA_PEM);
  const home = mkdtempSync(join(tmpdir(), "lkup-setup-home-"));
  dirs.push(home);
  return { s, home };
}

function terminal(lines: string[], secrets: string[] = []) {
  const prompts: string[] = [];
  return {
    prompts,
    readLine: async (prompt: string) => {
      prompts.push(prompt);
      return lines.length > 0 ? (lines.shift() as string) : "";
    },
    readSecret: async () => (secrets.length > 0 ? (secrets.shift() as string) : ""),
  };
}

const systemctl: CommandRunner = async (command, args) => {
  if (command === "systemctl" && args[0] === "is-active")
    return { code: 0, stdout: "active\n", stderr: "" };
  return { code: 0, stdout: "loaded\n", stderr: "" };
};

function makeIo(s: TestServer, home: string, extra: Partial<CliIo> = {}) {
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
    env: { HOME: home, LKUP_TRUST_ANCHOR: join(home, "anchor.crt") },
    cwd: s.dir,
    platform: "linux",
    uid: 0,
    run: systemctl,
    // The client speaks to the app in process: a full URL goes through `app.request`.
    fetch: ((url: string | URL | Request, init?: RequestInit) =>
      s.app.request(
        typeof url === "string" ? url : url instanceof URL ? url.toString() : url,
        init,
      )) as typeof fetch,
    ...extra,
  };
  return { io, out: () => out, err: () => err };
}

async function setup(s: TestServer, home: string, args: string[], extra: Partial<CliIo> = {}) {
  const run = makeIo(s, home, extra);
  const code = await runCli(["setup", ...args, "--data-dir", s.dir], run.io, {
    setupClient: createSetupClient,
  });
  return { code, out: run.out(), err: run.err() };
}

describe("lkup setup against the real app (contracts §197)", () => {
  it("--check pairs with the first invite, keeps the station node 0600, and reports the eight states", async () => {
    const { s, home } = await world();
    expect(existsSync(join(s.dir, "first-invite.txt"))).toBe(true);
    const res = await setup(s, home, ["--check"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(1);
    expect(res.out).toContain(`Paired as admin (node `);
    expect(res.out).toContain('"Linux PC · ');
    expect(res.out).toMatch(/1\. Server\s+done/);
    expect(res.out).toMatch(/2\. Certificate\s+todo/);
    expect(res.out).toMatch(/3\. Administrator\s+todo\s+no email, no password/);
    expect(res.out).toMatch(/4\. Plant\s+todo\s+LineKeeper Up/);
    expect(res.out).toMatch(/8\. Backup & finish\s+todo\s+no snapshot, not finished/);
    expect(existsSync(join(s.dir, "first-invite.txt"))).toBe(false);
    const path = stationPath({ HOME: home }, home);
    expect(path).toBe(join(home, ".config", "linekeeper-up", "station-node.json"));
    const node = loadStation(join(home, ".config", "linekeeper-up"));
    expect(node?.token).toBeTruthy();
    expect(node?.person_id).toBeTruthy();
    expect(node?.instance_id).toBe(s.instanceId);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    // The node is a station the server lists, labelled with this PC's name.
    const station = s.runtime.listNodes().find((n) => n.node_id === node?.node_id);
    expect(station?.kind).toBe("station");
    expect(station?.label?.startsWith("Linux PC · ")).toBe(true);
    // A second --check reuses the session: no new pairing, no invite needed.
    const again = await setup(s, home, ["--check"]);
    expect(again.code).toBe(1);
    expect(again.out).toContain("This PC is paired as admin");
    expect(s.runtime.listNodes().filter((n) => n.kind === "station")).toHaveLength(1);
  });

  it("walks the steps with typed answers; everything lands on the server; a phone and the first task close the rest", async () => {
    const { s, home } = await world();
    const tty = terminal(
      [
        "n", // 2. the CA into the stores: no
        "ann@plant.example", // 3. email
        "Acme Plastics", // 4. organization
        "Main plant", // 4. site
        "Europe/Madrid", // 4. time zone
        "Max Manager", // 5.
        "max@plant.example",
        "Tom Tech",
        "",
        "s", // 6. skip the phone
        "s", // 7. skip the first task
        "y", // 8. finish
      ],
      ["correct horse battery", "correct horse battery"],
    );
    const res = await setup(s, home, [], { readLine: tty.readLine, readSecret: tty.readSecret });
    expect(res.err).toBe("");
    expect(res.code).toBe(1);
    expect(res.out).toContain("Step 3 of 8 — Administrator");
    expect(res.out).toContain("Password set.");
    expect(res.out).toContain("Plant: Acme Plastics, site Main plant, time zone Europe/Madrid.");
    expect(res.out).toContain("Manager Max Manager added.");
    expect(res.out).toContain("Technician Tom Tech added.");
    expect(res.out).toContain(
      "the address https://192.168.1.20:8420/ on the Connect screen, the code ",
    );
    expect(res.out).toMatch(/Created WO-\d+ "Check in from your phone" for Tom Tech\./);
    expect(res.out).toContain("Snapshot written:");
    expect(res.out).toContain("Finished.");
    expect(res.out).toContain("5 of 8 done; run lkup setup again for the rest.");

    const node = loadStation(join(home, ".config", "linekeeper-up"));
    const people = s.runtime.listPeople();
    const admin = people.find((p) => p.person_id === node?.person_id);
    expect(admin?.email).toBe("ann@plant.example");
    expect(admin?.has_password).toBe(true);
    expect(s.runtime.hasPassword(admin?.person_id ?? "")).toBe(true);
    const manager = people.find((p) => p.role === "manager");
    const technician = people.find((p) => p.role === "technician");
    expect(manager?.name).toBe("Max Manager");
    expect(manager?.email).toBe("max@plant.example");
    expect(technician?.name).toBe("Tom Tech");
    const org = [...s.runtime.authority.store.editable.values()].find((e) => e.entity === "org");
    expect(org?.fields.name).toBe("Acme Plastics");
    expect(org?.fields.setup_completed_at).toBeTypeOf("number");
    const site = [...s.runtime.authority.store.editable.values()].find((e) => e.entity === "site");
    expect(site?.fields.name).toBe("Main plant");
    expect(site?.fields.timezone).toBe("Europe/Madrid");
    expect(node?.setup_task_id).toBeTruthy();
    expect(readdirSync(join(s.dir, "backups", "snapshots")).some((f) => f.endsWith(".db"))).toBe(
      true,
    );

    // The phone connects with the invite of step 6 and finishes the task; the anchor holds the CA.
    const invite = await s.runtime.createInvite(
      technician?.person_id ?? "",
      86_400_000,
      undefined,
      admin?.person_id,
    );
    await pairClient(s, invite.code, "phone", "Tom's iPhone");
    const taskId = node?.setup_task_id ?? "";
    // As the phone does it: Start, then Done (the status machine allows no open → done).
    for (const status of ["in_progress", "done"]) {
      s.clock.advance(1000);
      const moved = await s.runtime.instanceOps([
        {
          entity: "work_order",
          entity_id: taskId,
          kind: "update",
          payload: { status, updated_at: s.clock.now() },
        },
      ]);
      expect(moved.rejected, JSON.stringify(moved.rejected)).toEqual([]);
    }
    writeFileSync(join(home, "anchor.crt"), CA_PEM);
    const check = await setup(s, home, ["--check"]);
    expect(check.code).toBe(0);
    expect(check.out).toContain("Every step is done.");
    expect(check.out).toMatch(/6\. Phone\s+done/);
    expect(check.out).toMatch(/7\. First task\s+done\s+first task done/);
  });

  it("a revoked station pairs again with a fresh key, and refuses without an invite", async () => {
    const { s, home } = await world();
    expect((await setup(s, home, ["--check"])).code).toBe(1);
    const before = loadStation(join(home, ".config", "linekeeper-up"));
    expect(s.runtime.revokeNode(before?.node_id ?? "")).toBe(true);
    const quiet = await setup(s, home, ["--check"]);
    expect(quiet.code).toBe(1);
    expect(quiet.out).toContain("The server no longer accepts this PC's session: pairing again.");
    expect(quiet.err).toContain("--invite XXXX-XXXX");
    const after = loadStation(join(home, ".config", "linekeeper-up"));
    expect(after?.token).toBeNull();
    expect(after?.node_id).not.toBe(before?.node_id);
    // With a new invite for the administrator it pairs again.
    const invite = await s.runtime.createInvite(
      before?.person_id ?? "",
      86_400_000,
      undefined,
      before?.person_id ?? undefined,
    );
    const again = await setup(s, home, ["--check", "--invite", invite.code]);
    expect(again.code).toBe(1);
    expect(again.out).toContain("Paired as admin");
    expect(loadStation(join(home, ".config", "linekeeper-up"))?.token).toBeTruthy();
    expect(FIRST_INVITE).toBe("AAAA-BBBB");
  });

  it("qrLines draws a QR with a light quiet zone, half-block rows", () => {
    const lines = qrLines(
      "lkup://connect?url=https%3A%2F%2F192.168.1.20%3A8420&fp=sha256%3Ax&id=01ABC",
    );
    expect(lines.length).toBeGreaterThan(10);
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
    expect(lines[0]?.startsWith("█")).toBe(true);
    expect(lines.some((l) => l.includes(" ") || l.includes("▄") || l.includes("▀"))).toBe(true);
  });
});
