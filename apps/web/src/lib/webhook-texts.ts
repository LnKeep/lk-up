// The lines of the Slack and Teams webhooks (contracts §116.12): one sentence per event, in the
// language of the webhook or of the event's site. The server has no lingui runtime, so the
// sentences are declared here for lingui to extract into the web's catalogs (the one place the
// Spanish reviewer reads), and `tools/notify-texts.ts` copies them to the server's table
// (`bun run i18n:notify-texts`) by their `webhook:<kind>` comment; `webhook:test` is the line of
// «Send a test event» and `webhook:open` the label of the link. A kind may have several sentences
// (with and without `{by}`, `{vendor}`, `{site}`, `{asset}`); the server takes the first whose
// placeholders all have values, the one with the most placeholders first. Nothing in the app
// imports this file.

import { msg } from "@lingui/core/macro";

export const WEBHOOK_TEXTS = [
  // ----- work orders -----
  msg({ message: "{by} created {number}: {title}", comment: "webhook:work_order.created" }),
  msg({ message: "New work order {number}: {title}", comment: "webhook:work_order.created" }),
  msg({
    message: "{number} {title}: {from} → {to}",
    comment: "webhook:work_order.status_changed",
  }),
  msg({ message: "{by} finished {number}: {title}", comment: "webhook:work_order.done" }),
  msg({ message: "{number} is done: {title}", comment: "webhook:work_order.done" }),
  // ----- requests -----
  msg({
    message: "New request {number} at {site}: {title}",
    comment: "webhook:request.created",
  }),
  msg({ message: "New request {number}: {title}", comment: "webhook:request.created" }),
  msg({ message: "Request {number} accepted: {title}", comment: "webhook:request.accepted" }),
  msg({ message: "Request {number} rejected: {title}", comment: "webhook:request.rejected" }),
  // ----- purchasing -----
  msg({
    message: "{number} for {vendor} was submitted",
    comment: "webhook:purchase_order.submitted",
  }),
  msg({ message: "{number} was submitted", comment: "webhook:purchase_order.submitted" }),
  msg({
    message: "{number} for {vendor} was approved",
    comment: "webhook:purchase_order.approved",
  }),
  msg({ message: "{number} was approved", comment: "webhook:purchase_order.approved" }),
  msg({ message: "{number} was sent to {vendor}", comment: "webhook:purchase_order.sent" }),
  msg({ message: "{number} was sent", comment: "webhook:purchase_order.sent" }),
  msg({
    message: "{number} from {vendor} was received in full",
    comment: "webhook:purchase_order.received",
  }),
  msg({ message: "{number} was received in full", comment: "webhook:purchase_order.received" }),
  // ----- parts -----
  msg({
    message: "{number} {title} is below its minimum: {stock} left, minimum {minimum}",
    comment: "webhook:part.below_min",
  }),
  msg({
    message: "{title} is below its minimum: {stock} left, minimum {minimum}",
    comment: "webhook:part.below_min",
  }),
  // ----- downtime -----
  msg({ message: "{asset} stopped", comment: "webhook:downtime.started" }),
  msg({ message: "{asset} is running again", comment: "webhook:downtime.ended" }),
  // ----- assets and meters -----
  msg({ message: "New asset {number}: {title}", comment: "webhook:asset.created" }),
  msg({ message: "New asset {title}", comment: "webhook:asset.created" }),
  msg({ message: "{meter} on {asset}: {value}", comment: "webhook:meter.reading" }),
  msg({ message: "{meter}: {value}", comment: "webhook:meter.reading" }),
  // ----- the test event and the link -----
  msg({
    message: "Test from LineKeeper Up: this channel will receive the events of {name}",
    comment: "webhook:test",
  }),
  // A context of its own: a bare «Open» is the work order status («Abierta»), this is the verb.
  msg({ message: "Open", context: "webhook: open the record", comment: "webhook:open" }),
];
