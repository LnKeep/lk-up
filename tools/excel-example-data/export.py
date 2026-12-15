#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""The filled example workbook's data (contracts §142): five CSV files in the import templates'
columns, read from a LineKeeper Up server's database (read-only). Run once against the owner's
test plant and committed; `bun tools/excel-templates.ts` turns them into lk-up-templates-example.xlsx.

    python3 -I tools/excel-example-data/export.py "<path to lkup.db>" tools/excel-example-data

Money is in currency units, labour in minutes, instants in ms since the epoch shown in the site's
zone. Retracted movements, labour and costs are left out. Contractors are not people here. A schedule
by a meter alone leaves the calendar columns empty (the importer reads the meter columns). Rows the
web tests made (any field mentioning WEB TEST) are left out.
"""
import csv, json, os, sqlite3, sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

db_path, out_dir = sys.argv[1], sys.argv[2]
db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
db.row_factory = sqlite3.Row

site = db.execute("select name, timezone from site where deleted_at is null order by created_at limit 1").fetchone()
TZ = ZoneInfo(site["timezone"] or "UTC")

def day(ms):
    return "" if ms is None else datetime.fromtimestamp(ms / 1000, timezone.utc).astimezone(TZ).strftime("%Y-%m-%d")

def minute(ms):
    return "" if ms is None else datetime.fromtimestamp(ms / 1000, timezone.utc).astimezone(TZ).strftime("%Y-%m-%d %H:%M")

def num(x, places=2):
    if x is None: return ""
    f = float(x)
    return str(int(f)) if f == int(f) else f"{f:.{places}f}".rstrip("0").rstrip(".")

def text(x):
    return "" if x is None else str(x)

def write(name, header, rows):
    rows = [r for r in rows if not any("WEB TEST" in str(c) for c in r)]
    with open(os.path.join(out_dir, name), "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(header)
        w.writerows(rows)
    print(f"{name}: {len(rows)} rows")

# ── locations and assets ───────────────────────────────────────────────────────────────────────
locs = {r["id"]: r for r in db.execute("select id, parent_id, name from location where deleted_at is null")}
def path(loc_id):
    parts = []
    seen = set()
    while loc_id and loc_id in locs and loc_id not in seen:
        seen.add(loc_id)
        parts.append(locs[loc_id]["name"])
        loc_id = locs[loc_id]["parent_id"]
    return " / ".join(reversed(parts))

assets = db.execute("select * from asset where deleted_at is null order by code").fetchall()
code_of = {a["id"]: a["code"] for a in assets}
write("assets.csv", ["name", "code", "location", "parent", "kind", "manufacturer", "model", "serial", "status", "criticality"], [
    [a["name"], a["code"], path(a["location_id"]), code_of.get(a["parent_id"], ""), a["kind"], text(a["manufacturer"]),
     text(a["model"]), text(a["serial"]), text(a["status"]), text(a["criticality"])] for a in assets])

# ── parts ──────────────────────────────────────────────────────────────────────────────────────
retracted = {r[0] for r in db.execute("select retracts from inventory_movement where retracts is not null")}
stock = {}
for m in db.execute("select id, part_id, delta, retracts from inventory_movement"):
    if m["retracts"] is not None or m["id"] in retracted: continue
    stock[m["part_id"]] = stock.get(m["part_id"], 0) + (m["delta"] or 0)
compat = {}
for r in db.execute("select part_id, asset_id from part_compatibility where deleted_at is null"):
    compat.setdefault(r["part_id"], []).append(code_of.get(r["asset_id"], ""))
cats = {r["id"]: r["name"] for r in db.execute("select id, name from category where deleted_at is null")}
parts = db.execute("select * from part where deleted_at is null and merged_into_id is null order by code, name").fetchall()
write("parts.csv", ["code", "name", "manufacturer", "part no", "unit", "unit cost", "minimum", "maximum", "bin", "category", "compatible", "stock"], [
    [text(p["code"]), p["name"], text(p["manufacturer"]), text(p["manufacturer_part_no"]), text(p["unit"]), num(p["unit_cost"]),
     num(p["min_qty"], 0), num(p["max_qty"], 0), text(p["bin"]), cats.get(p["category_id"], ""),
     ";".join(c for c in compat.get(p["id"], []) if c), num(stock.get(p["id"], 0), 0)] for p in parts])

# ── people ─────────────────────────────────────────────────────────────────────────────────────
RANK = {"admin": 4, "manager": 3, "technician": 2, "operator": 1}
roles = {}
for m in db.execute("select person_id, role from membership where deleted_at is null"):
    if RANK.get(m["role"], 0) > RANK.get(roles.get(m["person_id"]), 0): roles[m["person_id"]] = m["role"]
people = db.execute("select * from person where deleted_at is null and (kind is null or kind = '') order by name").fetchall()
write("people.csv", ["name", "email", "role", "site"], [
    [p["name"], text(p["email"]), roles.get(p["id"], "technician"), site["name"]] for p in people if p["id"] in roles])

# ── PM schedules ───────────────────────────────────────────────────────────────────────────────
def checklist_spec(raw):
    if not raw: return ""
    try: items = json.loads(raw).get("items", [])
    except Exception: return ""
    out = []
    for it in items:
        label = text(it.get("label")).replace("|", "/")
        kind = it.get("kind")
        if kind == "section": out.append(f"#section {label}")
        elif kind == "text": out.append(f"#text {label}")
        elif kind == "reading":
            unit = text(it.get("unit")); lo = num(it.get("min")); hi = num(it.get("max"))
            out.append(f"{label}#{unit}:{lo}:{hi}")
        elif kind == "photo": out.append(f"@{label}")
        elif kind == "sign": out.append(f"#sign {label}")
        else: out.append(label)
    return "|".join(out)

names = {r["id"]: r["name"] for r in db.execute("select id, name from person")}
procs = {r["id"]: r["title"] for r in db.execute("select id, title from procedure where deleted_at is null")}
meters = {r["id"]: r["name"] for r in db.execute("select id, name from meter where deleted_at is null")}
pms = [s for s in db.execute("select * from pm_schedule where deleted_at is null and active = 1 order by title").fetchall()
       if not str(s["title"]).startswith("WEB TEST")]
write("pm.csv", ["title", "asset", "every", "unit", "mode", "first due", "priority", "assignee", "lead days", "checklist", "procedure", "meter", "meter every", "meter first due", "meter lead"], [
    [s["title"], code_of.get(s["asset_id"], ""), "" if s["mode"] == "meter" else num(s["interval_count"], 0),
     "" if s["mode"] == "meter" else text(s["interval_unit"]), "" if s["mode"] == "meter" else text(s["mode"]),
     "" if s["mode"] == "meter" else day(s["start_at"]), text(s["priority"]), names.get(s["assignee_id"], ""), num(s["lead_days"], 0),
     "" if s["procedure_id"] else checklist_spec(s["checklist"]), procs.get(s["procedure_id"], ""),
     meters.get(s["meter_id"], ""), num(s["meter_interval"]), num(s["meter_due"]), num(s["meter_lead"])] for s in pms])

# ── work orders ────────────────────────────────────────────────────────────────────────────────
def net(table, value_col, where=""):
    gone = {r[0] for r in db.execute(f"select retracts from {table} where retracts is not null")}
    out = {}
    for r in db.execute(f"select id, work_order_id, {value_col} as v, retracts from {table} {where}"):
        if r["retracts"] is not None or r["id"] in gone or r["work_order_id"] is None: continue
        out[r["work_order_id"]] = out.get(r["work_order_id"], 0) + (r["v"] or 0)
    return out
labour = net("labor_entry", "minutes")
parts_cost = net("inventory_movement", "-delta * coalesce(unit_cost_at, 0)", "where reason = 'consumption'")
other_cost = net("additional_cost", "amount")
STATUS = {"open": "open", "in_progress": "open", "on_hold": "open", "done": "done", "closed": "closed"}
emails = {r["id"]: (r["email"] or r["name"] or "") for r in db.execute("select id, name, email from person")}
wos = [w for w in db.execute("select * from work_order where deleted_at is null order by created_at").fetchall()
       if not str(w["title"]).startswith("WEB TEST")]
write("work-orders.csv", ["external_ref", "title", "asset_code", "type", "priority", "status", "reported_at", "due_at", "closed_at", "assignee_email", "category", "description", "cause", "action", "labour_hours", "parts_cost", "other_cost"], [
    [text(w["external_ref"]) or text(w["number"]), w["title"], code_of.get(w["asset_id"], ""), text(w["type"]), text(w["priority"]),
     STATUS.get(w["status"], "open"), minute(w["reported_at"] or w["created_at"]), day(w["due_at"]), minute(w["closed_at"]),
     emails.get(w["assignee_id"], ""), cats.get(w["category_id"], ""), text(w["description"]), text(w["cause"]), text(w["action"]),
     num(labour.get(w["id"], 0) / 60) if labour.get(w["id"]) else "", num(parts_cost.get(w["id"])) if parts_cost.get(w["id"]) else "",
     num(other_cost.get(w["id"])) if other_cost.get(w["id"]) else ""] for w in wos])

# ── downtime ───────────────────────────────────────────────────────────────────────────────────
REASON_WORD = {"no_operator": "no operator", "no_material": "no material"}
defs = {r["id"]: r["label"] for r in db.execute("select id, label from downtime_reason_def where deleted_at is null")}
wo_number = {w["id"]: (w["external_ref"] or w["number"] or "") for w in db.execute("select id, number, external_ref from work_order where deleted_at is null")}
events = db.execute("select * from downtime_event where deleted_at is null order by started_at").fetchall()
write("downtime.csv", ["asset", "started", "ended", "reason", "note", "work order"], [
    [code_of.get(e["asset_id"], ""), minute(e["started_at"]), minute(e["ended_at"]),
     defs.get(e["reason_def_id"]) or REASON_WORD.get(e["reason"], text(e["reason"])), text(e["note"]),
     wo_number.get(e["work_order_id"], "")] for e in events if e["asset_id"] in code_of])
