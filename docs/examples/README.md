# Examples

One example script for people who connect LineKeeper Up to other systems. It is an example to read,
copy and change, not a connector: LineKeeper Up ships no ERP or SAP connectors. What it builds on is
public: the REST API (Settings → API, `/api/v1/openapi.json`), webhooks (Settings → Webhooks) and the
exports (Settings → Export).

## ERP export

`erp-export.mjs` copies costs and purchase orders out of LineKeeper Up into two CSV files that an ERP
can load. It **only reads**: it uses a token, calls `GET` on the REST API and writes files. Nothing in
LineKeeper Up is changed by it. It is one file of plain JavaScript for Node 20 or newer (Windows, macOS
and Linux), has no dependencies, and is short enough to read in ten minutes.

### What you need

- **Node 20 or newer** on the computer that runs it. It does not have to be the server.
- **A "Read only" token** (Settings → API → Make a token) that acts as a **manager of the sites the ERP
  needs**. A token sees what its person sees, so it cannot export a site its person has no role at.
  Costs are money: for `labor-entries` and `additional-costs` the API shows an amount only for the
  sites where the token's person sees costs (an operator sees none, a person with "See costs" switched
  off at a site gets none of that site's). A plain manager is the usual choice. Save the token in a
  file only you can read (the script warns when others can read it: `chmod 600 token.txt`); it is
  never taken from the command line.
- **The plant's certificate** so that the script trusts the server: Settings → API → **Server
  certificate** downloads `lkup-ca.pem` (or `lkup trust export --to lkup-ca.pem` on the server's PC).
  Use a server address the certificate names (Settings → Server).

### First run

```sh
node erp-export.mjs --server https://plant-pc:8420 --out ./erp \
     --ca lkup-ca.pem --token-file token.txt
```

On Windows, give the same arguments to `node` from PowerShell. The token can also come from the
environment variable `LKUP_API_TOKEN` when `--token-file` is not given. Options:

| Option | Meaning |
|---|---|
| `--server <https-url>` | The plant's server, as `https://host:port`. https only; a path, a user name, a query or a fragment is refused (exit 2). |
| `--out <dir>` | Where the delta folders and the state file go (created if missing, readable by you only). |
| `--ca <pem>` | The plant's certificate. Without it the computer's own trusted certificates are used. |
| `--token-file <file>` | A file holding the token (else `LKUP_API_TOKEN`). |
| `--site <site id>` | Only this site (`site_id` on every list). |
| `--state <file>` | Where the place the run stopped at is kept. Default `<out>/state.json`. |

The first run exports everything the token's person can read. Every later run exports only what has
changed since the run before, asked of the server as `changed_since` with the sync token the last run
kept in the state file. Run it on a schedule: cron or a systemd timer on Linux, launchd on macOS, Task
Scheduler on Windows. Once an hour or once a night are both fine; a rate limit of the server (429) is
waited out.

### What it writes

**The folder holds pay rates**: the `unit_cost` of a `labor` row is that person's hourly rate. So the
script makes the folders it creates readable by you only (`0700`) and every file it writes `0600`,
whatever the computer's umask; keep the folder, and any copy of it, as private as the payroll.

Each run makes a new folder `<out>/<YYYYMMDDTHHmmssZ>/` (UTC; two runs in the same second get
`-1`, `-2`…) and never touches an older one. Each holds three files. Two are in the format of the
program's own exports: UTF-8 with a byte-order mark, one CRLF line end per row, a cell with a comma, quote or line
break in double quotes, plain numbers with a dot, times as ISO 8601 UTC. A text that starts with `=`,
`+`, `-` or `@` gets a leading `'` so a spreadsheet never runs it as a formula (a negative number is
left alone).

**`costs.csv`** — `source, at, work_order_number, work_order_id, site_id, label, quantity, unit_cost,
amount, note, deleted, id`. One row per cost on a work order. `source` is the name of the matching
export (Settings → Export):

| `source` | What the row is | `at` | `label` | `quantity` | `unit_cost` | `amount` |
|---|---|---|---|---|---|---|
| `labor` | time worked | the day worked | the person | hours, two places | the hourly rate then | hours × rate, to cents |
| `movements` | parts used (`consumption`) or returned (`return`) on a work order | when it was booked | part code and name | `−delta` (a return is negative) | the part's unit cost then | `−delta × unit cost`, to cents |
| `costs` | another cost (a contractor, a crane) | when it was entered | its label | 1 | the amount | the amount |

`unit_cost` and `amount` are empty when the rate or the cost was not known. `note` is the row's own.
Parts movements without a work order (receipts, adjustments) are not costs and are not written.

**`purchase-orders.csv`** — `po_number, vendor, vendor_part_no, part_code, part, quantity, unit,
unit_price, line_total, storeroom, expected_on, note` (the columns of the program's purchase order CSV,
in their order), then `status, site_id, purchase_order_id, deleted, id`. One row per order line;
`line_total` is `quantity × unit_price` to cents, empty without a price; `storeroom` is
`name (code)`. The program's own purchase order file also ends with the line's GL code; the API has no
GL code to name, so this example leaves it out — map it in the ERP from the part or the cost.

**`manifest.json`** — what the folder is: `{ "v": 1, "full": …, "at": …, "server": …, "site": …,
"lists": { "<list>": "full" | "changes" } }`. `"full": true` means every one of the four lists was
exported whole (the first run, or after the server said the place the last run stopped at is gone):
the folder is a **snapshot** of everything the token's person can read (of the `--site`, if given),
not a delta. `"full": false` is a delta; `lists` says how each list was made.

### Loading it into the ERP

- **At least once, upsert by `id`.** The state file is written last, so a run that dies half way is
  repeated by the next one, and the same row can arrive twice. `id` identifies a row for good: insert
  it if the ERP has not seen it, update it if it has.
- **`deleted`** is `true` for a row that has been cancelled (a labour entry, parts movement or other
  cost corrected by a retract, a deleted order line, a line of a deleted order). The cancelling row
  itself is not written. A delta announces a cancellation once, and so does a full export for the rows
  that are still in the server: a row cancelled before the first run arrives once, already `deleted`.
- An order that changes arrives with all its lines, so its lines are always there to upsert together.
- **After a full export, retire what is absent.** A folder whose `manifest.json` says `"full": true` is
  everything the token's person can read now. A row the ERP holds whose `id` is **not** in it (in
  `costs.csv` or in `purchase-orders.csv`) is gone: the server was restored from a backup that did not
  have it, or the person can no longer read it. Retire it in the ERP. A delta never says this: an
  absent row in a delta is only unchanged.

### When a full export is needed

The script does it by itself when the server says the place it stopped at is no longer known, and says
so on standard error («a full export follows»; the folder's `manifest.json` then says `"full": true`):

- **The server was restored from a backup** (a restore begins a new history).
- **No run for about 180 days** (the server keeps its change history that long).

You delete the state file yourself, and the next run is a full export, in these cases:

- **The role or sites of the token's person changed.** What a person can read is decided now, not when
  a row changed, so rows that have only just become readable are not in the changes.
- You want to start over for any other reason. (A different `--site` or `--server` than the state file
  was made for is refused with exit 2 until you do.)

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. Standard error says how many rows each file got. |
| 1 | The server or the network refused or could not be reached (a revoked token, a bad certificate, a timeout). Nothing was written and the state file is unchanged. The message is on standard error and never holds the token. |
| 2 | The arguments (a `--server` with a path included), the token or the state file are wrong. Nothing was done. |

### If you change it

Keep the pieces: the token from a file, the certificate from a file, one folder per run, the state
file written last, the files private to you, and anything the server says cleaned of control
characters before it reaches a terminal. Do not turn certificate checks off to make an error go away; give the script the
plant's certificate instead. A token with "Read and write" access works, but the script warns that "Read
only" is enough.
