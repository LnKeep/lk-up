---
title: GL codes and budgets
video:
---
The accounting codes costs are booked to, and a budget for each site and fiscal year. Managers
and admins keep this page; what a budget holds is read in **Reports → Budget**.

## What you can do

- **Add GL code**: a **Code** (for example 6100), a **Name**, and **Where** it applies — all sites
  (administrators only) or one site you manage. A manager changes the codes of their own sites; the
  codes for all sites, and which code a category maps to, are the administrators', because a report
  reads them when it is opened and a change would move every site's history. A code is never deleted: **Deactivate** it and no form offers it any more,
  while every cost and order line that names it stays valid and counted.
- Map a category to a code in **Settings → Categories**; a work order's costs and a part's receipts
  follow its category. A purchase order line and a single cost can name another code.
- **Fiscal year** (administrators): the month the year starts in. A year is named by the year it
  starts in, so with April it runs "Apr 2026 – Mar 2027".
- **Budgets**: pick a **Site** and a **Fiscal year**, type an amount for the **Site total** and, if
  you want, for single codes, and press **Save**. Leave an amount empty for none. Type an amount
  with at most two decimals and no thousands separator (10000.50); a number like 10,000 is refused
  rather than guessed. Money is in the site's currency.

**Tip:** parts count as spend when they are **received** (with or without a purchase order), not when
they are used, and the opening stock of a parts import is not counted. This differs on purpose from
**Spend by month** in Reports, which counts only receipts against purchase orders. Nothing is blocked
or sent when a budget runs out — the order and cost forms only say how much is left.
