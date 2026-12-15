---
title: Asset
video:
---
One machine, sub-assembly or position on one page: its facts and status, QR label, work orders,
documents, parts and history. Opened from a label scan, it starts with what your role needs first.

## What you can do

- Read the **Machine note** at the top first: what misbehaves, what to do before start. Technicians
  and up write it with **Add a machine note** or **Edit note** (an empty text removes it).
- Press **Machine stopped** when it stops and **Machine running again** when it runs; downtime and
  reliability are counted from these. When nobody said why it stopped, technicians and up can pick
  a **Reason** beside **Machine running again**; leaving it keeps **Not specified**.
- Operators end a stop too, whoever recorded it: **Machine running again** is there for a stop a
  mechanic forgot to end and for one from a report or a LineKeeper device, not only for their own.
  Operators do not pick the **Reason**.
- While a machine is stopped, technicians and up see **While it is stopped** under **Down since**:
  the planned maintenance of the machine (and of its sub-assemblies and positions) that falls due
  in the next 14 days. **Do it now** makes that work order today, with the schedule's checklist,
  instead of waiting for its lead time; it works offline, and a second press or a second phone
  still makes one order. Schedules that count by a meter, rounds over several machines and
  schedules that absorb others are not made early here: **Open schedule** takes you to them. A
  schedule that asks for a label scan has **Do it now** for managers only.
- **Report a problem** (everyone) or start a **New work order** (technicians and up). **Quick fix**
  beside it records a repair you just did with no one having written it down: pick the time (15
  minutes is already chosen), add what you did by text or voice if you like, and **Confirm** — a
  finished work order marked **Quick fix**, with the time as labour. **Tell the
  mechanic** sends a few words, a photo or a voice note to the site's technicians without
  making a request; viewers have neither button.
- Technicians and up read **Reliability (last 90 days)** with **Repeats**: repairs that came back
  with the same problem code within 90 days of the previous one.
- A note at the top, **3 remarks in 14 days — make a work order**, appears for technicians and up
  when three remarks (in any state) came in on this machine within 14 days and no work order has
  been made since; it opens **New work order** filled from the newest remark. For a manager,
  floor-only remarks count as a number only, so then the form opens empty on the machine.
- Press **Case PDF** under **Reliability** for one printable sheet of a machine: pick **Last 90
  days**, **Last 12 months** or a **Custom range** (up to two years), and it lists the stops and
  their hours by reason (the machine's sub-assemblies and positions count with it), the maintenance
  cost, the top three causes and the repeats. Cost lines show only to people who see costs; with a
  cost of a downtime hour set in Settings → Document theme it adds the cost of the breakdown hours.
  It needs the server.
- See its work orders (open ones first), **Positions** or the installed component, meters,
  **Documents**, the **Bill of materials** and the full **History**. Its **Remarks** chip lists the
  operators' remarks with the mechanic's **Seen by** and **Fixed by**; a quick fix is one line,
  **Quick fix**, with its minutes and who did it.
- When a manager chose an **Operator check** for the machine, everyone but an operator reads it
  among the facts, with **Last:** the time, who and how many were a **No**; technicians, managers
  and admins also get **Check the machine** among the buttons (see Check the machine). History
  lists each check as one line, **Check**, with who ran it and how many were a **No**; it opens the
  check's page (see Check). While a moment the check is asked at is unanswered, the same row says
  **Check due: after washdown · since 05:30**. A **Washdown done** shows in the History as one line
  (see Scan); when the crew answered the machine's washdown checklist, that line also says who and
  how many were a **No**, and opens the answers.
- **Print label** prints this asset's QR label.
- A tool shows **Tool** at the top: who has it, **Check out to me**, **Check out…**, **Check in**
  and its checkouts.
- Admins: **Connect device…** connects a LineKeeper On device to this machine; its stops then arrive
  here as downtime (see LineKeeper devices in Settings).
- A machine with a LineKeeper On device shows **Recovery readiness** after Documents (technician and up,
  and viewers; online only): one row per thing the device has saved for a recovery - the PLC
  program, the HMI project, drive parameters, the controller identity, the device configuration
  backup and the recordings - each with a lamp: **Saved** (green), **Out of date** (amber),
  **Missing** (red) or **Unknown** (a grey, hollow lamp: the device does not know, which is never
  good news), when it was saved, and the device's own note. It is what the device last reported; if
  that is more than a day old the page says when the device last called. Open **Control cabinet**
  for the modules the saved program expects, with their catalog number and **Rev** (what the
  program expects, not what is plugged in), and **In stock?**: the spare part whose manufacturer
  part number is that catalog number (with or without the series letter, `1734-IB8/C` = `1734-IB8`)
  and how many are in the storeroom of this site. The page only reads; nothing is sent to the device.
- A machine whose LineKeeper On device has named its mechanisms (a gate, an infeed, a capper) shows
  **Machine map** after Downtime (technician and up, and viewers; online only): a chip per
  mechanism with a lamp and a word - **Finding** (red), **Slower than before** (amber) or **Nothing
  flagged** (a grey, hollow lamp: the device has no finding or slowdown for it, which is not the same
  as healthy). Tap a chip to see **Records that mention** that name: this machine's open work orders
  and requests, its sub-assemblies and positions, documents and parts whose title, description or
  name says it. The match is by the words alone - a record that calls the mechanism something else is
  not listed - and a name under three characters matches nothing.
- A machine whose LineKeeper On device has read its drawing shows **On the drawing** in **Parts and
  BOM**, after **Also fits** (technician and up, and viewers; online only): the part numbers the
  drawing prints, each with the maker and words, what it is for (**For TS1, TS2 (temperature
  controller)**), the sheet, and whether somebody has checked it (**Checked**, **Not checked**,
  **Read with doubt**). A number is **In this machine's parts** when a part with that number already
  fits the machine, **In your catalog** when such a part exists but does not fit this machine yet, and
  **Not in your catalog** otherwise; numbers are compared exactly, not by series or by words.
  Managers get **Add to this machine** (the part you have fits the machine), **Add as a new part** (a
  new part with the number and the drawing in its description, and its link to the machine),
  **Add all** (it says how many links and new parts first) and **Hide** (the number goes to
  **Hidden**, where **Show again** brings it back). A part made from the drawing has no stock: a
  number on the drawing is not stock, and nobody has checked that the part is fitted. The device
  never writes a part; only your tap does, and the part stays when the drawing changes.
- A stop its LineKeeper On device saw something behind shows **What the machine saw** under it in
  **Downtime** (technician and up, and viewers; online only): the device, whether that was at the stop
  or some minutes after it began (a finding usually opens a minute or two later), the finding, the two
  points it lies between, where to look and what to check first. The first thing the device said about
  a stop is kept; a later finding does not replace it. The same lines show on the work order made from
  the stop's request or from the finding's request, and the machine's scan page lists
  **Machine saw:** on the stop. The page only reads.
- Leave a **Voice note** about the machine (**Record a voice note** under **Voice notes**) and play
  the ones others left. A note is up to 3 minutes and is stored like a photo: it syncs later if you
  are offline and everyone who can see the asset can play it. The History lists it as **Voice note
  added**.
- Managers: **Edit**, **Add photo** or **Replace photo**, and **Delete…**, which names what must be
  moved or deleted first.

**Tip:** the page reads this device, so you can mark a stop or report a problem offline; it syncs
later.
