# QR codes — who scans what, and what happens

Status: written 2026-09-27 with the owner. Decisions of that day: publish `qr.linekeeper.net` (a separate
session, `docs/NEXT_SESSION_QR.md`); the scan landing by role and "already reported" go into the phase-2
session (`docs/NEXT_SESSION.md`), labels for lines/areas and for part bins too. Plan 5.8 is the source for
the formats; this note is how people use them.

## The codes

| Code | Text | Where it hangs | What it does |
|---|---|---|---|
| **Plant QR** | `lkup://connect?url=…&fp=…&id=…` | Poster from the Mac app (Plant QR) or Settings → Server | The server's address and certificate fingerprint. Grants nothing by itself. |
| **Invite QR** | the plant QR + `&invite=XXXX-XXXX` | The Mac app → People, one per person, single use | Connects the phone and signs that person in. |
| **Machine label** | `https://qr.linekeeper.net/a/<asset ulid>?s=<instance id>` + the code (`A-0042`) printed large | On the machine; Assets → Print labels (Letter 3 × 10 or 50 × 25 mm) | Opens the machine's page — from the phone's replica, so offline too. With the phone's own camera: the app when it is installed (universal / app link), else the label page on `qr.linekeeper.net`. |

Rules that do not change: the label host is used for printed codes only, so a rebuild of the marketing
site can never break a label; every label carries the code in plain text, typed into the Scan field when
the QR is damaged; a label of another LineKeeper Up server says so; the plant QR is safe on a public wall.

## Scenarios

✅ works today · ⚠️ works, but should be better · ❌ does not work yet · ◻ planned (where)

### A new phone (anyone)
1. The phone's camera on the plant poster → the app opens, connects, trusts the certificate. ✅
2. Then the person's invite QR (from the admin's screen) → signed in; or **Ask for access** → the admin
   approves under Pending devices and picks the role. ✅

### Operator
- **The machine stopped.** Scan (the round button) → the machine → Report a problem: "machine stopped",
  photos, in Spanish if they like → sent now or when the network is back; the downtime starts with it. ✅
- **The machine runs again and nobody ended the stop.** Scan → the machine → **Downtime** → **Machine running again**: any
  operator of the site ends any stop — the mechanic's, a report's or a LineKeeper device's — and may say what happened; the
  reason, the start and the machine stay the mechanic's. The History of the stop says who ended it (contracts §173, task
  K.1, 2026-10-22). ✅
- **A manual or an instruction.** Scan → the machine → Documents (general documents; pinned ones open
  offline, full screen). ✅
- **Someone already reported it.** ✅ Built in the phase-2 session (contracts §39): the operator sees
  how many reports are open on the machine (the count only, never another person's request) with
  **I see it too** (a comment or a photo on that request, no new one); offline the line says it could not check.
- **Something is known about this machine.** ✅ The machine's pinned **Machine note** (contracts §153, 2026-10-21)
  is the first thing on the page, above everything else, read-only for operators and viewers.
- **Noticed something, not worth a report.** ✅ Built in task remark (contracts §165, 2026-10-21): scan → **Tell the
  mechanic** — a few words, a photo or a voice note to every technician of the site, no triage by a manager;
  **Floor only** keeps it from managers (operators and mechanics see it, an administrator can). The machine's page
  lists its recent remarks to the operators too; once a mechanic answers one, it moves to **What happened here** on
  the scan with its outcome, «Fixed by Tom · 14:40 — belt tightened» (contracts §167, task I.4, 2026-10-22).
- **Which machine is it?** ◻ Phase 2 session: labels for lines and areas → the location with its
  machines, and a report on the location when the machine is unknown.

### Technician
- **Called to a machine.** Scan → the machine: the **Machine note** first, then their own open work
  orders on this machine with **Start** (contracts §39, §153), the manual (offline), history, downtime. ✅
  They write the note themselves (**Add a machine note** / **Edit note**): what misbehaves, what to do before start.
- **What the operators noticed.** Scan → the machine: **Remarks on this machine** come first, above their own work
  (contracts §165, 2026-10-21); the bell and Telegram say «Remark from … on …». ✅
- **The operator hears back.** A mechanic taps **Seen** on a remark's row after a scan; the operator who wrote it
  reads «Seen by Tom · 14:05» on the remark and in the machine's list, and the bell and Telegram say «Tom saw your
  remark: …» (contracts §166, task I.2a, 2026-10-22). ✅
- **The mechanic fixed it on the spot.** A mechanic taps **Fixed…** on the remark's row, picks 5 / 15 / 30 / 60 minutes or
  another number, says what they did by text or voice, and **Confirm**: a finished work order marked **Quick fix** with
  that labour, the remark closed, the stop ended when the machine runs again; the operator reads «Fixed by Tom · 14:40 —
  belt tightened» and the bell and Telegram say «Tom fixed “…”: belt tightened» (contracts §166, task I.2b, 2026-10-22). ✅
- **It is more than a quick job.** A mechanic taps **Make a work order** on the remark's row: the New work order form
  opens with the machine, title and words of the remark filled in (a **Floor only** remark lends the machine alone);
  **Create work order** accepts the remark into it, and the operator's bell says «Your request … was accepted»
  (contracts §166.7, task I.2c, 2026-10-22). ✅
- **The operator told them out loud.** Nothing was written down: scan → **Quick fix** beside New work order, the
  machine already chosen and 15 minutes picked; change the time, add a line or a voice note if you like, **Confirm** —
  a finished work order marked **Quick fix** titled «Quick fix on <machine>», the labour, the stop ended when the machine
  runs again; no remark, so nobody is told (contracts §166.8, task I.3, 2026-10-22). ✅
- **What happened here.** Scan → the last block of the landing (a manager's too) lists the machine's last five events,
  newest first: remarks and how they ended, stops with the reason («Not specified» when nobody said, «From the device» and
  the alarm line from a LineKeeper device), quick fixes with their minutes and finished repairs, and the requests made;
  a row opens its remark, work order or request, **All history** goes to the History with its **Remarks** chip
  (contracts §167, task I.4, 2026-10-22). ✅
- **Before they start, after a washdown, when they finish.** Scan → **Check the machine** (the third tile, when a manager
  switched a procedure to **Operator check** and picked it in the machine's form): big **Yes** / **No**, a number where one
  is asked («Out of limits — counts as No»), **Done**, one `inspection` record; the tile then reads «Last: 06:05 · Olga ·
  1 No» for everyone of the site, and technicians and managers read it on the machine's page. Every **No** becomes a
  remark to the mechanics with the item's words, the operator's photo and a few words (the same No at the next check
  adds «Still no» to the remark still open), the check is a row of **What happened here** and a line of the History,
  and its page lists the answers (contracts §170, tasks I.7a and I.7b, 2026-10-22). ✅
- **The check asked by moment; Washdown done.** On the procedure, under **Operator check**, a manager ticks **When to ask**: at
  shift start, at shift end, after a washdown, after a stop (15 minutes or longer). Scan → **Check the machine** says
  «Check due: after washdown» until someone checks the machine (a late check clears it too), and technicians and
  managers read the same line among the machine's facts. Where the check asks after a washdown, **Washdown done** is a
  fourth tile for the operator and a button among the actions of every role but the viewer: one tap, «Washdown
  recorded», also offline; it is a comment of kind `washdown` on the machine, a line of **What happened here** and the
  History, and it notifies nobody. Nothing waits for the check (contracts §171, task I.8a, 2026-10-22). ✅
- **The washdown crew's list; what the washdown left.** On a procedure, under **Operator check**, **Use it as: A washdown
  checklist**; in the machine's form **Washdown checklist** picks it (the Operator check select no longer offers
  lists). Scan → **Washdown done** (every role but the viewer, also where the machine's check asks at no moment) shows
  the list's title and opens it: big **Yes** / **No**, a No with a photo and a few words; **Done** writes one batch
  — a remark to the mechanics per No, the run (an `inspection` of kind `washdown`), then the §171 `washdown` comment
  1 ms later — and the scan says «Washdown recorded · 1 left» and, where the check asks after a washdown, «Check due:
  after washdown» at once (the run is no check: not «Last», not a moment's answer, not in Checks). Every role's scan
  carries **Washdown left** with the open Nos of the newest run until the remark is Fixed, becomes a work order or is
  declined or merged, or a newer run answers it Yes; «Seen by Tom» does not clear it. History and the feed show one
  **Washdown done** line with the run's «Wes · 1 No». A machine with no list: **Washdown done** records at once, as
  before (contracts §172, task I.9a, 2026-10-22). ✅
- **The washdown crew: My machines today.** Settings → Teams → a team of operators → **Washdown crew**. A member's
  Home (an operator's) has **Scan a machine** first and **My machines today** above My requests: the machines of
  the crew's site with a washdown checklist, **Not washed** first, then the ones with a No still open («Washed 05:40
  · Wes · 1 left»), then the washed ones; **Check due** beside a machine whose check waits after the washdown. A row
  opens the machine as a scan does, and on a crew member's scan **Washdown done** is the first tile. Another
  operator's Home and scan are as before; the manager's **Today on the floor** says **Washdowns** «1 washed · 1 with a
  No» (the No is a remark and counts once, in Remarks) and the digest has a line too (contracts §172, task I.9b,
  2026-10-22). ✅
- **Found a problem.** Scan → New work order with the machine filled in. ✅
- **Back running.** Scan → Machine running again, or Done on the work order with "running again". ✅
- **Replace a motor.** ◻ Phase 2 (2b, track CI): scan the position → Replace; the position keeps its
  history, the old serial stays on the removed instance.
- **Take a part.** ◻ Phase 2 (2b, tracks PT/CN): part and bin labels; scan the bin → the part → take it
  into the current work order (offline, counted once), receive, count.
- **Proof of a PM round** (scan at the machine to tick the round). ◻ 1.1, optional per plant.

### Manager
- **Walking the floor.** Scan → the machine note, status, the downtime now, open work and requests,
  history. ✅ The landing puts downtime and open work first (contracts §39). With 2b also parts and cost.
- **Labels.** CSV import → Print labels in one document; reprint a damaged one. ✅ ◻ Part/bin and
  line/area labels with 2b.
- **Stock count.** ◻ Phase 2 (2b): scan bins, enter what is there → an adjustment with a reason.

### Admin
- The plant poster, invites, approving new phones. ✅
- A label from another plant's server is named as such. ✅

### Anyone with the phone's own camera on a machine label
- **App installed.** ✅ Built 2026-09-27 (the QR session): `qr.linekeeper.net` is a Vercel project of the
  site repository (folder `qr/`) with `apple-app-site-association` (`VZ69PZ34B9.net.linekeeper.up`,
  `/a/*` `/l/*` `/p/*`) and `assetlinks.json` (`net.linekeeper.up`, the Play signing key and the upload
  key); the app declares the universal link (iOS `applinks:`, the entitlement was still commented out in
  0.9.0) and the verified Android app link, and `links.ts` → the shared resolver `lib/asset-open.ts`
  opens the machine on `/assets/:id?from=scan` — the same path as the Scan button. Signed out → after
  sign-in; not synced yet → after the first sync; another server's label or unknown here → the Scan
  screen with its message. ⚠️ On the phones only with the next build (0.10.0 or later); the owner's CNAME
  `qr` → Vercel at GoDaddy makes the host live. Checks: `docs/PHONE_TEST.md` items 14–15.
- **No app (a contractor, a visitor, a new hire).** ✅ The camera opens the label page (EN + ES): what the
  label is, that the plant's admin invites, the code printed under the QR names the machine; no store
  badges while the apps are TestFlight / Play internal (phase 7 adds them), no analytics, the label id is
  not logged. "Open in the app" (`lkup://a/<ulid>?s=…`) for a phone that has the app but landed in the
  browser. A report without the app from outside the plant network still needs the cloud relay (phase
  4); on the plant's Wi-Fi the plant's own `/report` page stays the way (a poster link, not the label).

## Why the system camera matters most

People on the floor point the phone's camera, not the app's Scan tab. Until the label opens the app, the
round button is the only way — fine for trained technicians, a stumble for everyone else. That is why the
host was published first, in its own session (2026-09-27).
