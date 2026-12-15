---
title: Export
video:
---
Your plant's data as CSV or Excel (xlsx) for a spreadsheet, or JSON for another program. Managers
and admins use it.

## What you can do

- Pick a **Site** or **All my sites**, and a **From** and **To** date for work orders, requests and
  downtime; empty dates export everything.
- Download any list — assets, locations, work orders, requests, downtime, parts, vendors and more —
  with its **CSV**, **JSON** or **xlsx** button.
- **Labour**, **Other costs** and **Costs by GL code** are money files: they hold only the sites where
  you see costs. Under **All my sites** they leave out a site where you are an operator, and for
  that site their buttons stay off.
- In the other lists that hold money — work orders, assets, parts, movements, vendor prices and
  stock counts — the money columns are empty for a site where you do not see costs. The rest of the
  row is there.
- The requests file has a last column, **kind** (`request` or `remark`), and the work orders file a
  last column, **quick_fix** (`yes` for a quick fix). A manager's requests file leaves out
  **Floor only** remarks; an admin's carries them.
- Tick **Include deleted records** to add records that were deleted.
- As an admin, press **Everything (JSON)** for every record you can read in one file.

**Tip:** exports come from the server, so this device must be online; the assets and parts CSV
files open in their imports as they are.
