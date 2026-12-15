---
title: LineKeeper devices
video:
---
The LineKeeper On devices connected to machines, and the links that connect them. For admins.

## What you can do

- Read the list: each link's name, the **Machine**, the **Device** (its name and software once it
  has connected), its **Last contact** and its **State**: **Waiting for the device** (the link is
  made, no device has used it yet), **Connected** or **Revoked**.
- Press **Revoke** to cut a device off at once: its next call is refused and it stops sending. To
  use it again, connect it again from the machine's page.
- Links are made on the machine's own page, with **Connect device…** (admins). A machine has one
  device at a time.

## What a connected device sends

- **Stops.** A stop the device sees appears on the machine's page from the minute it began, marked
  **From the device**, and ends by itself when the machine runs again. The alarm that stopped the
  machine is added to the stop's note as a line **Alarm** with its code and text. A stop someone
  started by hand in the last 15 minutes is taken over, not doubled.
- **Call maintenance.** When someone presses it on the device's panel, a request **Help
  requested: …** appears on the machine, **Critical** and linked to the stop when the machine is
  stopped. Pressing again in the same stop or within 15 minutes adds a comment, not a second request.
- **Findings.** A fault the device keeps finding (a step that never comes, a signal that never
  changes) opens a request **Device finding: …**, high for a critical finding, medium for a warning.
  There is one open request per finding: when the device no longer sees it, or sees it again, it
  comments on the same request, and closing it is up to you. A finding never makes a work order.
- **Run hours and cycles.** They arrive as the machine's meters **Run hours (LineKeeper)** and
  **Cycles (LineKeeper)**. A PM schedule by meter on them makes its work orders by itself.
- **Files.** The PLC program and the HMI project appear in the machine's Documents as **PLC program
  (LineKeeper)** and **HMI project (LineKeeper)**; a new revision comes only when the file changes.
- **What it saw.** A device with newer software also fills **What the machine saw** under a stop,
  the **Machine map**, **Recovery readiness** and **On the drawing** in Parts and BOM (online only).

## What a connected device reads

A device with newer software also reads this machine's record here, so the mechanic at the machine
sees it on the device's **Equipment** page: open work orders, the repairs of the last three years
with their cause and what was done, planned maintenance with its next date, the parts used and the
components fitted or taken out, including the machine's sub-assets. No names of people and no costs
go to the device, and it changes nothing here. When a part used here has the same manufacturer
number as a part on the machine's drawing, the device shows **Last replaced …** beside that part.
The device asks every 15 minutes and keeps the last answer for when this server cannot be reached.

## Connecting a device

1. On the device, open Settings, **LineKeeper Up**, **Connect with the LK Up app**. It shows a QR
   that works once, for ten minutes.
2. In the LineKeeper Up phone app, open the machine, press **Connect device…**, **Make the link**,
   then **Scan the device QR**.
3. Press **Open the device page**. The phone's browser opens the device's own page, which names this
   server and the machine; press **Connect** there. The device then says it is connected, and the
   state here turns **Connected**.

Without the phone app, or when the QR cannot be read, press **Copy the link** and paste it on the
device (Settings, LineKeeper Up, Paste the link).

**Tip:** the link holds a key that is shown only once, in that window. If you closed it before the
device was connected, revoke the link and make a new one. The phone must be on the same network as
the device to open its page. LK Up never sends commands to a device: the device sends, and reads
back the state of the requests it made and the machine's record.
