// `lkup setup` (contracts §197): the wizard against a fake server client — the pairing with the first
// invite, `--check`, every step's prompts, defaults and writes, the resume at the first open step,
// `--step`, a cancel, the service start of step 1. The fake keeps the plant in memory and answers as
// the admin API does; nothing here opens a socket.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandRunner, RunResult } from "../src/index.ts";
import {
  type AdminPerson,
  type NewPerson,
  type NewWorkOrder,
  type PairOutcome,
  type PlantInfo,
  type PlantPatch,
  runCli,
  type SetupClient,
  type WorkOrderSummary,
} from "../src/index.ts";
import { makeIo } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CA = "-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----\n";

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-setup-"));
  dirs.push(dir);
  writeFileSync(join(dir, "ca.crt"), CA);
  return dir;
}

/** The plant as the fake server holds it. */
class FakeClient implements SetupClient {
  baseUrl = "https://127.0.0.1:8420";
  label = "Linux PC · test";
  healthy = true;
  token: string | null = null;
  refuseToken = false;
  invite: string | null = "AAAA-BBBB";
  usedInvites: string[] = [];
  plantPeople: AdminPerson[] = [
    {
      person_id: "01ADMIN",
      name: "Admin",
      email: null,
      role: "admin",
      site_ids: ["01SITE"],
      created_at: 1,
      has_password: false,
      has_pin: false,
      nodes: [],
    },
  ];
  passwords = new Map<string, string>();
  plantInfo: PlantInfo = {
    org: { id: "01ORG", name: "LineKeeper Up", currency: null, setup_completed_at: null },
    sites: [
      {
        id: "01SITE",
        name: "Main site",
        code: null,
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
      },
    ],
  };
  orders: WorkOrderSummary[] = [];
  snapshots: string[] = [];
  invitesIssued: { person_id: string; code: string }[] = [];
  taskId: string | null = null;
  pairs: string[] = [];
  qrCalls: string[] = [];
  private seq = 0;

  constructor(public dataDir: string) {}

  async health() {
    return this.healthy
      ? { version: "0.18.1", instance_id: "01INST", fingerprint: "sha256:fp" }
      : null;
  }
  lastError() {
    return this.healthy ? null : "connection refused";
  }
  firstInvite() {
    return this.invite;
  }
  paired() {
    return this.token !== null;
  }
  async pair(code: string): Promise<PairOutcome> {
    this.pairs.push(code);
    if (code !== "AAAA-BBBB" && code !== "CCCC-DDDD") return { ok: false, error: "invite_invalid" };
    if (this.usedInvites.includes(code)) return { ok: false, error: "invite_invalid" };
    this.usedInvites.push(code);
    if (code === this.invite) this.invite = null;
    this.token = `tok-${code}`;
    this.refuseToken = false;
    return { ok: true, person_id: "01ADMIN", role: "admin", node_id: "01NODE" };
  }
  async session() {
    if (this.token === null) return null;
    if (this.refuseToken) {
      this.token = null;
      return null;
    }
    return {
      person_id: "01ADMIN",
      role: "admin",
      node_id: "01NODE",
      has_password: this.passwords.has("01ADMIN"),
    };
  }
  async people() {
    return this.plantPeople;
  }
  async plant() {
    return structuredClone(this.plantInfo);
  }
  async workOrders() {
    return [...this.orders].reverse();
  }
  async server() {
    const last = this.snapshots.length === 0 ? null : 1_700_000_000_000 + this.snapshots.length;
    return {
      addresses: ["https://192.168.1.10:8420", "https://127.0.0.1:8420"],
      instance_id: "01INST",
      fingerprint: "sha256:fp",
      version: "0.18.1",
      snapshot_dir: `${this.dataDir}/backups/snapshots`,
      backups: {
        last_snapshot_at: last,
        next_snapshot_at: null,
        target: null,
        last_copy_at: null,
        last_copy_error: null,
      },
      data_dir: this.dataDir,
    };
  }
  async updatePersonEmail(personId: string, email: string) {
    const p = this.plantPeople.find((x) => x.person_id === personId);
    if (!p) throw new Error("person_not_found");
    p.email = email;
  }
  async setPassword(personId: string, password: string) {
    const p = this.plantPeople.find((x) => x.person_id === personId);
    if (!p) throw new Error("person_not_found");
    this.passwords.set(personId, password);
    p.has_password = true;
  }
  async updatePlant(patch: PlantPatch) {
    if (patch.org_name !== undefined) this.plantInfo.org.name = patch.org_name;
    const site = this.plantInfo.sites[0];
    if (site && patch.site_name !== undefined) site.name = patch.site_name;
    if (site && patch.timezone !== undefined) site.timezone = patch.timezone;
    if (patch.setup_completed_at !== undefined)
      this.plantInfo.org.setup_completed_at = patch.setup_completed_at;
    return structuredClone(this.plantInfo);
  }
  async createPerson(person: NewPerson) {
    const id = `01P${++this.seq}`;
    this.plantPeople.push({
      person_id: id,
      name: person.name,
      email: person.email ?? null,
      role: person.role,
      site_ids: person.site_id ? [person.site_id] : [],
      created_at: this.seq,
      has_password: false,
      has_pin: false,
      nodes: [],
    });
    return id;
  }
  async createInvite(personId: string) {
    const code = `INV${this.invitesIssued.length + 2}-AAAA`;
    this.invitesIssued.push({ person_id: personId, code });
    return { code, expires_at: Date.now() + 86_400_000 };
  }
  async createWorkOrder(order: NewWorkOrder) {
    const id = `01WO${++this.seq}`;
    this.orders.push({
      work_order_id: id,
      number: `WO-${this.orders.length + 1}`,
      title: order.title,
      description: order.description ?? null,
      status: "open",
      priority: "medium",
      type: "corrective",
      site_id: order.site_id ?? "01SITE",
      assignee_id: order.assignee_id,
      created_at: this.seq,
      updated_at: this.seq,
      closed_at: null,
    });
    return { work_order_id: id, number: `WO-${this.orders.length}` };
  }
  async snapshot() {
    const file = `${this.dataDir}/backups/snapshots/manual-${this.snapshots.length + 1}.db`;
    this.snapshots.push(file);
    return { file };
  }
  rememberedTaskId() {
    return this.taskId;
  }
  rememberTaskId(id: string) {
    this.taskId = id;
  }
  qrLines(text: string) {
    this.qrCalls.push(text);
    return ["█▀▀█", "█▄▄█"];
  }
}

function clientOf(fake: FakeClient): SetupClient {
  return fake;
}

/** Scripted terminal: the lines in order; past the end, an empty answer (Enter). */
function terminal(lines: string[], secrets: string[] = []) {
  const prompts: string[] = [];
  const secretPrompts: string[] = [];
  return {
    prompts,
    secretPrompts,
    readLine: async (prompt: string) => {
      prompts.push(prompt);
      return lines.length > 0 ? (lines.shift() as string) : "";
    },
    readSecret: async (prompt: string) => {
      secretPrompts.push(prompt);
      return secrets.length > 0 ? (secrets.shift() as string) : "";
    },
  };
}

function setupIo(fake: FakeClient, extra: Parameters<typeof makeIo>[0] = {}) {
  return makeIo({
    platform: "linux",
    env: { LKUP_TRUST_ANCHOR: join(fake.dataDir, "anchor.crt"), HOME: fake.dataDir },
    uid: 0,
    run: (async (command: string, args: string[]): Promise<RunResult> => {
      if (command === "systemctl" && args[0] === "is-active")
        return { code: 0, stdout: "active\n", stderr: "" };
      if (command === "systemctl" && args[0] === "show")
        return { code: 0, stdout: "loaded\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }) as CommandRunner,
    ...extra,
  });
}

describe("lkup setup (contracts §197)", () => {
  it("needs the server binary, and validates --invite, --step and --url", async () => {
    const plain = makeIo();
    expect(await runCli(["setup"], plain.io)).toBe(2);
    expect(plain.stderr()).toContain("only the server binary");
    expect(plain.stderr()).toContain("1. server");
    const badInvite = makeIo();
    expect(await runCli(["setup", "--invite", "nope"], badInvite.io)).toBe(2);
    expect(badInvite.stderr()).toContain("not an invite code");
    const badStep = makeIo();
    expect(await runCli(["setup", "--step", "nine"], badStep.io)).toBe(2);
    expect(badStep.stderr()).toContain("--step must be one of");
    const badUrl = makeIo();
    expect(await runCli(["setup", "--url", "plant:8420"], badUrl.io)).toBe(2);
    const help = makeIo();
    expect(await runCli(["setup", "--help"], help.io)).toBe(0);
    expect(help.stdout()).toContain("station-node.json");
  });

  it("--check pairs with the first invite and reports the eight states (exit 1 while steps are open)", async () => {
    const fake = new FakeClient(dataDir());
    const { io, stdout } = setupIo(fake);
    const seen: unknown[] = [];
    const code = await runCli(["setup", "--check", "--data-dir", fake.dataDir], io, {
      setupClient: async (request) => {
        seen.push(request);
        return clientOf(fake);
      },
    });
    expect(code).toBe(1);
    expect(seen).toEqual([{ check: true, dataDir: fake.dataDir }]);
    expect(fake.pairs).toEqual(["AAAA-BBBB"]);
    expect(fake.invite).toBeNull();
    expect(fake.token).toBe("tok-AAAA-BBBB");
    const out = stdout();
    expect(out).toContain('Paired as admin (node 01NODE, "Linux PC · test")');
    expect(out).toMatch(/1\. Server\s+done\s+the server answers/);
    expect(out).toMatch(/2\. Certificate\s+todo\s+the plant CA is not in the system trust store/);
    expect(out).toMatch(/3\. Administrator\s+todo\s+no email, no password/);
    expect(out).toMatch(/4\. Plant\s+todo\s+LineKeeper Up/);
    expect(out).toMatch(/5\. People\s+todo\s+no manager, no technician/);
    expect(out).toMatch(/6\. Phone\s+todo/);
    expect(out).toMatch(/7\. First task\s+todo\s+no first task/);
    expect(out).toMatch(/8\. Backup & finish\s+todo\s+no snapshot, not finished/);
    expect(out).toContain("1 of 8 done.");
    // Without a terminal and without --check: the same report, with the hint.
    const quiet = setupIo(fake);
    expect(await runCli(["setup"], quiet.io, { setupClient: async () => clientOf(fake) })).toBe(1);
    expect(quiet.stdout()).toContain("Run lkup setup in a terminal");
    expect(fake.pairs).toEqual(["AAAA-BBBB"]);
  });

  it("walks the eight steps with the answers typed, writes through the client and resumes at the first open step", async () => {
    const fake = new FakeClient(dataDir());
    const tty = terminal(
      [
        "n", // 2. add the CA to the stores? no
        "ann@plant.example", // 3. email
        "Acme Plastics", // 4. organization
        "Main plant", // 4. site
        "Europe/Madrid", // 4. time zone
        "Max Manager", // 5. manager name
        "", // 5. manager email (optional)
        "Tom Tech", // 5. technician name
        "tom@plant.example", // 5. technician email
        "s", // 6. skip the phone
        "s", // 7. skip the first task
        "y", // 8. finish
      ],
      ["correct horse battery", "correct horse battery"],
    );
    const { io, stdout } = setupIo(fake, { readLine: tty.readLine, readSecret: tty.readSecret });
    const code = await runCli(["setup", "--data-dir", fake.dataDir], io, {
      setupClient: async () => clientOf(fake),
    });
    expect(code).toBe(1); // the phone and the first task are still open
    const out = stdout();
    // The server answers, so step 1 is done and the walk starts at step 2, the first open one.
    expect(out).not.toContain("Step 1 of 8 — Server");
    expect(out).toContain("Step 2 of 8 — Certificate");
    expect(out).toContain("Step 8 of 8 — Backup & finish");
    expect(tty.prompts[0]).toContain("Add it to this PC's stores now?");
    expect(fake.plantPeople[0]?.email).toBe("ann@plant.example");
    expect(fake.passwords.get("01ADMIN")).toBe("correct horse battery");
    expect(tty.secretPrompts).toHaveLength(2);
    expect(fake.plantInfo.org.name).toBe("Acme Plastics");
    expect(fake.plantInfo.sites[0]?.name).toBe("Main plant");
    expect(fake.plantInfo.sites[0]?.timezone).toBe("Europe/Madrid");
    expect(fake.plantPeople.map((p) => [p.name, p.role, p.email])).toEqual([
      ["Admin", "admin", "ann@plant.example"],
      ["Max Manager", "manager", null],
      ["Tom Tech", "technician", "tom@plant.example"],
    ]);
    // 6: an invite for the technician, the QR with the plant's address and the code.
    expect(fake.invitesIssued).toEqual([{ person_id: "01P2", code: "INV2-AAAA" }]);
    expect(fake.qrCalls[0]).toBe(
      "lkup://connect?url=https%3A%2F%2F192.168.1.10%3A8420&fp=sha256%3Afp&id=01INST&invite=INV2-AAAA",
    );
    expect(out).toContain("█▀▀█");
    expect(out).toContain("the code INV2-AAAA");
    // 7: the first task for the technician, remembered.
    expect(fake.orders).toHaveLength(1);
    expect(fake.orders[0]?.assignee_id).toBe("01P2");
    expect(fake.orders[0]?.title).toBe("Check in from your phone");
    expect(fake.taskId).toBe(fake.orders[0]?.work_order_id);
    // 8: a snapshot, then the stamp.
    expect(fake.snapshots).toHaveLength(1);
    expect(fake.plantInfo.org.setup_completed_at).not.toBeNull();
    expect(out).toContain("5 of 8 done; run lkup setup again for the rest.");

    // Everything in place on the server: the report says so and exits 0.
    writeFileSync(join(fake.dataDir, "anchor.crt"), CA);
    const tom = fake.plantPeople[2];
    if (tom)
      tom.nodes.push({
        node_id: "01PHONE",
        kind: "phone",
        label: "iPhone",
        created_at: 9,
        last_seen_at: 9,
        revoked_at: null,
        forgotten_at: null,
      });
    const order = fake.orders[0];
    if (order) order.status = "done";
    const again = setupIo(fake);
    expect(
      await runCli(["setup", "--check", "--data-dir", fake.dataDir], again.io, {
        setupClient: async () => clientOf(fake),
      }),
    ).toBe(0);
    expect(again.stdout()).toContain("Every step is done.");
    expect(again.stdout()).toMatch(/2\. Certificate\s+done/);
    expect(again.stdout()).toMatch(/6\. Phone\s+done/);
    expect(again.stdout()).toMatch(/7\. First task\s+done\s+first task done/);
    expect(fake.pairs).toEqual(["AAAA-BBBB"]);
  });

  it("resumes at the first open step, and --step picks one; Enter keeps the current values", async () => {
    const fake = new FakeClient(dataDir());
    fake.token = "tok-AAAA-BBBB";
    fake.plantPeople[0] = {
      ...(fake.plantPeople[0] as AdminPerson),
      email: "ann@plant.example",
      has_password: true,
    };
    fake.passwords.set("01ADMIN", "x");
    fake.plantInfo.org.name = "Acme";
    writeFileSync(join(fake.dataDir, "anchor.crt"), CA);
    // The first open step is 5 (people): the manager prompt comes first.
    const tty = terminal(["", "", "y"]); // no manager, no technician, finish
    const { io, stdout } = setupIo(fake, { readLine: tty.readLine });
    await runCli(["setup", "--data-dir", fake.dataDir], io, {
      setupClient: async () => clientOf(fake),
    });
    expect(stdout()).not.toContain("Step 3 of 8");
    expect(stdout()).toContain("Step 5 of 8 — People");
    expect(tty.prompts[0]).toBe("Manager name: ");
    expect(stdout()).toContain("No manager for now.");
    expect(stdout()).toContain("No technician yet");

    // --step plant: Enter keeps the organization, the site and the time zone; the walk goes on
    // from there (people: no manager, no technician; backup: finish).
    const plant = terminal(["", "", "", "", "", "y"]);
    const second = setupIo(fake, { readLine: plant.readLine });
    await runCli(["setup", "--step", "plant", "--data-dir", fake.dataDir], second.io, {
      setupClient: async () => clientOf(fake),
    });
    expect(plant.prompts[0]).toBe("Organization [Acme]: ");
    expect(plant.prompts[1]).toBe("Site [Main site]: ");
    expect(plant.prompts[2]?.startsWith("Time zone (IANA) [")).toBe(true);
    expect(fake.plantInfo.org.name).toBe("Acme");
    expect(fake.plantInfo.sites[0]?.name).toBe("Main site");
    expect(second.stdout()).toContain("Step 4 of 8 — Plant");
    expect(second.stdout()).not.toContain("Step 3 of 8");

    // A prompt that needs an answer gives up after three empty ones (a stuck terminal).
    const stuck = new FakeClient(dataDir());
    stuck.token = "tok-AAAA-BBBB";
    const silent = setupIo(stuck, { readLine: async () => "" });
    expect(
      await runCli(["setup", "--step", "plant", "--data-dir", stuck.dataDir], silent.io, {
        setupClient: async () => clientOf(stuck),
      }),
    ).toBe(1);
    expect(silent.stdout()).toContain("An answer is needed here.");
    expect(silent.stdout()).toContain("Stopped.");
  });

  it("a cancel at a prompt leaves what is done and exits 1", async () => {
    const fake = new FakeClient(dataDir());
    const { io, stdout } = setupIo(fake, { readLine: async () => null });
    expect(
      await runCli(["setup", "--data-dir", fake.dataDir], io, {
        setupClient: async () => clientOf(fake),
      }),
    ).toBe(1);
    expect(stdout()).toContain("Stopped. The steps done so far stay done");
    expect(fake.token).not.toBeNull();
  });

  it("pairs again when the server refuses the stored session: the invite typed, a bad one refused", async () => {
    const fake = new FakeClient(dataDir());
    fake.token = "tok-old";
    fake.refuseToken = true;
    fake.invite = null;
    const tty = terminal(["zzzz", "cccc dddd"]);
    const { io, stdout } = setupIo(fake, { readLine: tty.readLine });
    await runCli(["setup", "--check", "--data-dir", fake.dataDir], io, {
      setupClient: async () => clientOf(fake),
    });
    expect(stdout()).toContain("The server no longer accepts this PC's session: pairing again.");
    expect(stdout()).toContain("That is not an invite code");
    expect(fake.pairs).toEqual(["CCCC-DDDD"]);
    expect(fake.token).toBe("tok-CCCC-DDDD");
    // No terminal and no invite anywhere: exit 1 with the two ways out.
    const bare = new FakeClient(dataDir());
    bare.invite = null;
    const quiet = setupIo(bare);
    expect(
      await runCli(["setup", "--check", "--data-dir", bare.dataDir], quiet.io, {
        setupClient: async () => clientOf(bare),
      }),
    ).toBe(1);
    expect(quiet.stderr()).toContain("--invite XXXX-XXXX");
    expect(quiet.stderr()).toContain("first-invite.txt");
    // --invite on the command line wins over the file.
    const given = new FakeClient(dataDir());
    const withFlag = setupIo(given);
    await runCli(
      ["setup", "--check", "--invite", "cccc-dddd", "--data-dir", given.dataDir],
      withFlag.io,
      { setupClient: async () => clientOf(given) },
    );
    expect(given.pairs).toEqual(["CCCC-DDDD"]);
  });

  it("step 1: a stopped service is started on request (systemctl start, as root) and the setup goes on", async () => {
    const fake = new FakeClient(dataDir());
    fake.healthy = false;
    const calls: string[][] = [];
    let started = false;
    const run: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (command === "systemctl" && args[0] === "is-active") {
        return { code: started ? 0 : 3, stdout: started ? "active\n" : "inactive\n", stderr: "" };
      }
      if (command === "systemctl" && args[0] === "start") {
        started = true;
        fake.healthy = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "loaded\n", stderr: "" };
    };
    const tty = terminal(["y"]);
    const { io, stdout } = setupIo(fake, { run, readLine: tty.readLine });
    // --check does not ask; so the first prompt is the start question of an interactive run.
    const code = await runCli(["setup", "--step", "backup", "--data-dir", fake.dataDir], io, {
      setupClient: async () => clientOf(fake),
    });
    expect(stdout()).toContain(
      "The server does not answer at https://127.0.0.1:8420: connection refused.",
    );
    expect(stdout()).toContain('Service "lkup": stopped');
    expect(calls).toContainEqual(["systemctl", "start", "lkup"]);
    expect(code).toBe(1);
    expect(fake.token).toBe("tok-AAAA-BBBB");
    // Not started: exit 1 with where to look.
    const down = new FakeClient(dataDir());
    down.healthy = false;
    const quiet = setupIo(down, { run: async () => ({ code: 3, stdout: "failed\n", stderr: "" }) });
    expect(
      await runCli(["setup", "--check", "--data-dir", down.dataDir], quiet.io, {
        setupClient: async () => clientOf(down),
      }),
    ).toBe(1);
    expect(quiet.stdout()).toContain('Service "lkup": failed');
    expect(quiet.stderr()).toContain("journalctl -u lkup");
  });
});
