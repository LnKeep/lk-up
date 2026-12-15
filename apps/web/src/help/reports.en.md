---
title: Reports
video:
---
Counts and totals for a period and a site, from the data on this device. Managers and admins use
it; every block says what its numbers are based on.

## What you can do

- Choose the **Period** — **This week**, **This month**, **This quarter** or **Custom range** —
  and a site.
- See work orders (with a **Quick fix** line after **Total**: the quick fixes, already counted
  above, as their own figures), requests, **PM on time**, downtime by reason or by asset, and **Reliability**
  (failures, MTBF, MTTR, availability) with the **Top problem codes** and **Repeats** (repairs that
  came back with the same problem code on the same machine within 90 days). A stop with no reason
  (**Not specified**) is not counted as a failure; a line under the figures says how many there
  are and for how long.
- **PM that caught nothing** (under **PM on time**) lists the schedules whose preventive work was
  finished at least 3 times in the period without finding anything — no failed checklist item, no
  work order made from the run, no parts used or reserved — with the hint to lengthen the interval
  or turn the schedule into a walk-round. It also lists the machines that broke down at least twice
  in the period although their PM was finished on time. A schedule with fewer than 3 runs is not
  judged (a note says how many), so choose a longer period for a monthly schedule. Breakdowns are
  the stops recorded with the reason **Breakdown**, as in Reliability. It has PDF and Excel like the
  other blocks and is not offered on dashboards.
- Check **Parts consumed**, **Stale stock** (parts not moved for 90, 180 or 365 days), labour hours
  and costs by asset, and **Technician load** for this week and the next three.
- **Did it help?** shows how often requesters said the fix helped, by asset and by technician.
- **Labour by person and day**, **Technician load** and the technician rows of **Did it help?** are
  the People reports. They appear only while the **People reports** module is on (Settings →
  [Modules](/settings/modules), an administrator); with it off, **Did it help?** lists assets only
  and their PDF and Excel files are refused. Records belong to the machine, not to the person.
- **Budget** (after Spend by month) sets a site's budget for a fiscal year against what was spent —
  by GL code and by month; with all sites it shows each site and a total per currency (the sites with a budget; a note names what the
  others spent). Parts count
  when they are received, with or without a purchase order, not when they are used; the opening stock
  of an import is not counted. That differs on purpose from Spend by month, which counts only receipts
  against purchase orders. If parts were used at a site that were never received there, a line says
  how much they were worth — that value is not in the budget.
- Press **Export as CSV** on any block to save exactly what it shows.

**Tip:** reports work offline too; when online, the reliability numbers are checked against the
server's figures.
