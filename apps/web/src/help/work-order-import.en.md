---
title: Import work orders
video:
---
Bring the history of your old system in from a spreadsheet, one row per work order. For managers
and admins, and it needs a connection to the server.

## What you can do

- Choose a **CSV or Excel file** (.csv or .xlsx; a workbook with several sheets asks which
  **Sheet**) or paste the rows (**Read the pasted rows**); **Excel workbook** saves all five templates as one
  .xlsx with drop-downs and formats (also at lnkeep.tech/up/templates); **Download a template** shows
  the columns.
- Pick the **Source** if the file is another system's export, then check **Columns**: each column
  of the file goes to a field, or is ignored.
- Read the **Preview**: each row says whether it is new, unchanged or has a problem; tick **Only
  rows with problems** to see just those.
- Choose what happens **When a record already exists**: **Report it as a problem**, or **Update it
  from the file** (never its status, labour or money).
- Import the clean rows. Done and closed rows are history: nobody is notified, labour goes to the
  assignee, and costs become **Imported parts** and **Imported other** lines.

**Tip:** give every row its id from the old system (**External ref**): importing the file again
then makes no copies.
