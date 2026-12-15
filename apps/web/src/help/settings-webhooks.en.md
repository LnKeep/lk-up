---
title: Webhooks
video:
---
Send events from LineKeeper Up to your ERP, to Slack or to Microsoft Teams as they happen. For
admins; the webhooks live on the server, so this page works online.

## What you can do

- **Add webhook**: a name, the address to post to, the format, the site (or all sites), the language
  and the events you want. The secret is shown once, right after.
- See each webhook's state, its last success and how many events are **waiting**; open one to read
  its delivery log.
- **Send a test event** to check the address. It answers **Delivered** with the code and the time, or
  **Failed** with the reason: the code the address returned, a refused connection, no answer in time,
  or a certificate problem. It never shows what the address said back.
- **Pause** a webhook. Events that happen meanwhile are kept; **Resume** sends them or, with **Skip
  them**, forgets them.
- **Rotate secret** to get a new one; the old one stops working at once.
- Open a delivery in the log to read the body that was sent, and press **Send again**; **Send the
  failed again** does it for every failed one.

## Formats

- **JSON**: the whole event, for a script or an ERP. Every field below is in it.
- **Slack**: one line of text with an **Open** link to the record, for a Slack incoming webhook.
- **Microsoft Teams**: the same line as a card with an **Open** button, for a Teams Workflows
  webhook.

The line is written in the language you choose for the webhook, or in the language of the event's
site.

## The JSON event

Each request is one event: `v`, `id` (the same for every try, so your receiver can ignore a repeat),
`kind` (for example `work_order.done`), `at` (when it happened on the device), `epoch` and `seq`
(its place in the server's log), `site_id`, `entity`, `actor` (the person, a contractor of a link,
or the system), `record` (the record as the server holds it), `changed` (what the change was, as
before and after), `detail`, `people` (ids and names, nothing else), `url` (a link to the record
when the server knows its address). Phone numbers, emails, checklists and requesters' contact
details never leave. A test event has `test` set.

## Checking the signature

Every request carries `X-LKUP-Signature: t=SECONDS,v1=HEX`.

1. Take the body exactly as it arrived, before any parsing.
2. Compute the HMAC-SHA256, in hex, with the whole secret (it starts with `whsec_`) as the key, of
   the text `t`, a dot, then the body. In Node: `createHmac("sha256", secret).update(t + "." +
   body).digest("hex")`.
3. Compare it with `v1` (in Node, `timingSafeEqual`), and refuse a `t` that is more than five
   minutes from your clock.

## Retries and pausing

A delivery counts as done when your address answers 200 to 299. Anything else is tried again after
30 seconds, then 1, 2, 4, 8, 16 and 32 minutes and an hour, ten tries in all (about three hours);
then it is ***Failed***. A slow answer (over 10 seconds), a redirect and an invalid certificate also
count as a failed try. After ten failed events in a row the webhook **pauses itself** and every
admin gets a notice; fix the address and **Resume**.

The same event can arrive twice (for example after a timeout); the `id` is the same, so ignore the
second.

## After a restore from a backup

When the server is restored from a backup, webhooks and their deliveries are as the backup held
them, and this page says on which day the server was restored. Changes that phones send again
afterwards, such as a work order marked Done while the phone was offline, are not announced to
webhooks. Check the systems that depend on them.

## Addresses

An address on the plant's network, such as an ERP at `http://192.168.1.20:8080/in`, is fine. The
server's own address and link-local addresses are refused. Certificates are always checked: for a
server with a self-signed certificate use `http://` on a network you trust.
