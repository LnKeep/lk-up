// Contracts §115.11: the OpenAPI 3.1 document of the REST API v1. It is built from the resource table
// and the very Zod schemas the router parses requests with, so what is tested here is that the
// document and the router cannot drift: every mounted route is in `paths` and every path is
// mounted, every `$ref` resolves, each body schema is the router's own schema as JSON Schema, two
// builds are equal, and the route serves it without a token.

import { HOLD_REASONS, PRIORITIES, WO_STATUSES, z } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBodyName,
  createBodySchema,
  FILTER_VALUES_MAX,
  filterValueSchema,
  patchBodySchema,
  statusBodySchema,
} from "./api-bodies.ts";
import { buildOpenApi, jsonSchemaOf } from "./api-openapi.ts";
import { LIST_LIMIT_MAX } from "./api-read.ts";
import { API_RESOURCES } from "./api-resources.ts";
import { api, T0 } from "./api-testkit.ts";
import { API_ERRORS, registerApiV1 } from "./api-v1.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

type Json = Record<string, unknown>;

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

const doc = buildOpenApi("9.9.9") as Json & {
  paths: Record<string, Json>;
  components: { schemas: Record<string, Json>; parameters: Json; responses: Json };
};
const METHODS = ["get", "post", "patch", "put", "delete"] as const;

/** The (method, path) pairs of the document, paths as `/work-orders/{id}`. */
function documented(document: typeof doc): string[] {
  const out: string[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of METHODS) if (item[method]) out.push(`${method.toUpperCase()} ${path}`);
  }
  return out.sort();
}

/** The same pairs from the mounted router: `:id` → `{id}`, middleware and the catch-all skipped. */
async function mounted(): Promise<string[]> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const app = new Hono();
  const v1 = registerApiV1(app, s.runtime, { version: "9.9.9" });
  const out: string[] = [];
  for (const route of v1.routes) {
    if (route.method === "ALL") continue;
    const path = route.path.replace(/^\/api\/v1/, "").replace(/:([A-Za-z_]+)/g, "{$1}");
    out.push(`${route.method} ${path}`);
  }
  return out.sort();
}

/** Every `$ref` string in the document with where it was found. */
function refsIn(value: unknown, at = "#"): Array<[string, string]> {
  if (Array.isArray(value)) return value.flatMap((v, i) => refsIn(v, `${at}/${i}`));
  if (typeof value !== "object" || value === null) return [];
  const out: Array<[string, string]> = [];
  for (const [key, v] of Object.entries(value)) {
    if (key === "$ref" && typeof v === "string") out.push([v, at]);
    else out.push(...refsIn(v, `${at}/${key}`));
  }
  return out;
}

function resolve(document: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = document;
  for (const part of ref.slice(2).split("/")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Json)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return node;
}

/** `z.toJSONSchema` the way the document says it carries a body: no `$schema`, no `$id`. */
function asJsonSchema(schema: z.ZodType): Json {
  const out = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Json;
  delete out.$schema;
  delete out.$id;
  return out;
}

describe("the document and the router (contracts §115.11)", () => {
  it("the (method, path) set of the mounted router equals the set of paths, both ways", async () => {
    const router = await mounted();
    const written = documented(doc);
    expect(router.length).toBeGreaterThan(40);
    expect(
      router.filter((r) => !written.includes(r)),
      "mounted but undocumented",
    ).toEqual([]);
    expect(
      written.filter((r) => !router.includes(r)),
      "documented but not mounted",
    ).toEqual([]);
    expect(written).toEqual(router);
    // the resource table decides which verbs a resource has
    for (const r of API_RESOURCES) {
      expect(written.includes(`GET /${r.path}`), r.path).toBe(true);
      expect(written.includes(`GET /${r.path}/{id}`), r.path).toBe(true);
      expect(written.includes(`POST /${r.path}`), r.path).toBe(r.verbs.includes("create"));
      expect(written.includes(`PATCH /${r.path}/{id}`), r.path).toBe(r.verbs.includes("patch"));
      expect(written.includes(`POST /${r.path}/{id}/status`), r.path).toBe(
        r.verbs.includes("status"),
      );
    }
    expect(written).toContain("GET /me");
    expect(written).toContain("GET /openapi.json");
  });

  it("the shape of the document: 3.1, the server, the bearer scheme, the global security, the version", () => {
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info).toMatchObject({ title: "LineKeeper Up API", version: "9.9.9" });
    expect(typeof (doc.info as Json).description).toBe("string");
    expect(doc.servers).toEqual([{ url: "/api/v1" }]);
    expect((doc.components as Json).securitySchemes).toEqual({
      bearer: { type: "http", scheme: "bearer" },
    });
    expect(doc.security).toEqual([{ bearer: [] }]);
    // the document's own route needs no token; every other operation inherits the global security
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of METHODS) {
        const op = item[method] as Json | undefined;
        if (!op) continue;
        if (path === "/openapi.json") expect(op.security).toEqual([]);
        else expect(op.security, `${method} ${path}`).toBeUndefined();
      }
    }
    expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
  });

  it("every $ref resolves, and every component is used", () => {
    const refs = refsIn(doc);
    expect(refs.length).toBeGreaterThan(100);
    for (const [ref, at] of refs) expect(resolve(doc, ref), `${ref} at ${at}`).toBeDefined();
    const used = new Set(refs.map(([ref]) => ref));
    for (const kind of ["schemas", "parameters", "responses"] as const) {
      for (const name of Object.keys(doc.components[kind] as Json)) {
        expect(used.has(`#/components/${kind}/${name}`), `${kind}/${name} is never used`).toBe(
          true,
        );
      }
    }
  });

  it("each body schema in the document is z.toJSONSchema of the router's own", () => {
    const schemas = doc.components.schemas;
    for (const r of API_RESOURCES) {
      const create = createBodySchema(r);
      if (create) {
        const name = createBodyName(r);
        expect(schemas[name], name).toEqual(asJsonSchema(create));
        expect(schemas[name]).toMatchObject({ type: "object", additionalProperties: false });
        expect(Object.keys((schemas[name] as { properties: Json }).properties).sort()).toEqual(
          [...(r.create?.fields ?? [])].sort(),
        );
        expect([...((schemas[name] as { required?: string[] }).required ?? [])].sort()).toEqual(
          [...(r.create?.required ?? [])].sort(),
        );
        expect(
          ((doc.paths[`/${r.path}`] as Json).post as { requestBody: Json }).requestBody,
          r.path,
        ).toEqual({
          required: true,
          content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } },
        });
      } else {
        expect(schemas[`${r.schemaName}Create`], r.path).toBeUndefined();
      }
      const patch = patchBodySchema(r);
      if (patch) {
        const name = `${r.schemaName}Patch`;
        expect(schemas[name], name).toEqual(asJsonSchema(patch));
        expect(Object.keys((schemas[name] as { properties: Json }).properties).sort()).toEqual(
          [...(r.patch?.fields ?? [])].sort(),
        );
        // a patch requires nothing
        expect((schemas[name] as { required?: string[] }).required ?? []).toEqual([]);
      } else {
        expect(schemas[`${r.schemaName}Patch`], r.path).toBeUndefined();
      }
    }
    expect(schemas.WorkOrderStatusChange).toEqual(asJsonSchema(statusBodySchema()));
    expect((schemas.WorkOrderStatusChange as { required: string[] }).required).toEqual(["to"]);
  });

  it("enums and limits come from the Zod schemas, not from the document", () => {
    const schemas = doc.components.schemas as Record<string, { properties: Record<string, Json> }>;
    expect(schemas.WorkOrderCreate?.properties.priority?.enum).toEqual([...PRIORITIES]);
    expect(schemas.WorkOrderStatusChange?.properties.to?.enum).toEqual([...WO_STATUSES]);
    // approvals are not in v1: the hold reasons a token may give leave waiting_approval out
    expect(schemas.WorkOrderStatusChange?.properties.hold_reason?.enum).toEqual(
      HOLD_REASONS.filter((r) => r !== "waiting_approval"),
    );
    expect(schemas.PurchaseOrderDraft?.properties.lines).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 100,
    });
    const limit = (doc.components.parameters as { Limit: { schema: Json } }).Limit.schema;
    expect(limit).toMatchObject({ minimum: 1, maximum: LIST_LIMIT_MAX, default: 100 });
    expect(schemas.WorkOrder?.properties.number).toEqual({ type: "string" });
    expect(schemas.PurchaseOrder?.properties.lines).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/PurchaseOrderLine" },
    });
    expect(Object.keys(schemas.StockMovement?.properties ?? {})).toContain("retracted_by");
    expect(Object.keys(schemas.WorkOrder?.properties ?? {})).toContain("deleted_at");
    expect(doc.components.schemas.WorkOrder).toMatchObject({
      type: "object",
      required: ["id"],
      additionalProperties: true,
    });
  });

  it("two builds are equal, key for key; only the version differs between versions", () => {
    const again = buildOpenApi("9.9.9");
    expect(again).toEqual(doc);
    expect(JSON.stringify(again)).toBe(JSON.stringify(doc));
    const other = buildOpenApi("1.0.0") as Json;
    expect((other.info as Json).version).toBe("1.0.0");
    expect({ ...other, info: undefined }).toEqual({ ...doc, info: undefined });
  });

  it("every operation is complete: an id of its own, a tag, the parameters its path asks for, an error for each limit", () => {
    const ids = new Set<string>();
    const tags = new Set((doc.tags as Array<{ name: string }>).map((t) => t.name));
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of METHODS) {
        const op = item[method] as
          | {
              operationId: string;
              tags: string[];
              parameters?: Array<{ $ref: string }>;
              responses: Record<string, Json>;
            }
          | undefined;
        if (!op) continue;
        const where = `${method} ${path}`;
        expect(op.operationId, where).toMatch(/^[a-z][A-Za-z0-9]+$/);
        expect(ids.has(op.operationId), `${where} reuses ${op.operationId}`).toBe(false);
        ids.add(op.operationId);
        for (const tag of op.tags) expect(tags.has(tag), `${where}: tag ${tag}`).toBe(true);
        const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        const declared = [...((item.parameters as Array<{ $ref: string }> | undefined) ?? [])]
          .map((p) => resolve(doc, p.$ref) as { name: string; in: string })
          .filter((p) => p.in === "path")
          .map((p) => p.name);
        expect(declared, where).toEqual(inPath);
        const statuses = Object.keys(op.responses);
        expect(
          statuses.some((s) => s.startsWith("2")),
          `${where} has no success`,
        ).toBe(true);
        expect(statuses.includes("500") && statuses.includes("503"), where).toBe(true);
        if (path !== "/openapi.json") {
          expect(statuses.includes("401") && statuses.includes("429"), where).toBe(true);
        }
        if (method === "post" || method === "patch") {
          expect(statuses, where).toEqual(
            expect.arrayContaining(["400", "403", "413", "415", "422"]),
          );
          expect(
            (op.parameters ?? []).some((p) => p.$ref === "#/components/parameters/IdempotencyKey"),
            where,
          ).toBe(true);
        }
        if (method === "get" && path.endsWith("{id}")) expect(statuses, where).toContain("404");
        if (
          method === "get" &&
          !path.endsWith("{id}") &&
          path !== "/me" &&
          path !== "/openapi.json"
        ) {
          expect(statuses, where).toEqual(expect.arrayContaining(["400", "409"]));
        }
      }
    }
    // the status route also says why it can be refused
    const status = doc.paths["/work-orders/{id}/status"]?.post as { responses: Json };
    expect(Object.keys(status.responses)).toEqual(expect.arrayContaining(["404", "409"]));
  });

  it("each list describes q, order and the filters of its row (contracts §123.5)", () => {
    for (const r of API_RESOURCES) {
      const op = doc.paths[`/${r.path}`]?.get as { parameters: Json[]; description: string };
      const named = op.parameters.map((p) =>
        typeof p.$ref === "string" ? (resolve(doc, p.$ref) as Json) : p,
      ) as Array<Json & { name: string }>;
      const names = named.map((p) => p.name);
      expect(names.includes("q"), `${r.path} q`).toBe(r.search !== undefined);
      expect(names.includes("order"), `${r.path} order`).toBe(true);
      expect(
        names.filter((n) => (r.filters ?? []).includes(n)),
        r.path,
      ).toEqual([...(r.filters ?? [])]);
      for (const column of r.filters ?? []) {
        const param = named.find((p) => p.name === column) as Json;
        // a filter is an array of its value schema, comma-separated, «any of»
        expect(param, `${r.path}.${column}`).toMatchObject({
          in: "query",
          required: false,
          style: "form",
          explode: false,
          schema: {
            type: "array",
            minItems: 1,
            maxItems: FILTER_VALUES_MAX,
            items: jsonSchemaOf(filterValueSchema(r, column), "input"),
          },
        });
      }
      if (r.filters || r.search) {
        expect(op.description, r.path).toMatch(/fewer than `limit` records, even none/);
      }
    }
    // the shared ones say what they are
    const order = doc.components.parameters.Order as { schema: { enum: string[] } };
    expect(order.schema.enum).toEqual(["asc", "desc"]);
    const q = doc.components.parameters.Q as { schema: { maxLength: number } };
    expect(q.schema.maxLength).toBe(100);
    // an enum column's items are its enum, from the table (not typed twice)
    const woList = doc.paths["/work-orders"] as { get: { parameters: Array<{ name: string }> } };
    const woParams = woList.get.parameters;
    const status = woParams.find((p) => p.name === "status") as unknown as {
      schema: { items: { enum: string[] } };
    };
    expect(status.schema.items.enum).toEqual([...WO_STATUSES]);
  });

  it("describes the two cost resources: list and get, no write, their records (contracts §123.5)", () => {
    for (const [path, name] of [
      ["labor-entries", "LaborEntry"],
      ["additional-costs", "AdditionalCost"],
    ] as const) {
      const list = doc.paths[`/${path}`] as Json;
      expect(Object.keys(list).filter((k) => (METHODS as readonly string[]).includes(k))).toEqual([
        "get",
      ]);
      const one = doc.paths[`/${path}/{id}`] as Json;
      expect(Object.keys(one).filter((k) => (METHODS as readonly string[]).includes(k))).toEqual([
        "get",
      ]);
      expect(doc.paths[`/${path}/{id}/status`]).toBeUndefined();
      const record = doc.components.schemas[name] as {
        properties: Record<string, unknown>;
        required: string[];
      };
      expect(record.required).toEqual(["id"]);
      expect(Object.keys(record.properties)).toEqual(
        expect.arrayContaining(["work_order_id", "site_id", "retracted_by"]),
      );
      expect(doc.components.schemas[`${name}Create`]).toBeUndefined();
      expect(doc.components.schemas[`${name}Patch`]).toBeUndefined();
    }
    const labor = doc.components.schemas.LaborEntry as { properties: Record<string, unknown> };
    expect(Object.keys(labor.properties)).toEqual(
      expect.arrayContaining(["minutes", "rate_at", "worked_on", "person_id"]),
    );
    const list = doc.paths["/labor-entries"]?.get as { description: string };
    expect(list.description).toMatch(/sees costs/);
  });

  it("jsonSchemaOf is the document's own conversion: 2020-12, without $schema and $id", () => {
    const schema = jsonSchemaOf(z.object({ a: z.string() }).strict(), "input");
    expect(schema).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
      additionalProperties: false,
    });
  });

  it("every error code of the table is described under its status", () => {
    const responses = doc.components.responses as Record<string, { description: string }>;
    for (const [code, message] of Object.entries(API_ERRORS)) {
      const text = Object.values(responses)
        .map((r) => r.description)
        .join("\n");
      expect(text, code).toContain(`\`${code}\`: ${message}`);
    }
    expect(Object.keys(responses).sort()).toEqual(
      ["400", "401", "403", "404", "409", "413", "415", "422", "429", "500", "503"].map(
        (s) => `Error${s}`,
      ),
    );
    expect((responses.Error429 as unknown as { headers: Json }).headers).toHaveProperty(
      "Retry-After",
    );
  });
});

describe("GET /api/v1/openapi.json (contracts §115.11)", () => {
  it("is served without a token, as the same document, not cached and with the server's version", async () => {
    const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
    servers.push(s);
    for (const secret of [null, `lkup_${"Z".repeat(43)}`]) {
      const a = await api(s, secret, "openapi.json");
      expect(a.status).toBe(200);
      expect(a.headers.get("cache-control")).toBe("no-cache");
      expect(a.headers.get("content-type")).toContain("application/json");
      expect(a.body.openapi).toBe("3.1.0");
      expect(a.body).toEqual(buildOpenApi((a.body.info as { version: string }).version) as Json);
    }
    // a refused token is not counted against the address for a route that needs none
    const health = (await s.app.request("/api/health")).json() as Promise<{ version: string }>;
    expect(((await api(s, null, "openapi.json")).body.info as Json).version).toBe(
      (await health).version,
    );
    // POST on it is not a thing; any other path still needs the token
    expect((await api(s, null, "openapi.json", { method: "POST", body: {} })).status).toBe(401);
    expect((await api(s, null, "me")).status).toBe(401);
  });

  it("is serialized once: every later request is the same bytes, not a new JSON.stringify of the document", async () => {
    const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
    servers.push(s);
    const first = await s.app.request("/api/v1/openapi.json");
    const text = await first.text();
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(text).openapi).toBe("3.1.0");
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      for (let i = 0; i < 5; i++) {
        const again = await s.app.request("/api/v1/openapi.json");
        expect(again.status).toBe(200);
        expect(again.headers.get("content-type")).toContain("application/json");
        expect(again.headers.get("cache-control")).toBe("no-cache");
        expect(await again.text()).toBe(text);
      }
      const ofTheDocument = stringify.mock.calls.filter(
        ([value]) => typeof value === "object" && value !== null && "openapi" in value,
      );
      expect(ofTheDocument).toHaveLength(0);
    } finally {
      stringify.mockRestore();
    }
  });
});
