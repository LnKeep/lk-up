// An example, not a connector (contracts §123.11): costs and purchase orders out of LineKeeper Up as
// two CSV files, for an ERP to load. It only reads, through the REST API v1, with a "Read only" token,
// and asks the server for what changed since the last run. Plain JavaScript for Node 20 or newer, with
// nothing but Node's own modules. Read docs/examples/README.md first.
//
//   node erp-export.mjs --server https://plant-pc:8420 --out ./erp --ca lkup-ca.pem \
//        --token-file token.txt [--site <site id>] [--state <file>]
//
// Each run writes a folder <out>/<YYYYMMDDTHHmmssZ>/ with the changes since the last run: costs.csv,
// purchase-orders.csv and manifest.json (`"full": true` when the folder is a whole snapshot, to
// reconcile the ERP against). Where it stopped (a "sync token" per list) is kept in a state file,
// written last: a run that dies half way is repeated whole by the next one, so load the files by
// their `id` column (insert or update), never by adding. The files hold pay rates: the folders are
// made 0700 and the files 0600. Exit codes: 0 done, 1 the server or the network refused (nothing
// written), 2 the arguments or the state file are wrong.

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import https from "node:https";
import { join } from "node:path";
import { parseArgs } from "node:util";

// biome-ignore format: the columns, as the server's exports name them
const COSTS_HEADER = ["source", "at", "work_order_number", "work_order_id", "site_id", "label",
  "quantity", "unit_cost", "amount", "note", "deleted", "id"];
// biome-ignore format: the server's purchase order CSV, then what an ERP needs to upsert a line
const PO_HEADER = ["po_number", "vendor", "vendor_part_no", "part_code", "part", "quantity", "unit",
  "unit_price", "line_total", "storeroom", "expected_on", "note",
  "status", "site_id", "purchase_order_id", "deleted", "id"];

const USAGE =
  "usage: node erp-export.mjs --server <https-url> --out <dir> [--ca <pem>] [--token-file <file>] [--site <id>] [--state <file>]";

/** An error that ends the run with this exit code. */
const stop = (exit, message, extra = {}) => Object.assign(new Error(message), { exit, ...extra });

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Text the server sent, for a terminal: control characters (escape sequences too) out, 300 at most. */
function clean(text) {
  const plain = String(text ?? "")
    .replace(CONTROL, " ")
    .trim();
  return plain.length > 300 ? `${plain.slice(0, 300)}…` : plain;
}

// ----- the CSV, written as the server's own exports are ------------------------------------------

/** One cell. A leading = + - @ (or tab, CR) gets a quote mark: a spreadsheet must never run it. */
function cell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  let safe = text;
  if (/^[\t\r]/.test(text)) safe = `'${text}`;
  else if (/^[=+\-@]/.test(text) && !/^-\d+(\.\d+)?$/.test(text)) safe = `'${text}`;
  const quote = /[",\r\n]/.test(safe) || safe !== safe.trim();
  return quote ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const BOM = String.fromCharCode(0xfeff); // Excel reads the file as UTF-8
const csv = (head, rows) =>
  BOM + [head, ...rows].map((r) => `${r.map(cell).join(",")}\r\n`).join("");
/** Money as a plain number with a dot, to cents; nothing when the rate or price is not known. */
const money = (x) => (x === null || x === undefined ? "" : String(Math.round(x * 100) / 100));
/** quantity × unit price as money; nothing when the price is not known. */
const price = (quantity, unit) => (unit === null ? "" : money(quantity * unit));

// ----- the API -----------------------------------------------------------------------------------

function connect(server, token, ca) {
  const agent = new https.Agent({ keepAlive: true, ca });
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

  function once(path) {
    return new Promise((resolve, reject) => {
      const opts = { agent, headers, timeout: 30_000 };
      const req = https.get(`${server}/api/v1/${path}`, opts, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          let body = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // not JSON (a proxy's page): the caller sees no body
          }
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      });
      req.on("timeout", () => req.destroy(new Error("no answer in 30 seconds")));
      req.on("error", (e) =>
        reject(stop(1, `could not reach ${server}: ${clean(e.code ?? e.message)}`)),
      );
    });
  }

  /** GET <server>/api/v1/<path>; tries again after a 429; null for a 404 when `soft`. */
  async function get(path, soft = false) {
    for (let attempt = 0; ; attempt++) {
      const res = await once(path);
      if (res.status === 429 && attempt < 5) {
        await wait(Math.min(Math.max(Number(res.headers["retry-after"]) || 1, 1), 60));
      } else if (res.status === 404 && soft) {
        return null;
      } else if (res.status < 200 || res.status > 299) {
        const { error = "", message = "no message" } = res.body ?? {};
        throw stop(1, `HTTP ${res.status} ${clean(error)}: ${clean(message)}`, { error });
      } else {
        return res.body;
      }
    }
  }

  /** Every record of a list, page by page, and the sync token of its first page. */
  async function list(path, params, since) {
    const query = new URLSearchParams({ ...params, limit: "500" });
    if (since) query.set("changed_since", since);
    const rows = [];
    let token = null;
    for (let cursor = null; ; ) {
      if (cursor) query.set("cursor", cursor);
      const page = await get(`${path}?${query}`);
      rows.push(...page.data);
      token ??= page.sync_token;
      cursor = page.next_cursor;
      if (!cursor) return { rows, token };
    }
  }

  const cache = new Map();
  /** A record by id, remembered for the run; empty when the token's person cannot read it. */
  async function lookup(path, id) {
    const key = `${path}/${id}`;
    if (id && !cache.has(key)) cache.set(key, (await get(key, true))?.data ?? {});
    return cache.get(key) ?? {};
  }

  return { get, list, lookup, close: () => agent.destroy() };
}

// ----- the run -----------------------------------------------------------------------------------

function options() {
  // biome-ignore format: one option per name
  const spec = { server: { type: "string" }, out: { type: "string" }, ca: { type: "string" },
    "token-file": { type: "string" }, site: { type: "string" }, state: { type: "string" } };
  try {
    return parseArgs({ options: spec }).values;
  } catch (err) {
    // The message may quote an argument: a token typed on the command line must not be echoed.
    throw stop(2, `bad arguments (${err.message.replace(/lkup_\S+/g, "lkup_…")})`);
  }
}

function secret(file) {
  let token = "";
  try {
    token = (file ? readFileSync(file, "utf8") : (process.env.LKUP_API_TOKEN ?? "")).trim();
    if (file && process.platform !== "win32" && (statSync(file).mode & 0o044) !== 0) {
      console.error("warning: the token file is readable by other users; run chmod 600 on it");
    }
  } catch {
    throw stop(2, "the token file cannot be read");
  }
  if (!/^lkup_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw stop(2, "no API token: use --token-file <file> or LKUP_API_TOKEN (Settings -> API)");
  }
  return token;
}

function readState(file, server, site) {
  let state;
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { v: 1, server, site, tokens: {} };
    throw stop(2, `the state file ${file} cannot be read: delete it to start over`);
  }
  if (state.v === 1 && state.server === server && state.site === site) return state;
  throw stop(
    2,
    `the state file ${file} belongs to another server or site: delete it to start over`,
  );
}

/**
 * The changes of one list since the last run; everything when there is no token or it is too old.
 * `whole` are the parameters only a whole listing takes (deleted orders and lines come with it).
 */
async function changes(api, state, path, params, whole = {}) {
  const since = state.tokens[path];
  const all = { ...(state.site ? { site_id: state.site } : {}), ...params };
  try {
    return { ...(await api.list(path, since ? all : { ...all, ...whole }, since)), full: !since };
  } catch (err) {
    if (!since || err.error !== "sync_token_expired") throw err;
    console.error("the server's log no longer reaches the last run (or it was restored):");
    console.error("a full export follows");
    return { ...(await api.list(path, { ...all, ...whole }, null)), full: true };
  }
}

/** A retract row only cancels another row; the row it cancelled is the one written (as deleted). */
const live = (rows) => rows.filter((r) => !r.retracts);

async function costRows(api, labor, moves, extras) {
  const rows = [];
  const add = async (source, r, at, label, quantity, unitCost, amount) => {
    const wo = await api.lookup("work-orders", r.work_order_id);
    const deleted = r.retracted_by ? "true" : "false";
    // biome-ignore format: one row of costs.csv
    rows.push([source, new Date(at).toISOString(), wo.number, r.work_order_id, r.site_id, label, quantity, unitCost, amount, r.note, deleted, r.id]);
  };
  for (const r of live(labor)) {
    const who = (await api.lookup("people", r.person_id)).name;
    const hours = Math.round((r.minutes / 60) * 100) / 100;
    await add("labor", r, r.worked_on, who, hours, r.rate_at, price(r.minutes / 60, r.rate_at));
  }
  for (const r of live(moves).filter((x) => x.work_order_id)) {
    const part = await api.lookup("parts", r.part_id);
    const label = `${part.code ?? ""} ${part.name ?? ""}`.trim();
    await add(
      "movements",
      r,
      r.at,
      label,
      -r.delta,
      r.unit_cost_at,
      price(-r.delta, r.unit_cost_at),
    );
  }
  for (const r of live(extras))
    await add("costs", r, r.at, r.label, 1, r.amount, price(1, r.amount));
  return rows;
}

async function poRows(api, orders) {
  const rows = [];
  for (const po of orders) {
    const vendor = (await api.lookup("vendors", po.vendor_id)).name;
    for (const line of po.lines) {
      const part = await api.lookup("parts", line.part_id);
      const room = await api.lookup("storerooms", line.storeroom_id);
      const storeroom = room.name ? `${room.name} (${room.code})` : "";
      const deleted = line.deleted_at || po.deleted_at ? "true" : "false";
      // biome-ignore format: one row of purchase-orders.csv
      rows.push([po.number, vendor, line.vendor_part_no, part.code, part.name, line.qty, part.unit, line.unit_price, price(line.qty, line.unit_price), storeroom, po.expected_on, line.note, po.status, po.site_id, po.id, deleted, line.id]);
    }
  }
  return rows;
}

/** A file through a temporary file and a rename: a reader never sees half of it. Only its owner reads it. */
function save(file, text) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** A new folder named for the second of the run (a second run in the same second gets -1, -2…). */
function newFolder(out) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  for (let n = 0; ; n++) {
    const folder = join(out, n === 0 ? stamp : `${stamp}-${n}`);
    try {
      mkdirSync(folder, { mode: 0o700 });
      return folder;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
}

async function main() {
  const o = options();
  if (!o.server || !o.out) {
    throw stop(2, USAGE);
  }
  let url;
  try {
    url = new URL(o.server);
  } catch {
    throw stop(2, "--server is not a valid address; write it as https://host:port");
  }
  if (url.protocol !== "https:") throw stop(2, "--server must be an https address");
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw stop(
      2,
      "--server must be a plain address (https://host:port): no path, credentials, query or fragment",
    );
  }
  const statePath = o.state ?? join(o.out, "state.json");
  const state = readState(statePath, url.origin, o.site ?? null);
  const api = connect(url.origin, secret(o["token-file"]), o.ca ? readFileSync(o.ca) : undefined);
  try {
    const me = (await api.get("me")).data;
    console.error(`as ${clean(me.person.name)}`);
    if (me.token.scope === "write") console.error('warning: a "Read only" token is enough here');

    const next = {};
    const lists = {};
    const fetchChanges = async (path, params = {}, whole = {}) => {
      const got = await changes(api, state, path, params, whole);
      next[path] = got.token;
      lists[path] = got.full ? "full" : "changes";
      return got.rows;
    };
    const labor = await fetchChanges("labor-entries");
    const moves = await fetchChanges("stock-movements", { reason: "consumption,return" });
    const extras = await fetchChanges("additional-costs");
    // a whole listing of orders names the deleted ones and their deleted lines, as a delta does
    const orders = await fetchChanges("purchase-orders", {}, { include_deleted: "true" });
    const costs = await costRows(api, labor, moves, extras);
    const pos = await poRows(api, orders);

    const folder = newFolder(o.out);
    save(join(folder, "costs.csv"), csv(COSTS_HEADER, costs));
    save(join(folder, "purchase-orders.csv"), csv(PO_HEADER, pos));
    // `full` is a whole snapshot: a row the ERP holds whose id is not in it is gone (README)
    const full = Object.values(lists).every((how) => how === "full");
    const manifest = {
      v: 1,
      full,
      at: new Date().toISOString(),
      server: url.origin,
      site: state.site,
      lists,
    };
    save(join(folder, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    save(statePath, `${JSON.stringify({ ...state, tokens: next }, null, 2)}\n`);
    console.error(`costs: ${costs.length} rows, purchase orders: ${pos.length} lines → ${folder}`);
  } finally {
    api.close();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err.exit ? err.message : `unexpected error: ${err?.message ?? err}`);
    process.exit(err.exit ?? 1);
  },
);
