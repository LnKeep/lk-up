// The data half of an upgrade test (contracts §197 "As built"): the install smokes put the published
// version on a disposable machine, `seed` fills it as a plant would, the newer version is installed over
// it, and `check` looks for the same server with the same plant. It speaks the admin API over the same
// client as `lkup setup`, so it runs against any version from 0.23.1 and on every system.
//
//   bun apps/server/scripts/upgrade-probe.ts seed  --data-dir <dir> --state <dir>
//   bun apps/server/scripts/upgrade-probe.ts check --data-dir <dir> --state <dir>
//
// `seed` uses the unused first invite of the data directory. The state directory keeps the paired
// station (a real session that the upgrade must not end) and what was written.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo } from "@lkup/cli";
import { createSetupClient, loadStation, stationDir } from "../src/setup-cli.ts";

const EXTRA_NAME = "lkup-upgrade.plant.example";
const ORG_NAME = "Upgrade Test Plant";
const TASK_TITLE = "Written before the upgrade";

interface Written {
  instance_id: string;
  fingerprint: string;
  people: string[];
  work_order: string;
  seq_high: number;
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "data-dir": { type: "string" },
    state: { type: "string" },
    url: { type: "string", default: "https://127.0.0.1:8420" },
  },
});
const mode = positionals[0];
const dataDir = values["data-dir"];
const state = values.state;
if ((mode !== "seed" && mode !== "check") || !dataDir || !state) {
  console.error("usage: upgrade-probe.ts seed|check --data-dir <dir> --state <dir> [--url <url>]");
  process.exit(2);
}
const url = values.url;
mkdirSync(state, { recursive: true });
const writtenFile = join(state, "written.json");
const io: CliIo = {
  stdout: process.stdout,
  stderr: process.stderr,
  env: { ...process.env, XDG_CONFIG_HOME: state },
  cwd: process.cwd(),
};

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    console.error(`upgrade probe FAILED: ${message}`);
    process.exit(1);
  }
  console.log(`ok  ${message}`);
}

const made = await createSetupClient({ dataDir, url, check: true }, io);
if (typeof made === "number") process.exit(made);
const client = made;

/** The two calls that `SetupClient` does not have, with the station's token. */
async function api(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const token = loadStation(stationDir(io.env))?.token;
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    tls: { ca: readFileSync(join(dataDir as string, "ca.crt"), "utf8") },
  } as RequestInit);
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

/** The server answers again: a change of its names and an install both restart the listener. */
async function health() {
  for (let i = 0; i < 60; i++) {
    const facts = await client.health();
    if (facts) return facts;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert(false, `the server answers over its own CA (${client.lastError()})`);
}

const facts = await health();
if (mode === "seed") {
  const code = client.firstInvite();
  assert(code !== null, "the first invite is unused");
  const paired = await client.pair(code);
  assert(paired.ok, "paired as the first administrator");
  const plant = await client.updatePlant({ org_name: ORG_NAME });
  const site = plant.sites[0]?.id;
  const person = await client.createPerson({
    name: "Ann Upgrade",
    role: "technician",
    ...(site ? { site_id: site } : {}),
  });
  const order = await client.createWorkOrder({
    title: TASK_TITLE,
    assignee_id: person,
    ...(site ? { site_id: site } : {}),
  });
  await client.snapshot();
  await api("PATCH", "/api/admin/server", { extra_sans: [EXTRA_NAME] });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await health();
  const readout = await api("GET", "/api/admin/server");
  const written: Written = {
    instance_id: facts.instance_id,
    fingerprint: facts.fingerprint,
    people: (await client.people()).map((p) => p.person_id).sort(),
    work_order: order.work_order_id,
    seq_high: Number(readout.seq_high),
  };
  writeFileSync(writtenFile, JSON.stringify(written, null, 2));
  console.log(`seeded version ${facts.version}, seq_high ${written.seq_high}`);
} else {
  const written = JSON.parse(readFileSync(writtenFile, "utf8")) as Written;
  assert(facts.instance_id === written.instance_id, "the same server instance");
  assert(facts.fingerprint === written.fingerprint, "the same certificate authority");
  assert((await client.session()) !== null, "the session from before the upgrade still works");
  assert((await client.plant()).org.name === ORG_NAME, "the plant's name is kept");
  const people = (await client.people()).map((p) => p.person_id).sort();
  assert(JSON.stringify(people) === JSON.stringify(written.people), "the same people");
  const order = (await client.workOrders()).find((w) => w.work_order_id === written.work_order);
  assert(order?.title === TASK_TITLE, "the work order is kept");
  const readout = await api("GET", "/api/admin/server");
  assert(Number(readout.seq_high) >= written.seq_high, "nothing was lost from the log");
  assert(
    JSON.stringify(readout.extra_sans) === JSON.stringify([EXTRA_NAME]),
    "the Addresses setting is kept",
  );
  const san = readout.san as { value: string }[];
  assert(
    san.some((entry) => entry.value === EXTRA_NAME),
    "the certificate still covers it",
  );
  const next = await client.createWorkOrder({
    title: "Written after the upgrade",
    assignee_id: people[0] as string,
  });
  assert(next.work_order_id !== "", "the upgraded server takes new work");
  console.log(`checked version ${facts.version}`);
}
