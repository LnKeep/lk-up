// Contracts §116.14, Settings → Webhooks over a scripted server: the list with its states and the
// reader's notices, the add form (errors under their fields, the server's refusals in words, the
// secret shown once), one webhook's page (the test event inline, Pause / Resume with the choice for
// the waiting events, Rotate, Edit, Delete) and the delivery log (the filter, a row opened with its
// body and Send again, Send the failed again, Load more), and the offline note.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WebhookPage } from "../pages/settings/WebhookPage.tsx";
import { WebhooksPage } from "../pages/settings/WebhooksPage.tsx";
import { createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

const NOW = Date.now();
const DAY = 86_400_000;

const KINDS = [
  "work_order.created",
  "work_order.status_changed",
  "work_order.done",
  "request.created",
  "request.accepted",
  "request.rejected",
  "purchase_order.submitted",
  "purchase_order.approved",
  "purchase_order.sent",
  "purchase_order.received",
  "part.below_min",
  "downtime.started",
  "downtime.ended",
  "asset.created",
  "meter.reading",
];

const READER = {
  epoch: "E1",
  seq: 10,
  seq_high: 10,
  lag: 0,
  last_error: null,
  last_error_at: null,
  gap: null,
};

function webhook(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "01K00000000000000000000W01",
    name: "ERP",
    url: "http://erp.plant.example:8080/in/SECRET-PATH",
    kinds: ["work_order.created", "work_order.done"],
    site_id: null,
    format: "json",
    locale: null,
    active: true,
    paused_reason: null,
    paused_at: null,
    failures: 0,
    last_success_at: null,
    last_failure_at: null,
    secret_rotated_at: null,
    created_by: "P1",
    created_at: NOW - DAY,
    updated_at: NOW - DAY,
    secret_hint: "whsec_…aB3x",
    pending: 0,
    failed_30d: 0,
    ...over,
  };
}

function delivery(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "D1",
    webhook_id: "01K00000000000000000000W01",
    event_id: "EV1",
    kind: "work_order.created",
    epoch: "E1",
    seq: 7,
    site_id: SITE_1,
    status: "delivered",
    attempts: 1,
    next_at: null,
    last_attempt_at: NOW,
    response_code: 200,
    duration_ms: 84,
    error: null,
    test: false,
    created_at: NOW,
    delivered_at: NOW,
    ...over,
  };
}

/** A scripted server for the webhook routes; `state` is what the next GET answers. */
function server(state: {
  webhooks: Array<Record<string, unknown>>;
  reader?: Record<string, unknown>;
  deliveries?: Array<Record<string, unknown>>;
  next?: string | null;
  respond?: (call: FakeCall) => ReturnType<typeof Object> | undefined;
}) {
  return (call: FakeCall) => {
    const custom = state.respond?.(call);
    if (custom) return custom as { status: number; body?: unknown };
    if (call.path === "/api/admin/webhooks" && call.method === "GET") {
      return {
        status: 200,
        body: { webhooks: state.webhooks, kinds: KINDS, reader: state.reader ?? READER },
      };
    }
    if (call.path.includes("/deliveries") && call.method === "GET") {
      const status = new URL(`http://x${call.path}`).searchParams.get("status");
      const list = (state.deliveries ?? []).filter((d) => !status || d.status === status);
      return { status: 200, body: { deliveries: list, next: state.next ?? null } };
    }
    return undefined;
  };
}

function mount(rig: Awaited<ReturnType<typeof createAdminRig>>, path: string) {
  return render(
    <rig.App
      path={path}
      routes={
        <>
          <Route path="/settings/webhooks" element={<WebhooksPage />} />
          <Route path="/settings/webhooks/:id" element={<WebhookPage />} />
        </>
      }
    />,
  );
}

function setOnline(value: boolean): void {
  Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => value });
}

beforeEach(async () => {
  setOnline(true);
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
  setOnline(true);
  vi.restoreAllMocks();
});

describe("the list (contracts §116.14)", () => {
  it("one row per webhook: host only, format, site, events, state, last success, waiting", async () => {
    const rig = await createAdminRig(301, {
      api: server({
        webhooks: [
          webhook({ last_success_at: NOW - 3600_000, pending: 3 }),
          webhook({
            id: "W2",
            name: "Slack alerts",
            url: "https://hooks.slack.com/services/T0/B0/XXXX",
            format: "slack",
            site_id: SITE_1,
            kinds: KINDS,
            active: false,
            paused_reason: "admin",
          }),
          webhook({
            id: "W3",
            name: "Dead end",
            url: "http://10.0.0.9/x",
            format: "teams",
            active: false,
            paused_reason: "failing",
            failures: 10,
          }),
        ],
      }),
    });
    mount(rig, "/settings/webhooks");
    const rows = await screen.findAllByTestId("webhook-row");
    expect(rows.map((r) => r.textContent)).toEqual(["ERP", "Slack alerts", "Dead end"]);
    const row = (n: number) => rows[n]?.closest("tr") as HTMLElement;
    expect(row(0).textContent).toContain("erp.plant.example:8080");
    expect(row(0).textContent).not.toContain("SECRET-PATH");
    expect(row(0).textContent).toContain("JSON");
    expect(row(0).textContent).toContain("All sites");
    expect(row(0).textContent).toContain("2 events");
    expect(row(0).textContent).toContain("Active");
    expect(within(row(0)).getByTestId("webhook-waiting").textContent).toBe("3 waiting");
    expect(row(1).textContent).toContain("hooks.slack.com");
    expect(row(1).textContent).not.toContain("T0/B0");
    expect(row(1).textContent).toContain("Slack");
    expect(row(1).textContent).toContain("15 events");
    expect(row(1).textContent).toContain("Paused by an administrator");
    expect(row(2).textContent).toContain("Microsoft Teams");
    expect(row(2).textContent).toContain("Paused: deliveries kept failing");
    expect(rows[0]?.getAttribute("href")).toBe("/settings/webhooks/01K00000000000000000000W01");
    expect(screen.getByTestId("webhook-add")).toBeTruthy();
  });

  it("an empty list says so", async () => {
    const rig = await createAdminRig(302, { api: server({ webhooks: [] }) });
    mount(rig, "/settings/webhooks");
    expect(await screen.findByText("No webhooks yet")).toBeTruthy();
  });

  it("the reader's notices: a restore within 30 days, a stuck reader; an old gap is not shown", async () => {
    const gap = (reason: string, at: number) => ({
      reason,
      at,
      from_epoch: "E0",
      from_seq: 5,
      to_epoch: "E0",
      to_seq: 9,
    });
    const rig = await createAdminRig(303, {
      api: server({
        webhooks: [],
        reader: { ...READER, gap: gap("restore", NOW - 2 * DAY), last_error: "disk is full" },
      }),
    });
    mount(rig, "/settings/webhooks");
    const restore = await screen.findByTestId("webhook-notice-gap-restore");
    expect(restore.textContent).toContain("The server was restored from a snapshot on");
    expect(restore.textContent).toContain("some events may not have been sent");
    expect(screen.getByTestId("webhook-notice-error").textContent).toBe(
      "Events are not being read: disk is full. They wait until this is fixed.",
    );

    const old = await createAdminRig(304, {
      api: server({ webhooks: [], reader: { ...READER, gap: gap("restore", NOW - 40 * DAY) } }),
    });
    mount(old, "/settings/webhooks");
    await waitFor(() => expect(screen.getAllByText("No webhooks yet").length).toBeGreaterThan(0));
    expect(screen.queryAllByTestId("webhook-notice-gap-restore")).toHaveLength(1);
    for (const reason of ["pruned", "cursor_ahead", "epoch_unknown"]) {
      const r = await createAdminRig(305, {
        api: server({ webhooks: [], reader: { ...READER, gap: gap(reason, NOW - DAY) } }),
      });
      mount(r, "/settings/webhooks");
      expect((await screen.findAllByTestId(`webhook-notice-gap-${reason}`)).length).toBeGreaterThan(
        0,
      );
    }
  });

  it("after a restore from a backup the page says so for 30 days, with webhooks listed and also when the snapshot's tail was empty (review S3)", async () => {
    // The reader of a server restored from a snapshot it had fully followed: nothing unread was lost
    // (`from = to + 1`), yet phones' unsent work comes back quiet and is not announced. The page is
    // where an administrator learns that a restore happened, so the line must be there.
    const emptyTail = {
      reason: "restore",
      at: NOW - 3 * DAY,
      from_epoch: "E0",
      from_seq: 10,
      to_epoch: "E0",
      to_seq: 9,
    };
    const rig = await createAdminRig(307, {
      api: server({ webhooks: [webhook()], reader: { ...READER, gap: emptyTail } }),
    });
    mount(rig, "/settings/webhooks");
    const note = await screen.findByTestId("webhook-notice-gap-restore");
    expect(note.textContent).toContain("The server was restored from a snapshot on");
    expect(note.textContent).toContain("webhooks and deliveries are as the snapshot held them");
    // the list is there beside it
    expect(await screen.findAllByTestId("webhook-row")).toHaveLength(1);
    // the line goes after 30 days
    const old = await createAdminRig(308, {
      api: server({
        webhooks: [webhook()],
        reader: { ...READER, gap: { ...emptyTail, at: NOW - 31 * DAY } },
      }),
    });
    mount(old, "/settings/webhooks");
    await waitFor(() => expect(screen.getAllByTestId("webhook-row").length).toBeGreaterThan(0));
    expect(screen.getAllByTestId("webhook-notice-gap-restore")).toHaveLength(1);
  });

  it("the help page says that changes phones send again after a restore are not announced, in both languages (review S3)", async () => {
    const { helpPage } = await import("../help/help.ts");
    const en = helpPage("settings-webhooks", "en");
    const es = helpPage("settings-webhooks", "es");
    expect(en?.body).toContain("After a restore from a backup");
    expect(en?.body).toContain("Changes that phones send again");
    expect(en?.body).toContain("are not announced to");
    expect(es?.body).toContain("Después de restaurar una copia de seguridad");
    expect(es?.body).toContain("no se anuncian a los webhooks");
  });

  it("offline: the note, and nothing is asked of the server", async () => {
    setOnline(false);
    const rig = await createAdminRig(306, { api: server({ webhooks: [webhook()] }) });
    mount(rig, "/settings/webhooks");
    expect((await screen.findByTestId("webhooks-offline")).textContent).toBe(
      "Webhooks are kept on the server: connect to see or change them.",
    );
    expect((screen.getByTestId("webhook-add") as HTMLButtonElement).disabled).toBe(true);
    expect(rig.calls.filter((c) => c.path.startsWith("/api/admin/webhooks"))).toEqual([]);
  });
});

describe("adding a webhook (contracts §116.14)", () => {
  it("errors stand under their fields; the server's refusals are in words; the secret is shown once", async () => {
    let created = false;
    const rig = await createAdminRig(307, {
      api: server({
        webhooks: [],
        respond: (call) => {
          if (call.method === "POST" && call.path === "/api/admin/webhooks") {
            const body = call.body as Record<string, unknown>;
            if (body.url === "http://localhost:8420/x") {
              return { status: 400, body: { error: "url_self" } };
            }
            if (body.url === "http://169.254.169.254/x") {
              return { status: 400, body: { error: "url_link_local" } };
            }
            if (body.url === "ftp://x.example")
              return { status: 400, body: { error: "url_scheme" } };
            created = true;
            return {
              status: 201,
              body: { webhook: webhook({ name: body.name }), secret: `whsec_${"A".repeat(43)}` },
            };
          }
          return undefined;
        },
      }),
    });
    mount(rig, "/settings/webhooks");
    fireEvent.click(await screen.findByTestId("webhook-add"));
    const form = await screen.findByTestId("webhook-form");
    const within_ = within(form);
    // nothing typed: errors under name and address; clear every event: one under the events
    for (const box of form.querySelectorAll<HTMLInputElement>("input[data-kind]")) {
      if (box.checked) fireEvent.click(box);
    }
    fireEvent.click(screen.getByTestId("webhook-save"));
    expect(within_.getByText("Enter a name.")).toBeTruthy();
    expect(within_.getByText("Enter the address to post to.")).toBeTruthy();
    expect(within_.getByText("Choose at least one event.")).toBeTruthy();
    expect(rig.calls.some((c) => c.method === "POST")).toBe(false);

    // Select all, then the refusals
    fireEvent.click(screen.getByTestId("webhook-select-all"));
    expect(
      [...form.querySelectorAll<HTMLInputElement>("input[data-kind]")].every((b) => b.checked),
    ).toBe(true);
    fireEvent.change(screen.getByTestId("webhook-name"), { target: { value: " Plant ERP " } });
    const address = screen.getByTestId("webhook-url");
    for (const [url, words] of [
      ["http://localhost:8420/x", "That is the address of this server itself."],
      ["http://169.254.169.254/x", "Link-local addresses (169.254.x.x, fe80::) are not allowed."],
      ["ftp://x.example", "The address must start with http:// or https://."],
    ] as const) {
      fireEvent.change(address, { target: { value: url } });
      fireEvent.click(screen.getByTestId("webhook-save"));
      expect(await within_.findByText(words)).toBeTruthy();
    }

    // a good one: the site, the language and the format go with it, the secret dialog shows once
    fireEvent.change(address, { target: { value: "https://erp.example/hook" } });
    fireEvent.change(screen.getByTestId("webhook-format"), { target: { value: "slack" } });
    fireEvent.change(screen.getByTestId("webhook-site"), { target: { value: SITE_1 } });
    fireEvent.change(screen.getByTestId("webhook-locale"), { target: { value: "es" } });
    fireEvent.click(screen.getByTestId("webhook-save"));
    const dialog = await screen.findByTestId("webhook-secret");
    expect(created).toBe(true);
    const post = rig.calls.filter((c) => c.method === "POST").at(-1)?.body as Record<
      string,
      unknown
    >;
    expect(post).toMatchObject({
      name: "Plant ERP",
      url: "https://erp.example/hook",
      format: "slack",
      site_id: SITE_1,
      locale: "es",
    });
    expect(post.kinds).toEqual(KINDS);
    expect(screen.queryByTestId("webhook-form")).toBeNull();
    expect(within(dialog).getByTestId("webhook-secret-value").textContent).toBe(
      `whsec_${"A".repeat(43)}`,
    );
    expect(dialog.textContent).toContain(
      "Shown only now. Use it to check the X-LKUP-Signature header.",
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("webhook-secret-copy"));
    });
    expect(writeText).toHaveBeenCalledWith(`whsec_${"A".repeat(43)}`);
    expect(screen.getByTestId("webhook-secret-copy").textContent).toBe("Copied");
    fireEvent.click(screen.getByTestId("webhook-secret-done"));
    expect(screen.queryByTestId("webhook-secret")).toBeNull();
    // the secret is nowhere on the page any more
    expect(document.body.textContent).not.toContain("whsec_AAAA");
  });

  it("too many webhooks: the form says so and stays open", async () => {
    const rig = await createAdminRig(308, {
      api: server({
        webhooks: [],
        respond: (call) =>
          call.method === "POST" ? { status: 409, body: { error: "too_many" } } : undefined,
      }),
    });
    mount(rig, "/settings/webhooks");
    fireEvent.click(await screen.findByTestId("webhook-add"));
    fireEvent.change(screen.getByTestId("webhook-name"), { target: { value: "One more" } });
    fireEvent.change(screen.getByTestId("webhook-url"), {
      target: { value: "https://x.example/" },
    });
    fireEvent.click(screen.getByTestId("webhook-save"));
    expect(
      await screen.findByText("There are already 20 webhooks. Delete one first."),
    ).toBeTruthy();
    expect(screen.getByTestId("webhook-form")).toBeTruthy();
  });
});

describe("one webhook (contracts §116.14)", () => {
  const ID = "01K00000000000000000000W01";

  it("its settings, the secret hint, and a test event answered inline", async () => {
    let answer: Record<string, unknown> = delivery({ id: "T1", kind: "webhook.test", test: true });
    const rig = await createAdminRig(309, {
      api: server({
        webhooks: [webhook({ site_id: SITE_1, locale: "es", secret_rotated_at: NOW - DAY })],
        respond: (call) =>
          call.method === "POST" && call.path.endsWith("/test")
            ? { status: 200, body: { delivery: answer } }
            : undefined,
      }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    const facts = await screen.findByTestId("webhook-facts");
    expect(facts.textContent).toContain("http://erp.plant.example:8080/in/SECRET-PATH");
    expect(facts.textContent).toContain("Español");
    expect(facts.textContent).toContain("Work order created · Work order done");
    expect(screen.getByTestId("webhook-secret-hint").textContent).toBe("whsec_…aB3x");
    expect(facts.textContent).toContain("replaced");
    fireEvent.click(screen.getByTestId("webhook-test"));
    expect((await screen.findByTestId("webhook-test-result")).textContent).toBe(
      "Delivered · 200 · 84 ms",
    );
    answer = delivery({
      id: "T2",
      kind: "webhook.test",
      test: true,
      status: "failed",
      response_code: 500,
      error: "http_500",
    });
    fireEvent.click(screen.getByTestId("webhook-test"));
    await waitFor(() =>
      expect(screen.getByTestId("webhook-test-result").textContent).toBe("Failed: http_500"),
    );
  });

  it("Pause; Resume asks what to do with the waiting events (send or skip) and only then resumes", async () => {
    let state = webhook();
    const rig = await createAdminRig(310, {
      api: (call) => {
        if (call.method === "POST" && call.path.endsWith("/pause")) {
          state = webhook({ active: false, paused_reason: "admin", pending: 4 });
          return { status: 200, body: { webhook: state } };
        }
        if (call.method === "POST" && call.path.endsWith("/resume")) {
          state = webhook({ pending: 0 });
          return {
            status: 200,
            body: { webhook: state, waiting: (call.body as { waiting: string }).waiting },
          };
        }
        return server({ webhooks: [state] })(call);
      },
    });
    mount(rig, `/settings/webhooks/${ID}`);
    fireEvent.click(await screen.findByTestId("webhook-pause"));
    await screen.findByTestId("webhook-resume");
    expect(screen.getByTestId("webhook-state").textContent).toBe("Paused by an administrator");
    fireEvent.click(screen.getByTestId("webhook-resume"));
    const dialog = await screen.findByTestId("webhook-resume-dialog");
    expect(within(dialog).getByTestId("webhook-resume-send").textContent).toBe(
      "Send the 4 waiting events",
    );
    fireEvent.click(within(dialog).getByTestId("webhook-resume-skip"));
    await waitFor(() => expect(screen.queryByTestId("webhook-resume-dialog")).toBeNull());
    const resumes = rig.calls.filter((c) => c.path.endsWith("/resume"));
    expect(resumes.map((c) => c.body)).toEqual([{ waiting: "skip" }]);
    await screen.findByTestId("webhook-pause");
    // with nothing waiting there is nothing to ask
    state = webhook({ active: false, paused_reason: "failing", failures: 10, pending: 0 });
    fireEvent.click(screen.getByTestId("webhook-pause"));
    await screen.findByTestId("webhook-resume");
  });

  it("a webhook that paused itself says why", async () => {
    const rig = await createAdminRig(311, {
      api: server({
        webhooks: [webhook({ active: false, paused_reason: "failing", failures: 10, pending: 2 })],
      }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    expect((await screen.findByTestId("webhook-paused-note")).textContent).toContain(
      "It paused itself after 10 events in a row could not be delivered.",
    );
    expect(screen.getByTestId("webhook-state").textContent).toBe("Paused: deliveries kept failing");
  });

  it("Rotate secret asks first and then shows the new secret once", async () => {
    const rig = await createAdminRig(312, {
      api: server({
        webhooks: [webhook()],
        respond: (call) =>
          call.method === "POST" && call.path.endsWith("/rotate-secret")
            ? {
                status: 200,
                body: {
                  webhook: webhook({ secret_hint: "whsec_…zZ9y", secret_rotated_at: NOW }),
                  secret: `whsec_${"B".repeat(43)}`,
                },
              }
            : undefined,
      }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    fireEvent.click(await screen.findByTestId("webhook-rotate"));
    const ask = await screen.findByTestId("webhook-rotate-dialog");
    expect(rig.calls.some((c) => c.path.endsWith("/rotate-secret"))).toBe(false);
    fireEvent.click(within(ask).getByRole("button", { name: "Rotate secret" }));
    expect((await screen.findByTestId("webhook-secret-value")).textContent).toBe(
      `whsec_${"B".repeat(43)}`,
    );
    fireEvent.click(screen.getByTestId("webhook-secret-done"));
    expect(document.body.textContent).not.toContain("whsec_BBBB");
    await waitFor(() =>
      expect(screen.getByTestId("webhook-secret-hint").textContent).toBe("whsec_…zZ9y"),
    );
  });

  it("Edit saves through a PATCH; Delete asks with the name and leaves the page", async () => {
    const rig = await createAdminRig(313, {
      api: server({
        webhooks: [webhook()],
        respond: (call) => {
          if (call.method === "PATCH")
            return { status: 200, body: { webhook: webhook({ name: "Renamed" }) } };
          if (call.method === "DELETE") return { status: 204 };
          return undefined;
        },
      }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    fireEvent.click(await screen.findByTestId("webhook-edit"));
    expect(screen.getByText("Edit webhook")).toBeTruthy();
    expect((screen.getByTestId("webhook-name") as HTMLInputElement).value).toBe("ERP");
    fireEvent.change(screen.getByTestId("webhook-name"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByTestId("webhook-save"));
    await waitFor(() => expect(screen.queryByTestId("webhook-form")).toBeNull());
    expect(rig.calls.find((c) => c.method === "PATCH")?.body).toMatchObject({
      name: "Renamed",
      url: "http://erp.plant.example:8080/in/SECRET-PATH",
    });
    // no secret was asked for or shown by an edit
    expect(screen.queryByTestId("webhook-secret")).toBeNull();

    fireEvent.click(screen.getByTestId("webhook-delete"));
    const dialog = await screen.findByTestId("webhook-delete-dialog");
    expect(dialog.textContent).toContain("Delete");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Webhook deleted")).toBeTruthy();
    expect(
      rig.calls.some((c) => c.method === "DELETE" && c.path === `/api/admin/webhooks/${ID}`),
    ).toBe(true);
  });

  it("an unknown webhook is a plain not-found", async () => {
    const rig = await createAdminRig(314, { api: server({ webhooks: [] }) });
    mount(rig, `/settings/webhooks/${ID}`);
    expect(await screen.findByText("Webhook not found")).toBeTruthy();
  });
});

describe("the delivery log (contracts §116.14)", () => {
  const ID = "01K00000000000000000000W01";
  const log = [
    delivery({ id: "D1", seq: 9, status: "delivered" }),
    delivery({
      id: "D2",
      seq: 8,
      kind: "work_order.done",
      status: "failed",
      attempts: 10,
      response_code: 500,
      error: "http_500",
      delivered_at: null,
    }),
    delivery({
      id: "D3",
      seq: 7,
      kind: "part.below_min",
      status: "pending",
      attempts: 2,
      next_at: NOW + 60_000,
      error: "timeout",
      response_code: null,
      delivered_at: null,
    }),
    delivery({
      id: "D4",
      seq: 6,
      status: "skipped",
      attempts: 0,
      response_code: null,
      delivered_at: null,
    }),
  ];

  it("newest first with kind, #seq, state, attempts, code or error and the next try; the filter asks the server", async () => {
    const rig = await createAdminRig(315, {
      api: server({ webhooks: [webhook({ failed_30d: 1, pending: 1 })], deliveries: log }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    const entries = await screen.findAllByTestId("webhook-delivery");
    expect(entries).toHaveLength(4);
    expect(entries[0]?.textContent).toContain("Work order created");
    expect(entries[0]?.textContent).toContain("#9");
    expect(entries[0]?.textContent).toContain("Delivered");
    expect(entries[0]?.textContent).toContain("1 attempt");
    expect(entries[0]?.textContent).toContain("200");
    expect(entries[1]?.textContent).toContain("Failed");
    expect(entries[1]?.textContent).toContain("10 attempts");
    expect(entries[1]?.textContent).toContain("http_500");
    expect(entries[2]?.textContent).toContain("Part below its minimum");
    expect(entries[2]?.textContent).toContain("Waiting");
    expect(entries[2]?.textContent).toContain("timeout");
    expect(entries[2]?.textContent).toContain("next try");
    expect(entries[3]?.textContent).toContain("Skipped");
    fireEvent.click(screen.getByRole("button", { name: "Failed" }));
    await waitFor(() => expect(screen.getAllByTestId("webhook-delivery")).toHaveLength(1));
    expect(rig.calls.some((c) => c.path.includes("deliveries?status=failed"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    await waitFor(() => expect(screen.getAllByTestId("webhook-delivery")).toHaveLength(4));
  });

  it("a row opens the body that was sent, pretty printed, with Send again", async () => {
    const rig = await createAdminRig(316, {
      api: server({
        webhooks: [webhook()],
        deliveries: [log[0] as Record<string, unknown>],
        respond: (call) => {
          if (call.method === "GET" && call.path.endsWith("/deliveries/D1")) {
            return {
              status: 200,
              body: {
                delivery: log[0],
                body: JSON.stringify({ kind: "work_order.created", record: { title: "Pump" } }),
              },
            };
          }
          if (call.method === "POST" && call.path.endsWith("/deliveries/D1/redeliver")) {
            return {
              status: 200,
              body: { delivery: { ...log[0], status: "pending", attempts: 0 } },
            };
          }
          return undefined;
        },
      }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    fireEvent.click(await screen.findByRole("button", { name: /Work order created/ }));
    const body = await screen.findByTestId("webhook-delivery-body");
    expect(body.querySelector("pre")?.textContent).toBe(
      '{\n  "kind": "work_order.created",\n  "record": {\n    "title": "Pump"\n  }\n}',
    );
    fireEvent.click(within(body).getByTestId("webhook-send-again"));
    await waitFor(() =>
      expect(rig.calls.some((c) => c.path.endsWith("/deliveries/D1/redeliver"))).toBe(true),
    );
    await waitFor(() => expect(screen.queryByTestId("webhook-delivery-body")).toBeNull());
  });

  it("a test row has no Send again; Send the failed again (N) is for failed rows; Load more pages with the cursor", async () => {
    const rig = await createAdminRig(317, {
      api: (call) => {
        if (call.method === "GET" && call.path.includes("/deliveries/T1")) {
          return { status: 200, body: { delivery: log[0], body: "{}" } };
        }
        if (
          call.method === "GET" &&
          call.path.includes("/deliveries") &&
          call.path.includes("before=CURSOR")
        ) {
          return {
            status: 200,
            body: { deliveries: [delivery({ id: "D9", seq: 1 })], next: null },
          };
        }
        if (call.method === "POST" && call.path.endsWith("/redeliver-failed")) {
          return { status: 200, body: { n: 3 } };
        }
        return server({
          webhooks: [webhook({ failed_30d: 3 })],
          deliveries: [
            delivery({ id: "T1", kind: "webhook.test", test: true, seq: null }),
            log[1] as Record<string, unknown>,
          ],
          next: "CURSOR",
        })(call);
      },
    });
    mount(rig, `/settings/webhooks/${ID}`);
    const rows = await screen.findAllByTestId("webhook-delivery");
    expect(rows[0]?.textContent).toContain("Test event");
    fireEvent.click(within(rows[0] as HTMLElement).getByRole("button"));
    await screen.findByTestId("webhook-delivery-body");
    expect(screen.queryByTestId("webhook-send-again")).toBeNull();
    fireEvent.click(screen.getByTestId("webhook-load-more"));
    await waitFor(() => expect(screen.getAllByTestId("webhook-delivery")).toHaveLength(3));
    expect(screen.queryByTestId("webhook-load-more")).toBeNull();
    const again = screen.getByTestId("webhook-redeliver-failed");
    expect(again.textContent).toBe("Send the failed again (3)");
    fireEvent.click(again);
    await waitFor(() =>
      expect(rig.calls.some((c) => c.path.endsWith("/redeliver-failed"))).toBe(true),
    );
  });

  it("a paused webhook cannot send again", async () => {
    const rig = await createAdminRig(318, {
      api: server({
        webhooks: [webhook({ active: false, paused_reason: "admin", failed_30d: 2 })],
        deliveries: [log[1] as Record<string, unknown>],
        respond: (call) =>
          call.method === "GET" && call.path.includes("/deliveries/D2")
            ? { status: 200, body: { delivery: log[1], body: "{}" } }
            : undefined,
      }),
    });
    mount(rig, `/settings/webhooks/${ID}`);
    expect(
      ((await screen.findByTestId("webhook-redeliver-failed")) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: /Work order done/ }));
    expect(((await screen.findByTestId("webhook-send-again")) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe("in Spanish", () => {
  it("the page, the states and the refusals speak the reader's language", async () => {
    await activateLocale("es");
    const rig = await createAdminRig(319, {
      api: server({
        webhooks: [webhook({ active: false, paused_reason: "failing", failures: 10, pending: 2 })],
        deliveries: [delivery({ status: "failed", error: "http_500", response_code: 500 })],
      }),
    });
    mount(rig, "/settings/webhooks");
    const row = (await screen.findByTestId("webhook-row")).closest("tr") as HTMLElement;
    expect(row.textContent).toContain("En pausa: los envíos siguen fallando");
    expect(row.textContent).toContain("2 eventos");
    expect(row.textContent).toContain("2 en espera");
    fireEvent.click(screen.getByTestId("webhook-add"));
    const form = await screen.findByTestId("webhook-form");
    expect(within(form).getByRole("heading", { name: "Agregar webhook" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("webhook-save"));
    expect(screen.getAllByText("Escriba un nombre.").length).toBeGreaterThan(0);
  });
});
