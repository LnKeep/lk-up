---
title: People
video:
---
Everyone in the organization and their role on each site. Managers and admins open it; only an
admin adds, changes or removes people.

## What you can do

- Find a person by name or email with **Search**, and narrow the list by **Role** or **Site**.
- See each person's roles per site, their **Hours per week** (a gray number is the organization's
  default) and whether they are **Active** or **Removed**.
- As an admin, **Add person** with a name, an optional email, a role and a site, or add many at
  once with **Import CSV**.
- Open a person to see their profile, sites and roles; an admin also manages their password, PIN,
  invites and devices there.
- Tick **Show removed** to list people who were removed.

## When a person is removed or loses their last site

- **Remove person** signs the person out on every device at once — also on one you revoked — and
  stops their API tokens for good; their unused invites, and the unused invites they made for
  others, are deleted (and an invite they made stays refused even if a backup later brings it
  back). Each device clears its copy of the plant's data the next time it reaches the server. Changes a device had not sent yet are lost, and restoring a backup later does not bring
  them back — the dialog lists the devices that hold such changes (the number is "up to": it counts
  the device's whole queue). Work orders, comments and history stay. A removed person cannot be
  added back.
- What the person made for others keeps working, so the dialog lists it: the API tokens they
  created (revoked with the removal unless you uncheck the box), the webhooks they set up (review
  them under **Settings → Webhooks**) and the contractor links they issued (valid until they
  expire). The dialog also says how many unused invites the person made for others stop working —
  make new ones after the removal. If one of their devices is the server's own Mac app, open the Mac
  app after the removal and connect it again, or its automatic backups stop. The tokens are revoked
  before the removal itself is written: if the server then refuses the removal (for example you were
  made a non-admin in the meantime), the revoked tokens stay revoked and the person is still there.
- A person whose **last site** is removed stays signed in but sees nothing: their device shows "No
  access to any site" and keeps only their own name, and they get no notices by e-mail, Telegram or
  the bell and are shown no photos. Add them to a site again, even the same one, and everything
  comes back after their next sync. Nobody can remove themselves, take their own last site or lower
  their own role, also by deleting the membership that holds their highest role while only a lower
  one is left; another administrator can. A change the server refuses for one of these rules says
  so under **Needs attention**. A site membership keeps its person and its site: to
  move someone, remove them from the site and add them to the other.

**Tip:** a manager sees the people of their own sites and can set their hours per week; everything
else is changed by an admin.
