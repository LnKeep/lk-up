// Contracts §115 against the real server, in the smoke project: an admin makes a «Read and write»
// token for a technician on Settings → API and copies the secret out of the dialog once; with it,
// a program (the stand's request context) reads /api/v1/me, creates a work order twice under one
// Idempotency-Key (one record, the second answer a replay), patches its priority, moves it
// open → in_progress → done with a cause, and posts a meter reading — while the asset itself is a
// manager's to make (the technician's matrix says no, as a phone would); a listing's sync_token
// then `changed_since` returns what changed; the browser's work order list shows the order with
// its number; a «Read only» token's POST is 403 read_only_token; Revoke in the browser stops the
// token at once (401 invalid_token); the OpenAPI document is there without a token.

import { expect, test } from "@playwright/test";
import { signIn } from "./helpers.ts";
import { adminCall, createPerson, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("API", SMOKE_URL, SMOKE_ADMIN_FILE);

interface Made {
  id: string;
  token: string;
  hint: string;
}

interface One {
  data: Record<string, unknown>;
}

interface Page {
  data: Array<Record<string, unknown>>;
  next_cursor: string | null;
  sync_token: string;
}

test("an admin makes a token in the browser, a program works with it through /api/v1, Revoke stops it", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const call = <T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    token: string | undefined,
    body?: unknown,
    headers?: Record<string, string>,
  ) => p.stand.call<T>(method, path, { token, body, headers });

  // ----- the admin, in the browser: Settings → API → Make a token -----
  await signIn(page);
  await page.goto("/settings/api");
  await expect(page.getByTestId("api-base-copy")).toBeVisible();
  await page.getByTestId("api-token-make").click();
  const dialog = page.getByTestId("api-token-dialog");
  await dialog.getByTestId("api-token-name").fill(`ERP ${p.tag}`);
  await dialog.getByTestId("api-token-person").selectOption(techId);
  await dialog.getByTestId("api-token-scope").selectOption("write");
  await dialog.getByTestId("api-token-save").click();
  const made = page.getByTestId("api-token-made");
  await expect(made).toBeVisible();
  const secret = await made.getByTestId("api-token-value").inputValue();
  expect(secret).toMatch(/^lkup_[A-Za-z0-9_-]{43}$/);
  await expect(made.getByTestId("api-token-curl")).toContainText("/api/v1/me");
  await expect(made.getByTestId("api-token-curl")).toContainText(secret);
  await made.getByTestId("api-token-done").click();
  const tableRow = page.getByRole("row").filter({ hasText: `ERP ${p.tag}` });
  const row = tableRow.getByTestId("api-token-row");
  await expect(row).toHaveAttribute("data-state", "active");
  // the secret is gone from the page after Done
  await expect(page.locator("body")).not.toContainText(secret);

  // ----- the program: who am I -----
  const me = await call<{
    data: { person: { id: string }; role: string; token: { scope: string } };
  }>("GET", "/api/v1/me", secret);
  expect(me.status).toBe(200);
  expect(me.body?.data.person.id).toBe(techId);
  expect(me.body?.data.role).toBe("technician");
  expect(me.body?.data.token.scope).toBe("write");

  // ----- a work order, posted twice under one Idempotency-Key: one record, the second replayed -----
  const key = `order-${p.tag}`;
  const title = `API order ${p.tag}`;
  const order = { site_id: p.site_id, title, priority: "medium" };
  const first = await call<One>("POST", "/api/v1/work-orders", secret, order, {
    "Idempotency-Key": key,
  });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  const wo = first.body?.data ?? {};
  const woId = String(wo.id);
  expect(String(wo.number)).toMatch(/^WO-\d+$/);
  expect(wo.status).toBe("open");
  expect(first.response.headers().location).toBe(`/api/v1/work-orders/${woId}`);
  const second = await call<One>("POST", "/api/v1/work-orders", secret, order, {
    "Idempotency-Key": key,
  });
  expect(second.status).toBe(201);
  expect(second.response.headers()["idempotent-replayed"]).toBe("true");
  expect(second.body?.data.id).toBe(woId);
  const listed = await call<Page>("GET", "/api/v1/work-orders?limit=500", secret);
  expect(listed.status).toBe(200);
  expect(listed.body?.data.filter((r) => r.title === title).map((r) => r.id)).toEqual([woId]);
  const token = listed.body?.sync_token ?? "";
  expect(token).toMatch(/^[0-9A-Z]{26}\.\d+$/);

  // ----- a patch, and the changes after the listing's sync_token -----
  const patched = await call<One>("PATCH", `/api/v1/work-orders/${woId}`, secret, {
    priority: "high",
  });
  expect(patched.status).toBe(200);
  expect(patched.body?.data.priority).toBe("high");
  const changes = await call<Page>(
    "GET",
    `/api/v1/work-orders?changed_since=${token}&limit=500`,
    secret,
  );
  expect(changes.status).toBe(200);
  expect(changes.body?.data.map((r) => r.id)).toEqual([woId]);
  expect(changes.body?.data[0]?.priority).toBe("high");

  // ----- the status route: open → in_progress → done with a cause (no skipping) -----
  const skip = await call<{ error: string }>("POST", `/api/v1/work-orders/${woId}/status`, secret, {
    to: "done",
  });
  expect(skip.status).toBe(409);
  expect(skip.body?.error).toBe("transition_not_allowed");
  const started = await call<One>("POST", `/api/v1/work-orders/${woId}/status`, secret, {
    to: "in_progress",
  });
  expect(started.status).toBe(200);
  expect(started.body?.data.status).toBe("in_progress");
  const done = await call<One>("POST", `/api/v1/work-orders/${woId}/status`, secret, {
    to: "done",
    cause: "Belt worn",
    action: "Belt replaced",
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(done.body?.data).toMatchObject({
    status: "done",
    cause: "Belt worn",
    closed_by: techId,
  });

  // ----- an asset, its meter and a reading: the asset is a manager's (the technician is refused as
  //       on a phone), the reading is the technician's -----
  const refused = await call<{ error: string; detail?: { reason?: string } }>(
    "POST",
    "/api/v1/assets",
    secret,
    { site_id: p.site_id, name: `Press ${p.tag}` },
  );
  expect(refused.status).toBe(403);
  expect(refused.body?.error).toBe("forbidden");
  const managerToken = (
    await adminCall<Made>(p, "POST", "/api/admin/api-tokens", {
      name: `Manager ${p.tag}`,
      person_id: managerId,
      scope: "write",
    })
  ).token;
  const asset = await call<One>("POST", "/api/v1/assets", managerToken, {
    site_id: p.site_id,
    name: `Press ${p.tag}`,
  });
  expect(asset.status, JSON.stringify(asset.body)).toBe(201);
  expect(String(asset.body?.data.code)).toMatch(/^A-\d+$/);
  const meter = await call<One>("POST", "/api/v1/meters", managerToken, {
    site_id: p.site_id,
    asset_id: asset.body?.data.id,
    name: "Hours",
    unit: "h",
  });
  expect(meter.status, JSON.stringify(meter.body)).toBe(201);
  const reading = await call<One>("POST", "/api/v1/meter-readings", secret, {
    meter_id: meter.body?.data.id,
    value: 120.5,
  });
  expect(reading.status, JSON.stringify(reading.body)).toBe(201);
  expect(reading.body?.data).toMatchObject({ value: 120.5, by: techId });

  // ----- the browser's work order list shows it, with its number -----
  await page.goto("/work-orders");
  await page.getByTestId("wo-scope").getByRole("button", { name: "All" }).click();
  const table = page.getByRole("table", { name: "Work orders" });
  const listRow = table.getByRole("row").filter({ hasText: title });
  await expect(listRow).toHaveCount(1, { timeout: 30_000 });
  await expect(listRow).toContainText(String(wo.number));

  // ----- a «Read only» token: reads, never writes -----
  const reader = await adminCall<Made>(p, "POST", "/api/admin/api-tokens", {
    name: `Reader ${p.tag}`,
    person_id: techId,
    scope: "read",
  });
  expect((await call("GET", "/api/v1/work-orders?limit=1", reader.token)).status).toBe(200);
  const denied = await call<{ error: string }>("POST", "/api/v1/work-orders", reader.token, order);
  expect(denied.status).toBe(403);
  expect(denied.body?.error).toBe("read_only_token");

  // ----- Revoke in the browser: the next call is 401 -----
  await page.goto("/settings/api");
  await expect(row).toHaveAttribute("data-state", "active");
  await tableRow.getByTestId("api-token-revoke").click();
  await page.getByTestId("api-token-revoke-confirm").click();
  await expect(row).toHaveAttribute("data-state", "revoked", { timeout: 15_000 });
  const gone = await call<{ error: string }>("GET", "/api/v1/me", secret);
  expect(gone.status).toBe(401);
  expect(gone.body?.error).toBe("invalid_token");
  expect(gone.response.headers()["www-authenticate"]).toContain("invalid_token");
  expect((await call("POST", "/api/v1/work-orders", secret, order)).status).toBe(401);

  // ----- the description needs no token -----
  const doc = await call<{ openapi: string; paths: Record<string, unknown> }>(
    "GET",
    "/api/v1/openapi.json",
    undefined,
  );
  expect(doc.status).toBe(200);
  expect(doc.body?.openapi).toBe("3.1.0");
  expect(Object.keys(doc.body?.paths ?? {})).toEqual(
    expect.arrayContaining(["/work-orders", "/work-orders/{id}/status", "/me"]),
  );
  expect(doc.response.headers()["cache-control"]).toBe("no-cache");
});
