---
title: Automations
video:
---
Rules that route requests, assign work and escalate what waits. For managers and admins; the rules
live on the server, so this page works online.

## What a rule is

A rule is **when** something happens (or something has waited too long), **where** (one site, or all
sites for an admin), **only if** some conditions hold, **then** one to five actions. Rules are tried
in the order of the list, and **Up** and **Down** change that order: when one event starts several
rules, they run in that order, so if two of them fill the same field the one higher in the list
wins. Every rule can be switched on and off; a rule that switched itself off says why. You can
have up to 50 rules for each site and 50 for all sites.

An all-sites rule works at the sites where the person who saved it has a role. Its page lists them
under **Works at**, and the list carries a quiet note when that is not every site. A request at
any other site is not matched; that is not a failure.

## What starts a rule

- **Events**: a request is created, a work order is created, changes status or is done, a machine
  stops or runs again, a part falls below its minimum.
- **Waits**: a request stays new, a work order stays without an assignee, is not started, is past
  due or stays on hold, a machine stays down, a purchase order waits for approval. You give the
  minutes, and may repeat every so many minutes up to ten times.

A wait watches only what starts waiting **after** the rule began. A rule you make now does not
notify you of everything that has already been waiting for days.

## Only if

Conditions narrow a rule: an asset (it counts everything under it too), a category, a priority, a
type, the new status, a downtime reason, or **During shift**. Every condition you add must hold.
For "this or that", make two rules.

## What a rule can do

- **Assign to** a person, or to the category's responsible person; **Set the team**; **Raise the
  priority**; **Set the category**; **Set the due time**. These only fill an empty field or raise;
  they never overwrite what a person chose. (One limit: a choice made offline on a phone that
  reaches the server after the rule filled the same field does not win; it shows as a conflict
  note.)
- **Create a work order** from a template when a machine stops or a work order is done.
- **Notify** people: named people, a team, the site's managers, the assignee, or the category's
  responsible person. They get it only if they can read the record. A note can use `{number}`,
  `{title}`, `{asset}`, `{site}`, `{minutes}` and `{rule}`.
- **Post to a webhook** (administrators): the event goes out like any other webhook delivery, with
  the kind `automation.fired`.

A rule never closes a work order, changes a status, approves, deletes, or touches money or stock.

## Who a rule acts as

The person who last saved a rule is its **owner**. Every change the rule makes is checked as if that
person made it by hand, at that moment. If the owner loses the right (for example they are no
longer a manager of the site), the rule **switches itself off** at its next run and tells the
admins and the owner. Open it, edit, and save it to take it over.

A rule also switches itself off when its actions fail five times in a row, or when it keeps going
over 60 runs a minute for three minutes in a row (a loop, or a broken integration). One burst — a
big batch of requests that arrives at once, or a generator that makes many work orders — is not
that: the rule runs 60 times in that minute and skips the rest, which are **not tried again** (the
run log says so). A waiting rule keeps to the same limit: what falls due together fires 60 a
minute, the rest a minute later, and nothing is dropped.

## Presets

**From a preset** fills the form with a common rule: **Route requests**, **Line is down**,
**Request waits** and **High priority unassigned**. Nothing is saved until you press **Add rule**.

## Try on a record

On a rule's page, type a number (or the machine, for a stop) and press **Try**. The server says
whether the rule matches that record and what each action would do ("Would set the category
Electrical", "Would skip: already assigned"). Nothing is changed.

## The run log

Each time a rule runs, one line is kept for 30 days: when, the record, the result, and one line per
action with its reason, the people told and the work order made. Filter by **Done**, **Skipped**,
**Failed** or **Waiting**. A run is carried out a moment after it is made; if the record has
changed since so that the rule no longer fits, or moved to another site, the run is skipped. Admins
read the log of every rule; managers, of the sites they lead.

## Routing requests

The responsible person of a category stays where it was: it is told of a new request and filled in
when the request is accepted. To route by machine or site, use a rule such as **Route requests**.
