---
title: Import people
video:
---
Add many people at once from a spreadsheet (CSV or Excel). For admins, and it needs a connection to
the server.

## What you can do

- Choose a **CSV or Excel file** (.csv or .xlsx; a workbook with several sheets asks which
  **Sheet**) or paste rows into **Or paste the rows**; **Excel workbook** saves all five templates as one
  .xlsx (also at lnkeep.tech/up/templates); **Download a template** gives
  the columns name, email, role and site (locale is optional too).
- Match each column of the file to a field under **Columns**, or set it to **Ignore**; English and
  Spanish headers are recognised.
- Pick a **Role for rows without one** and, with several sites, a **Site for rows without one**.
- Under **When a record already exists:** choose **Report it as a problem** or **Update it from the
  file** (a person is found by email).
- Check the **Preview**: rows with problems are skipped, then press **Import** to add the rest.
- Your own row never changes your own role: when the file would, the preview says "Your own row:
  the role is not changed here." and the rest of the row (name, locale) is still updated.

**Tip:** the import adds people but sends no invites; open each person from the people list to
invite them afterwards.
